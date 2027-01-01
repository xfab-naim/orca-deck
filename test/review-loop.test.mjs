import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvable, approveBody, APPROVE_RULES, cleanRules, DEFAULTS, MAX_FIX_TRIES, pathHold, ReviewLoop, cleanSettings, pickJobs } from '../lib/review-loop.mjs';

const pr = (number, extra = {}) => ({ key: `acme/web#${number}`, repo: 'acme/web', number, title: `PR ${number}`, role: 'reviewer', status: 'needs_review', isDraft: false, head: `sha${number}`, updatedAt: `2026-12-0${number}T10:00:00Z`, ...extra });
const file = () => join(mkdtempSync(join(tmpdir(), 'deck-loop-')), 'loop.json');

test('the loop is off until switched on', () => {
  assert.equal(DEFAULTS.enabled, false);
  assert.equal(new ReviewLoop(file(), { running: () => ({ keys: new Set(), mine: 0 }) }).nextAt, null);
});

test('settings are checked', () => {
  assert.throws(() => cleanSettings({ maxSessions: 0 }), /from 1 to 10/);
  assert.throws(() => cleanSettings({ intervalMinutes: 2 }), /from 5 to 1440/);
  assert.throws(() => cleanSettings({ models: 'opus; rm -rf' }), /not a model id/);
  assert.throws(() => cleanSettings({ statuses: [] }), /at least one/);
  assert.throws(() => cleanSettings({ repos: 'not a repo!' }), /owner\/repo/);
  const set = cleanSettings({ enabled: true, maxSessions: '3', models: 'opus, sonnet,opus', repos: 'https://github.com/acme/web.git' });
  assert.deepEqual([set.enabled, set.maxSessions, set.models, set.repos], [true, 3, ['opus', 'sonnet'], ['acme/web']]);
});

test('a pass picks only what still needs this loop, oldest first', () => {
  const settings = cleanSettings({ statuses: ['needs_review', 're_review'] });
  const prs = [
    pr(3),
    pr(1),
    pr(2, { isDraft: true }),
    pr(4, { role: 'author', status: 'mine_waiting' }),
    pr(5, { status: 'approved' }),
    pr(6, { status: 're_review' }),
    pr(7, { status: 're_review' }),
    pr(8),
  ];
  const { jobs, left } = pickJobs(prs, { settings, seen: { 'review:acme/web#6': 'sha6', 'review:acme/web#7': 'old' }, running: new Set(['acme/web#8']) });
  assert.deepEqual(jobs.map((job) => [job.pr.number, job.hold]), [[1, null], [3, null], [7, null], [8, 'an agent from here is already on it']]);
  assert.deepEqual(Object.fromEntries(left.map((item) => [item.key, item.why])), {
    'acme/web#2': 'draft',
    'acme/web#6': 'this commit was already reviewed by the loop',
  });
});

/** A loop over fixed pull requests, with a pool whose busy count the test sets. */
function pool(prs, extra = {}) {
  const state = { busy: 0, started: [], active: new Set(), prs };
  const loop = new ReviewLoop(file(), {
    pullRequests: async () => ({ prs: state.prs, discarded: new Set() }),
    lookup: (key) => state.prs.find((item) => item.key === key) || null,
    running: () => ({ keys: new Set(), mine: state.busy }),
    activeOn: (item) => (state.active.has(item.number) ? `a session is active in wt-${item.number} (working)` : null),
    start: async (choice) => {
      state.started.push(choice);
      state.busy += 1;
    },
    ...extra,
  });
  return { loop, state };
}

test('the pool runs at most its size and starts the next queued job as soon as a slot frees', async () => {
  const { loop, state } = pool([pr(1), pr(2), pr(3), pr(4), pr(5)]);
  loop.configure({ enabled: true, maxSessions: 4, models: ['opus', 'sonnet'] });
  await loop.tick();
  assert.deepEqual(state.started.map((item) => [item.key, item.runner.model]), [['acme/web#1', 'opus'], ['acme/web#2', 'sonnet'], ['acme/web#3', 'opus'], ['acme/web#4', 'sonnet']]);
  assert.deepEqual(loop.queue.map((job) => job.key), ['acme/web#5']);
  assert.ok(loop.nextAt > Date.now() + 29 * 60_000, 'the next pass is one interval away');

  await loop.tick();
  assert.equal(state.started.length, 4, 'nothing more while the pool is full');
  state.busy = 3; // one agent finished
  await loop.tick();
  assert.deepEqual(state.started.map((item) => item.key).slice(4), ['acme/web#5'], 'started without waiting for the next pass');
  assert.equal(loop.queue.length, 0);
});

test('a job waits while a session is active in its worktree, and the ones behind it go first', async () => {
  const { loop, state } = pool([pr(1), pr(2)]);
  state.active.add(1);
  loop.configure({ enabled: true, maxSessions: 4 });
  await loop.tick();
  assert.deepEqual(state.started.map((item) => item.key), ['acme/web#2']);
  assert.deepEqual(loop.status().queue.map((job) => [job.key, job.hold]), [['acme/web#1', 'a session is active in wt-1 (working)']]);
  state.active.clear();
  await loop.tick();
  assert.deepEqual(state.started.map((item) => item.key), ['acme/web#2', 'acme/web#1']);
});

test('the deck-wide limit keeps the job queued without marking it done', async () => {
  let refuse = true;
  const { loop, state } = pool([pr(1)], {
    start: async (choice) => {
      if (refuse) throw new Error('6 agents started from here are already at work, and the limit is 6.');
      state.started.push(choice);
    },
  });
  loop.configure({ enabled: true });
  await loop.tick();
  assert.equal(loop.seen['review:acme/web#1'], undefined);
  assert.match(loop.queue[0].hold, /limit is 6/);
  refuse = false;
  await loop.tick();
  assert.equal(state.started.length, 1);
});

test('a queued job that no longer applies is dropped, and one you drop is not queued again', async () => {
  const { loop, state } = pool([pr(1), pr(2)]);
  state.busy = 2;
  loop.configure({ enabled: true, maxSessions: 2 });
  await loop.tick();
  assert.equal(loop.queue.length, 2);
  state.prs = [pr(1, { status: 'approved' }), pr(2)];
  await loop.tick();
  assert.deepEqual(loop.queue.map((job) => job.key), ['acme/web#2']);
  loop.drop({ key: 'acme/web#2', kind: 'review' });
  loop.runNow();
  await loop.tick();
  assert.equal(loop.queue.length, 0);
  assert.match(loop.log[0].left[0].why, /already reviewed/);
});

test('switching off clears the timer and keeps the choice on disk', () => {
  const path = file();
  const hooks = { running: () => ({ keys: new Set(), mine: 0 }) };
  const loop = new ReviewLoop(path, hooks);
  loop.configure({ enabled: true, intervalMinutes: 15 });
  loop.configure({ enabled: false });
  assert.equal(loop.nextAt, null);
  const again = new ReviewLoop(path, hooks);
  assert.deepEqual([again.settings.enabled, again.settings.intervalMinutes], [false, 15]);
  assert.throws(() => again.runNow(), /Switch the review loop on/);
});

const mine = (number, fix, extra = {}) => pr(number, { role: 'author', status: 'mine_changes', fix: { conflicts: false, ci: false, comments: 0, ...fix }, ...extra });

test('your own pull requests get a fix for only the chosen problems', () => {
  const settings = cleanSettings({ fixKinds: ['comments', 'ci'] });
  const { jobs, left } = pickJobs([mine(1, { comments: 2, conflicts: true }), mine(2, { conflicts: true }), mine(3, {})], { settings });
  assert.deepEqual(jobs.map((job) => [job.kind, job.pr.number, job.needs]), [['fix', 1, ['comments']]]);
  assert.deepEqual(left, []);
  assert.equal(pickJobs([mine(1, { ci: true })], { settings: cleanSettings({ fixMine: false }) }).jobs.length, 0);
  assert.throws(() => cleanSettings({ fixMine: true, fixKinds: [] }), /at least one thing to fix/);
});

test('a job for a pull request whose worktree has an active session is held, not left out', () => {
  const settings = cleanSettings({});
  const activeOn = (item) => (item.number === 1 ? 'a session is active in fix-1 (working)' : null);
  const { jobs, left } = pickJobs([mine(1, { ci: true }), pr(2)], { settings, activeOn });
  assert.deepEqual(jobs.map((job) => [job.kind, job.pr.number, job.hold]), [['fix', 1, 'a session is active in fix-1 (working)'], ['review', 2, null]]);
  assert.deepEqual(left, []);
});

test('a fix is not repeated for the same problems, is capped, and skipped on a dry run', () => {
  const settings = cleanSettings({});
  const item = mine(1, { comments: 2 });
  const first = pickJobs([item], { settings }).jobs[0];
  assert.match(pickJobs([item], { settings, seen: { [first.seenKey]: first.mark } }).left[0].why, /nothing changed/);
  assert.match(pickJobs([mine(1, { comments: 1 })], { settings, seen: { [first.seenKey]: first.mark } }).jobs[0].kind, /fix/);
  assert.match(pickJobs([item], { settings, tries: { 'acme/web#1': MAX_FIX_TRIES } }).left[0].why, /left to you/);
  assert.match(pickJobs([item], { settings: cleanSettings({ dryRun: true }) }).left[0].why, /dry run/);
});

test('a pass starts fixes with their problems and counts the tries', async () => {
  const { loop, state } = pool([mine(1, { ci: true, comments: 1 })]);
  loop.configure({ enabled: true });
  await loop.tick();
  assert.deepEqual(state.started.map((item) => [item.kind, item.key, item.needs]), [['fix', 'acme/web#1', ['comments', 'ci']]]);
  assert.equal(loop.tries['acme/web#1'], 1);
});

test('a review you ask for joins the queue ahead of the loop jobs and keeps your choices', async () => {
  const { loop, state } = pool([pr(1), pr(2), pr(3, { role: 'other' })]);
  state.busy = 2;
  loop.configure({ enabled: true, maxSessions: 2, models: ['sonnet'] });
  await loop.tick();
  assert.deepEqual(loop.queue.map((job) => job.key), ['acme/web#1', 'acme/web#2']);
  assert.equal(loop.enqueue({ kind: 'review', pr: pr(3), runner: { agent: 'claude', model: 'fable' }, dryRun: true }), 1);
  assert.equal(loop.enqueue({ kind: 'review', pr: pr(2), runner: { agent: 'claude', model: null } }), 2, 'replaces the loop job for #2, behind your first one');
  assert.deepEqual(loop.queue.map((job) => [job.key, !!job.manual]), [['acme/web#3', true], ['acme/web#2', true], ['acme/web#1', false]]);
  assert.throws(() => loop.enqueue({ kind: 'review', pr: pr(3), runner: {} }), /already in the queue/);

  loop.runNow();
  await loop.tick();
  assert.deepEqual(loop.queue.map((job) => job.key), ['acme/web#3', 'acme/web#2', 'acme/web#1'], 'a pass keeps your jobs at the front');
  assert.equal(state.started.length, 0, 'nothing starts while the pool is full');

  state.busy = 1;
  await loop.tick();
  assert.deepEqual(state.started.map((item) => [item.key, item.runner.model, item.dryRun, item.manual]), [['acme/web#3', 'fable', true, true]]);
  assert.equal(loop.seen['review:acme/web#3'], 'sha3', 'the loop does not review the same commit again');
});

test('a review that ends without being posted is queued again, a limited number of times', async () => {
  const { loop, state } = pool([pr(1)]);
  loop.configure({ enabled: true });
  await loop.tick();
  assert.equal(state.started.length, 1);
  for (let round = 1; round <= 3; round += 1) {
    state.busy = 0;
    loop.ended({ key: 'acme/web#1', kind: 'review', status: 'stopped' }, 'API Error: Your computer went to sleep mid-response.');
    assert.match(loop.log[0].text, round <= 2 ? /queued again/ : /left to you/);
    assert.match(loop.log[0].text, /went to sleep/);
    loop.runNow();
    await loop.tick();
    assert.equal(state.started.length, round <= 2 ? round + 1 : 3);
  }
  loop.ended({ key: 'acme/web#1', kind: 'review', status: 'closed' });
  assert.equal(loop.retries['review:acme/web#1'], 3, 'a session you closed is not retried');
});

test('an explain you ask for is queued, started through start, and never queued again by itself', async () => {
  const { loop, state } = pool([pr(1, { role: 'other' })]);
  state.busy = 2;
  loop.configure({ enabled: true, maxSessions: 2 });
  await loop.tick();
  assert.equal(loop.queue.length, 0, 'a pass queues no explain');
  assert.equal(loop.enqueue({ kind: 'explain', pr: pr(1), runner: { agent: 'claude', model: 'sonnet' } }), 1);
  assert.deepEqual(loop.queue.map((job) => [job.kind, job.seenKey, job.mark]), [['explain', 'explain:acme/web#1', 'sha1']]);
  state.busy = 0;
  await loop.tick();
  assert.deepEqual(state.started.map((item) => [item.kind, item.key, item.runner.model, item.manual]), [['explain', 'acme/web#1', 'sonnet', true]]);

  for (const status of ['failed', 'stopped', 'nostart', 'explained']) {
    loop.retries['explain:acme/web#1'] = 1;
    loop.ended({ key: 'acme/web#1', kind: 'explain', status });
    assert.equal(loop.retries['explain:acme/web#1'], undefined, 'retries are cleared');
  }
  state.busy = 0;
  loop.runNow();
  await loop.tick();
  assert.equal(state.started.length, 1, 'an explain is never queued again');
  assert.equal(loop.queue.length, 0);
});

// ---- approving when all is well ----

const ready = (extra = {}) => pr(7, { status: 'waiting_author', mergeable: 'MERGEABLE', checks: 'SUCCESS', threadStats: { open: 0, replied: 0, resolved: 2, outdated: 0 }, approvedByMe: false, ...extra });

test('approvable needs the reviewed commit, green CI, no conflicts and your comments resolved', () => {
  assert.equal(approvable(ready(), 'sha7'), null);
  assert.equal(approvable(ready({ checks: null }), 'sha7'), null, 'a repository without CI');
  assert.equal(approvable(ready({ head: 'sha8' }), 'sha7').gone, true);
  assert.equal(approvable(ready({ approvedByMe: true }), 'sha7').gone, true);
  assert.match(approvable(ready({ checks: 'PENDING' }), 'sha7').why, /still running/);
  assert.match(approvable(ready({ checks: 'FAILURE' }), 'sha7').why, /failing/);
  assert.match(approvable(ready({ mergeable: 'CONFLICTING' }), 'sha7').why, /conflicts/);
  assert.match(approvable(ready({ mergeable: 'UNKNOWN' }), 'sha7').why, /not worked out/);
  assert.match(approvable(ready({ threadStats: { open: 1, replied: 1 } }), 'sha7').why, /2 of your comments/);
  assert.match(approvable(ready({ isDraft: true }), 'sha7').why, /draft/);
  assert.equal(approvable(ready({ role: 'author' }), 'sha7').gone, true);
});

function approver(state, findings, settings = {}) {
  const approved = [];
  const loop = new ReviewLoop(file(), {
    running: () => ({ keys: new Set(), mine: 0 }),
    lookup: () => state.pr,
    findings: async () => findings,
    approve: async (item, body) => approved.push({ key: item.key, body }),
  });
  loop.configure({ enabled: true, ...settings });
  loop.nextAt = null; // no pass in these tests
  return { loop, approved };
}

test('a review that found nothing approves once CI turns green', async () => {
  const state = { pr: ready({ checks: 'PENDING' }) };
  const { loop, approved } = approver(state, { oid: 'sha7', state: 'COMMENTED', inline: 0, outside: false });
  await loop.reviewed({ key: 'acme/web#7', status: 'posted' });
  assert.equal(approved.length, 0);
  assert.equal(loop.clean['acme/web#7'], 'sha7');
  assert.match(loop.log[0].text, /found nothing.*CI is still running/);
  state.pr = ready();
  await loop.tick();
  assert.deepEqual(approved.map((item) => item.key), ['acme/web#7']);
  assert.match(approved[0].body, /Approved automatically by the review loop/);
  assert.equal(loop.log[0].type, 'approve');
  assert.equal(loop.clean['acme/web#7'], undefined);
  await loop.tick();
  assert.equal(approved.length, 1, 'approved once');
});

test('no approval when the review found something, on a dry run, when switched off, or after new commits', async () => {
  for (const [findings, settings] of [[{ oid: 'sha7', state: 'COMMENTED', inline: 2, outside: false }, {}], [{ oid: 'sha7', state: 'COMMENTED', inline: 0, outside: true }, {}], [{ oid: 'sha7', state: 'COMMENTED', inline: 0, outside: false }, { autoApprove: false }], [{ oid: 'sha7', state: 'COMMENTED', inline: 0, outside: false }, { dryRun: true }]]) {
    const { loop, approved } = approver({ pr: ready() }, findings, settings);
    await loop.reviewed({ key: 'acme/web#7', status: 'posted' });
    await loop.tick();
    assert.equal(approved.length, 0, JSON.stringify({ findings, settings }));
  }
  const state = { pr: ready({ checks: 'PENDING' }) };
  const { loop, approved } = approver(state, { oid: 'sha7', state: 'COMMENTED', inline: 0, outside: false });
  await loop.reviewed({ key: 'acme/web#7', status: 'posted' });
  state.pr = ready({ head: 'sha8' });
  await loop.tick();
  assert.equal(approved.length, 0);
  assert.equal(loop.clean['acme/web#7'], undefined);
  const dry = approver({ pr: ready() }, { oid: 'sha7', state: 'COMMENTED', inline: 0, outside: false });
  await dry.loop.reviewed({ key: 'acme/web#7', status: 'posted', dryRun: true });
  assert.equal(dry.approved.length, 0, 'a dry-run review never counts');
});

test('a failed approval is logged and not retried on the same commit', async () => {
  const loop = new ReviewLoop(file(), {
    running: () => ({ keys: new Set(), mine: 0 }),
    lookup: () => ready(),
    findings: async () => ({ oid: 'sha7', state: 'COMMENTED', inline: 0, outside: false }),
    approve: async () => {
      throw new Error('Can not approve your own pull request');
    },
  });
  loop.configure({ enabled: true });
  loop.nextAt = null;
  await loop.reviewed({ key: 'acme/web#7', status: 'posted' });
  assert.match(loop.log[0].text, /could not approve: Can not approve/);
  assert.equal(loop.clean['acme/web#7'], undefined);
});

test('a pass approves a pull request waiting on its author when the loop reviewed its commit and found nothing', async () => {
  const waiting = (number, extra = {}) => ready({ ...pr(number), status: 'waiting_author', mergeable: 'MERGEABLE', checks: 'SUCCESS', threadStats: { open: 0, replied: 0 }, approvedByMe: false, myReview: { oid: `sha${number}` }, ...extra });
  const prs = [
    waiting(1), // reviewed by the loop, found nothing: approved
    waiting(2), // its review had comments
    waiting(3, { myReview: { oid: 'old' } }), // your latest review is on an older commit
    waiting(4), // a review you wrote yourself (the loop never reviewed it)
    waiting(5, { checks: 'PENDING' }), // found nothing, CI still running: watched
    waiting(6), // changes requested
  ];
  const found = { 'acme/web#1': { inline: 0 }, 'acme/web#2': { inline: 3 }, 'acme/web#5': { inline: 0 }, 'acme/web#6': { inline: 0, state: 'CHANGES_REQUESTED' } };
  const asked = [];
  const approved = [];
  const loop = new ReviewLoop(file(), {
    running: () => ({ keys: new Set(), mine: 0 }),
    pullRequests: async () => ({ prs, discarded: new Set() }),
    lookup: (key) => prs.find((item) => item.key === key),
    findings: async ({ key }) => {
      asked.push(key);
      const number = key.split('#')[1];
      return { oid: `sha${number}`, state: 'COMMENTED', outside: false, ...found[key] };
    },
    approve: async (item) => approved.push(item.key),
  });
  loop.configure({ enabled: true });
  for (const number of [1, 2, 3, 5, 6]) loop.seen[`review:acme/web#${number}`] = `sha${number}`;
  await loop.pass(Date.now());
  await loop.approveReady();
  assert.deepEqual(approved, ['acme/web#1']);
  assert.deepEqual(asked.sort(), ['acme/web#1', 'acme/web#2', 'acme/web#5', 'acme/web#6']);
  assert.equal(loop.clean['acme/web#5'], 'sha5');
  // The next pass does not read the same reviews again.
  asked.length = 0;
  await loop.pass(Date.now());
  assert.deepEqual(asked, []);
  prs[4] = { ...prs[4], checks: 'SUCCESS' };
  await loop.approveReady();
  assert.deepEqual(approved, ['acme/web#1', 'acme/web#5']);
});

// ---- the user's own approval rules ----

const clean7 = { oid: 'sha7', state: 'COMMENTED', inline: 0, outside: false };

test('approval rules are checked, merged and filled in for settings saved before they existed', () => {
  assert.deepEqual(cleanSettings({}, { autoApprove: true }).approveRules, { ...APPROVE_RULES });
  const first = cleanSettings({ approveRules: { maxLines: '400', authors: '@Ann, dependabot[bot]', paths: ' infra/ \n\n**/*.sql ' } });
  assert.deepEqual([first.approveRules.maxLines, first.approveRules.authors, first.approveRules.paths], [400, ['ann', 'dependabot'], 'infra/\n**/*.sql']);
  const second = cleanSettings({ approveRules: { sensitive: true } }, first);
  assert.equal(second.approveRules.maxLines, 400, 'rules not given stay');
  assert.equal(cleanSettings({ enabled: true }, second).approveRules.sensitive, true);
  assert.equal(cleanRules({ maxLines: '' }, second.approveRules).maxLines, null);
  assert.equal(APPROVE_RULES.maxLines, null, 'the defaults are not changed');
  assert.throws(() => cleanRules({ maxLines: 0 }), /whole number from 1/);
  assert.throws(() => cleanRules({ maxFiles: 'many' }), /whole number from 1/);
  assert.throws(() => cleanRules({ authors: 'a;b' }), /not a GitHub login/);
  assert.throws(() => cleanRules({ bases: 'a$b' }), /not a branch name/);
  assert.throws(() => cleanRules({ maxLine: 3 }), /no approval rule "maxLine"/);
  assert.throws(() => cleanRules('all'), /must be an object/);
});

test('each rule holds back what it names and nothing else', () => {
  const why = (rules, extra) => approvable(ready({ author: 'Ann', base: 'main', additions: 300, deletions: 101, files: 9, ...extra }), 'sha7', rules);
  assert.equal(why({}), null);
  assert.match(why({ maxLines: 400 }).why, /401 changed lines, and your limit is 400/);
  assert.equal(why({ maxLines: 401 }), null);
  assert.match(why({ maxFiles: 8 }).why, /9 changed files/);
  assert.equal(why({ maxFiles: 9 }), null);
  assert.match(why({ authors: ['bob'] }).why, /not Ann/);
  assert.equal(why({ authors: ['ann'] }), null);
  assert.match(why({ skipAuthors: ['ann'] }).why, /by Ann/);
  assert.match(why({ bases: ['release/*'] }).why, /goes into main/);
  assert.equal(why({ bases: ['release/*'] }, { base: 'release/2.1' }), null);
  assert.match(why({ bases: ['main'] }, { base: 'main-old' }).why, /main-old/);
  assert.match(why({ needCi: true }, { checks: null }).why, /no CI/);
  assert.match(why({}, { otherReviews: [{ author: 'cy', state: 'CHANGES_REQUESTED' }] }).why, /cy requested changes/);
  assert.equal(why({ noChangesRequested: false }, { otherReviews: [{ author: 'cy', state: 'CHANGES_REQUESTED' }] }), null);
  assert.match(why({ allThreads: true }, { allThreads: { total: 3, resolved: 1 } }).why, /2 review threads are/);
  assert.equal(why({}, { allThreads: { total: 3, resolved: 1 } }), null);
  assert.equal(why({ maxLines: 1 }).rule, true);
  // No rule lifts a fixed condition.
  assert.match(why({ needCi: false }, { checks: 'FAILURE' }).why, /failing/);
});

test('paths left to the user', () => {
  assert.equal(pathHold(['src/a.js'], { sensitive: true, paths: 'infra/' }), null);
  assert.match(pathHold(['src/a.js', 'infra/main.tf'], { paths: 'infra/' }), /infra\/main\.tf/);
  assert.match(pathHold(['db/deep/x.sql'], { paths: '**/*.sql' }), /x\.sql/);
  assert.match(pathHold(['.github/workflows/ci.yml'], { sensitive: true, paths: '' }), /ci\.yml/);
  assert.equal(pathHold(['.github/workflows/ci.yml'], { sensitive: false, paths: '# a note' }), null);
});

test('the changed files are read once per commit; a path left to the user holds it back until the rules change', async () => {
  const state = { pr: ready() };
  const { loop, approved } = approver(state, clean7, { approveRules: { paths: 'infra/' } });
  let reads = 0;
  loop.hooks.paths = async () => {
    reads += 1;
    return ['infra/main.tf'];
  };
  await loop.reviewed({ key: 'acme/web#7', status: 'posted' });
  await loop.tick();
  await loop.tick();
  assert.equal(approved.length, 0);
  assert.equal(reads, 1);
  assert.equal(loop.log.filter((entry) => entry.type === 'approve-wait').length, 1, 'logged once');
  assert.match(loop.log[0].text, /not approved: it changes infra\/main\.tf/);
  loop.configure({ approveRules: { paths: 'docs/' } });
  loop.nextAt = null;
  await loop.tick();
  assert.equal(approved.length, 1);
});

test('when the changed files cannot be read, nothing is approved and GitHub is not asked every tick', async () => {
  const { loop, approved } = approver({ pr: ready() }, clean7, { approveRules: { sensitive: true } });
  let reads = 0;
  loop.hooks.paths = async () => {
    reads += 1;
    throw new Error('HTTP 502');
  };
  await loop.reviewed({ key: 'acme/web#7', status: 'posted' });
  await loop.tick();
  assert.deepEqual([approved.length, reads], [0, 1]);
  assert.match(loop.log[0].text, /could not be read \(HTTP 502\)/);
  loop.paths['acme/web#7'].at -= 6 * 60_000;
  loop.hooks.paths = async () => ['src/a.js'];
  await loop.tick();
  assert.equal(approved.length, 1);
});

test('new commits or a switch turned off while the files are read stop the approval', async () => {
  for (const change of [(loop, state) => (state.pr = ready({ head: 'sha8' })), (loop) => loop.configure({ autoApprove: false })]) {
    const state = { pr: ready() };
    const { loop, approved } = approver(state, clean7, { approveRules: { sensitive: true } });
    loop.hooks.paths = async () => {
      change(loop, state);
      return ['src/a.js'];
    };
    await loop.reviewed({ key: 'acme/web#7', status: 'posted' });
    assert.equal(approved.length, 0);
  }
});

test('the approval says only what was checked', () => {
  assert.match(approveBody(ready(), APPROVE_RULES), /CI is green.*earlier comments are resolved/);
  assert.match(approveBody(ready({ checks: null }), { ...APPROVE_RULES, allThreads: true }), /no CI checks.*every review thread is resolved/);
});
