import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classify, countedLines, decisionFor, escapeTightening, levelDecision, measures, parseRules, policyOf, preview, rulesFor, typeOf } from '../lib/delivery.mjs';

const head = 'a'.repeat(40);
const clean = (files, extra = {}) => ({ commit: head, worktreeHead: head, files, checks: 'SUCCESS', threads: 0, changesRequested: false, review: { head, important: 0 }, kind: 'other', failingTest: null, ...extra });
const f = (path, added = 10, deleted = 0) => ({ path, added, deleted });

test('types of change come from the paths', () => {
  assert.equal(typeOf(f('README.md')), 'docs');
  assert.equal(typeOf(f('test/cart.test.mjs')), 'tests');
  assert.equal(typeOf(f('test/auth.test.mjs')), 'tests');
  assert.equal(typeOf(f('lib/cart.mjs')), 'code');
  assert.equal(typeOf(f('package-lock.json')), 'depUpdate');
  assert.equal(typeOf(f('package.json', 3, 1)), 'newDep');
  assert.equal(typeOf(f('package.json', 1, 1)), 'depUpdate');
  assert.equal(typeOf(f('db/migrations/001_add.sql')), 'database');
  assert.equal(typeOf(f('.github/workflows/ci.yml')), 'ci');
  assert.equal(typeOf(f('Dockerfile')), 'deploy');
  assert.equal(typeOf(f('infra/main.tf')), 'infra');
  assert.equal(typeOf(f('api/shop.proto')), 'contract');
  assert.equal(typeOf(f('src/auth/login.js')), 'access');
  assert.equal(typeOf(f('CLAUDE.md')), 'agentRules');
  assert.equal(typeOf(f('.quarterdeck/rules')), 'pipeline');
  assert.equal(typeOf(f('.orca-deck/rules')), 'pipeline'); // the old name is still read, so it is still guarded
  assert.equal(typeOf(f('src/payments/pay.js'), policyOf({ sensitivePaths: 'src/payments/' }).sensitive), 'sensitive');
});

test('the size limit leaves out tests, docs and generated files', () => {
  assert.equal(countedLines([f('lib/a.js', 100, 20), f('test/a.test.js', 500), f('docs/x.md', 300), f('package-lock.json', 900)]), 120);
});

test('levels decide per type, and the pipeline rules always go to a person', () => {
  assert.equal(levelDecision(1, 'docs'), 'person');
  assert.equal(levelDecision(2, 'docs'), 'auto');
  assert.equal(levelDecision(2, 'code'), 'person');
  assert.equal(levelDecision(3, 'code'), 'auto');
  assert.equal(levelDecision(3, 'database'), 'person');
  assert.equal(levelDecision(4, 'database'), 'proof');
  assert.equal(levelDecision(4, 'access'), 'person');
  assert.equal(levelDecision(5, 'access'), 'proof');
  for (const level of [1, 2, 3, 4, 5]) assert.equal(levelDecision(level, 'pipeline'), 'person');
  assert.equal(decisionFor(policyOf({ autonomyLevel: 4, laneOverrides: { database: 'person' } }), 'database'), 'person');
  assert.equal(decisionFor(policyOf({ autonomyLevel: 3 }, { tightened: { code: 1 } }), 'code'), 'proof');
  assert.equal(decisionFor(policyOf({ autonomyLevel: 5, laneOverrides: { pipeline: 'auto' } }), 'pipeline'), 'person');
});

test('an ordinary, checked change takes the auto lane', () => {
  const result = classify(clean([f('lib/cart.mjs', 40, 5), f('test/cart.test.mjs', 30)]), policyOf({ autonomyLevel: 4 }));
  assert.equal(result.lane, 'auto');
  assert.equal(result.commit, head);
  assert.ok(result.ruleVersion);
});

test('failing checks, too many lines and open findings send it back to the builder', () => {
  const policy = policyOf({});
  assert.equal(classify(clean([f('lib/a.js'), f('test/a.test.js')], { checks: 'FAILURE' }), policy).lane, 'back');
  assert.equal(classify(clean([f('lib/a.js', 900), f('test/a.test.js')]), policy).lane, 'back');
  assert.equal(classify(clean([f('lib/a.js'), f('test/a.test.js')], { review: { head, important: 2 } }), policy).lane, 'back');
  assert.equal(classify(clean([f('lib/a.js'), f('test/a.test.js')], { threads: 1 }), policy).lane, 'back');
});

test('running checks wait; a check that cannot run picks the stricter lane', () => {
  const policy = policyOf({});
  const files = [f('lib/a.js'), f('test/a.test.js')];
  assert.equal(classify(clean(files, { checks: 'PENDING' }), policy).lane, 'waiting');
  assert.equal(classify(clean(files, { checks: null }), policy).lane, 'person');
  assert.equal(classify(clean(files, { review: null }), policy).lane, 'person');
  assert.equal(classify(clean(files, { worktreeHead: 'b'.repeat(40) }), policy).lane, 'person');
  assert.equal(classify(clean(files, { review: { head: 'c'.repeat(40), important: 0 } }), policy).lane, 'person');
});

test('edited tests, code without tests and a bug fix without a failing test need a person', () => {
  const policy = policyOf({});
  assert.equal(classify(clean([f('lib/a.js'), f('test/a.test.js', 5, 3)]), policy).lane, 'person');
  assert.equal(classify(clean([f('lib/a.js')]), policy).lane, 'person');
  assert.equal(classify(clean([f('lib/a.js'), f('test/a.test.js')], { kind: 'bug', failingTest: false }), policy).lane, 'person');
  assert.equal(classify(clean([f('lib/a.js'), f('test/a.test.js')], { kind: 'bug', failingTest: true }), policy).lane, 'auto');
});

test('sensitive changes need proof; proof that cannot be checked goes to a person', () => {
  const policy = policyOf({ autonomyLevel: 4 });
  const ci = classify(clean([f('.github/workflows/ci.yml', 4, 2)]), policy);
  assert.equal(ci.lane, 'proof');
  assert.equal(ci.proof[0].passed, true);
  const db = classify(clean([f('db/migrations/002.sql'), f('test/db.test.js')]), policy);
  assert.equal(db.lane, 'person');
  assert.match(db.reasons.join(' '), /proof did not pass/);
  assert.equal(classify(clean([f('.github/workflows/ci.yml')]), policyOf({ autonomyLevel: 3 })).lane, 'person');
});

test('new behaviour goes to a person at level 4, large new work at level 5', () => {
  const files = [f('lib/a.js', 50), f('test/a.test.js')];
  assert.equal(classify(clean(files, { kind: 'feature' }), policyOf({ autonomyLevel: 3 })).lane, 'auto');
  assert.equal(classify(clean(files, { kind: 'feature' }), policyOf({ autonomyLevel: 4 })).lane, 'person');
  assert.equal(classify(clean(files, { kind: 'feature' }), policyOf({ autonomyLevel: 5 })).lane, 'auto');
  // At level 4 a person approves the spec before the build; once they have, the pull request is judged like any other.
  assert.equal(classify(clean(files, { kind: 'feature', specApproved: true }), policyOf({ autonomyLevel: 4 })).lane, 'auto');
  assert.equal(classify(clean([f('lib/a.js', 500), f('test/a.test.js')], { kind: 'feature' }), policyOf({ autonomyLevel: 5 })).lane, 'person');
});

test('custom rules: lane and limit rules apply, report-only rules are only reported', () => {
  const files = [f('src/legacy/old.js', 120), f('test/old.test.js')];
  assert.equal(classify(clean(files), policyOf({ rules: 'lane person: src/legacy/**' })).lane, 'person');
  assert.equal(classify(clean(files), policyOf({ rules: 'limit 100: src/legacy/' })).lane, 'back');
  const tried = classify(clean(files), policyOf({ rules: 'report lane person: src/legacy/**' }));
  assert.equal(tried.lane, 'auto');
  assert.equal(tried.reported.length, 1);
  // A rule can never loosen a lane, and a rule that can't be read sends changes to a person.
  const { problems } = parseRules('lane auto: docs/**');
  assert.equal(problems.length, 1);
  assert.equal(classify(clean(files), policyOf({ rules: 'lane auto: src/**' })).lane, 'person');
  assert.equal(classify(clean(files), policyOf({ rules: 'nonsense here' })).lane, 'person');
});

test('rules keep their owner, reason and review date, and reach the builder and reviewer', () => {
  const { rules } = parseRules('guidance: use the shared http client # owner=web, reason=one client, review=2027-06-01\njudgement: every endpoint checks the role');
  assert.equal(rules[0].owner, 'web');
  assert.equal(rules[0].review, '2027-06-01');
  assert.deepEqual(rules[1].missing, ['owner', 'reason', 'review']);
  const policy = policyOf({ rules: 'guidance: use the shared http client\njudgement: every endpoint checks the role' });
  assert.match(rulesFor(policy, 'builder'), /shared http client/);
  assert.match(rulesFor(policy, 'builder'), new RegExp(policy.version));
  assert.doesNotMatch(rulesFor(policy, 'builder'), /endpoint/);
  assert.match(rulesFor(policy, 'reviewer'), /endpoint checks the role/);
});

test('the stop switch sends everything to a person', () => {
  assert.equal(classify(clean([f('lib/a.js'), f('test/a.test.js')]), policyOf({}, { stopped: true })).lane, 'person');
});

const merged = (id, lane, types, escape) => ({ id, pr: { state: 'MERGED' }, delivery: { result: { lane, types: types.map((type) => ({ type })) }, escape: escape ? { at: 1 } : null, readyAt: 1000, mergedAt: 5000 } });

test('two escapes in the last 100 automatic merges make a type stricter', () => {
  assert.deepEqual(escapeTightening([merged(1, 'auto', ['code'], true), merged(2, 'auto', ['code'], false)]), {});
  assert.deepEqual(escapeTightening([merged(1, 'auto', ['code'], true), merged(2, 'auto', ['code', 'docs'], true), merged(3, 'person', ['docs'], true)]), { code: 1 });
});

test('measures report the automatic share together with the escapes', () => {
  const runs = [merged(1, 'auto', ['code'], false), merged(2, 'auto', ['code'], true), merged(3, 'person', ['database'], false), merged(4, 'proof', ['ci'], false)];
  const m = measures(runs);
  assert.equal(m.merged, 4);
  assert.equal(m.automatic, 3);
  assert.equal(m.automaticShare, 0.75);
  assert.equal(m.escapes, 1);
  assert.ok(Math.abs(m.escapesPer100 - 33.33) < 0.1);
  assert.equal(m.medianWaitMs, 4000);
});

test('the effect of new settings on past changes is shown before they are saved', () => {
  const runs = [{ id: 1, title: 'a', delivery: { input: clean([f('lib/a.js'), f('test/a.test.js')]) } }, { id: 2, title: 'b', delivery: { input: clean([f('README.md')]) } }];
  const out = preview(runs, policyOf({ autonomyLevel: 3 }), policyOf({ autonomyLevel: 2 }));
  assert.deepEqual([out.before.auto, out.after.auto, out.after.person], [2, 1, 1]);
  assert.equal(out.changed[0].id, 1);
});

test('the engine classifies a pull request waiting for its merge, records it, and takes escapes', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { Workflows, MERGE_CHECK_MS } = await import('../lib/workflow.mjs');
  const { DeliveryState } = await import('../lib/delivery.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'deck-'));
  const statuses = [{ state: 'OPEN', conflicts: false, checks: 'SUCCESS', threads: 0, changesRequestedAt: 0, head }, { state: 'MERGED', head }];
  const git = async (_cwd, args) => {
    if (args[0] === 'diff') return { ok: true, stdout: '40\t2\tlib/cart.mjs\n20\t0\ttest/cart.test.mjs\n' };
    if (args[0] === 'rev-parse') return { ok: true, stdout: `${head}\n` };
    return { ok: false, stdout: '' };
  };
  const delivery = new DeliveryState(join(dir, 'delivery.json'));
  const runs = new Workflows(join(dir, 'runs.json'), () => ({ agents: [], worktrees: [] }), async () => {}, { prStatus: async () => statuses.shift() ?? null, git, delivery });
  runs.launch = async () => {};
  runs.close = async () => {};
  const run = { id: 'wf-d', title: 'task', task: 't', stage: 'merge', kind: 'other', options: {}, agents: {}, sessions: {}, log: [], round: 1, cleanExit: true, reviewedHead: head, reviews: [{ round: 1, important: [], head }], project: { remote: 'github.com/acme/shop' }, worktree: { path: '/w', selector: 'path:/w', branch: 'feat/x' }, pr: { url: 'https://github.com/acme/shop/pull/7' }, merge: { fixes: 0, lastFixAt: 0, checkedAt: 0 } };
  runs.runs = [run];
  await runs.takeRules(run);
  assert.match(run.rules.builder, /800/);
  let now = Date.now();
  await runs.advanceMerges(now);
  assert.equal(run.delivery.result.lane, 'auto');
  assert.equal(run.delivery.result.commit, head);
  assert.match(run.log.at(-1).text, /report only.*would merge by itself/);
  now += MERGE_CHECK_MS;
  await runs.advanceMerges(now);
  assert.equal(run.stage, 'done');
  run.pr.state = 'MERGED';
  runs.markEscape({ id: 'wf-d', note: 'broke the cart' });
  assert.equal(run.delivery.escape.note, 'broke the cart');
  assert.throws(() => runs.markEscape({ id: 'nope' }));
});
