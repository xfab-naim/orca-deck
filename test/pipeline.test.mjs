import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Board, boardText, notesFromEvent } from '../lib/board.mjs';
import { classify, DeliveryState, gate, isLooser, parseDomains, policyOf, resolveSettings } from '../lib/delivery.mjs';
import { dependents, handoffSummary, parseWatch, Pipeline, plannedFiles, regressions, startOrder, workingMs } from '../lib/pipeline.mjs';
import { Workflows } from '../lib/workflow.mjs';

const head = 'a'.repeat(40);
const f = (path, added = 10, deleted = 0) => ({ path, added, deleted });
const clean = (files, extra = {}) => ({ commit: head, worktreeHead: head, files, checks: 'SUCCESS', threads: 0, review: { head, important: 0 }, kind: 'other', ...extra });
const dir = () => mkdtempSync(join(tmpdir(), 'deck-pl-'));

// ---- pure parts ----

test('working hours count Monday to Friday, 9 to 17', () => {
  const monday9 = new Date(2026, 11, 28, 9, 0).getTime(); // a Monday
  assert.equal(workingMs(monday9, monday9 + 3 * 3600_000), 3 * 3600_000);
  const friday16 = new Date(2027, 0, 1, 16, 0).getTime(); // a Friday
  const monday10 = new Date(2027, 0, 4, 10, 0).getTime();
  assert.equal(workingMs(friday16, monday10), 2 * 3600_000);
});

test('watch numbers and regressions', () => {
  assert.deepEqual(parseWatch('{"errors":3,"crashes":0,"latency":120}'), { errors: 3, crashes: 0, latency: 120 });
  assert.deepEqual(parseWatch('errors=4 crashes: 1 latency=99'), { errors: 4, crashes: 1, latency: 99 });
  assert.deepEqual(regressions({ errors: 10, crashes: 0, latency: 100 }, { errors: 11, crashes: 0, latency: 110 }), []);
  assert.equal(regressions({ errors: 10, crashes: 0, latency: 100 }, { errors: 20, crashes: 3, latency: 200 }).length, 3);
  assert.deepEqual(regressions(null, { errors: 99 }), []);
});

test('incidents start first, and waiting raises a task', () => {
  const now = Date.now();
  const order = startOrder([{ id: 'c', priority: 'chore', queued: { at: now } }, { id: 'i', priority: 'incident', queued: { at: now } }, { id: 'f', kind: 'feature', queued: { at: now } }, { id: 'old', priority: 'chore', queued: { at: now - 10 * 3600_000 } }], now);
  assert.deepEqual(order.map((run) => run.id), ['old', 'i', 'f', 'c']);
});

test('planned files, dependents and the one-page summary', () => {
  assert.deepEqual(plannedFiles({ plan: { files: ['lib/cart.js: round each line', 'test/cart.test.js: a test'] } }), ['lib/cart.js', 'test/cart.test.js']);
  const target = { id: 'a', project: { remote: 'r' }, pr: { url: 'u1', state: 'MERGED' }, delivery: { mergedAt: 1, input: { files: [f('lib/x.js')] } } };
  const later = { id: 'b', project: { remote: 'r' }, pr: { url: 'u2', state: 'MERGED' }, delivery: { mergedAt: 2, input: { files: [f('lib/x.js')] } } };
  const latest = { id: 'c', project: { remote: 'r' }, pr: { url: 'u3', state: 'MERGED' }, delivery: { mergedAt: 3, input: { files: [f('lib/x.js')] } } };
  const other = { id: 'd', project: { remote: 'r' }, pr: { url: 'u4', state: 'MERGED' }, delivery: { mergedAt: 4, input: { files: [f('lib/y.js')] } } };
  assert.deepEqual(dependents(target, [target, later, latest, other]).map((run) => run.id), ['c', 'b']);
  const run = { title: 'Cart', spec: 'Round each line.', delivery: { result: classify(clean([f('db/migrations/1.sql')]), policyOf({})) } };
  assert.match(handoffSummary(run), /Needs a person: Cart/);
  assert.match(handoffSummary(run), /Database change/);
});

test('settings: a project or run may be stricter than the organisation, looser only if allowed', () => {
  assert.equal(resolveSettings({ autonomyLevel: 3 }, { autonomyLevel: 5 }).settings.autonomyLevel, 3);
  assert.equal(resolveSettings({ autonomyLevel: 3, allowLooser: true }, { autonomyLevel: 5 }).settings.autonomyLevel, 5);
  assert.equal(resolveSettings({ autonomyLevel: 4 }, { autonomyLevel: 4 }, { autonomyLevel: 2 }).settings.autonomyLevel, 2);
  const lanes = resolveSettings({ laneOverrides: { database: 'person' } }, { laneOverrides: { database: 'auto' } });
  assert.equal(lanes.settings.laneOverrides.database, 'person');
  assert.equal(lanes.refused.length, 1);
  assert.match(resolveSettings({ rules: 'lane person: a/**' }, { rules: 'lane proof: b/**' }).settings.rules, /a\/\*\*[\s\S]*b\/\*\*/);
});

test('looser settings are recognised', () => {
  assert.equal(isLooser({ autonomyLevel: 3 }, { autonomyLevel: 4 }), true);
  assert.equal(isLooser({ autonomyLevel: 4 }, { autonomyLevel: 1 }), false);
  assert.equal(isLooser({ autonomyLevel: 4 }, { autonomyLevel: 3 }), true, 'level 3 merges dependency updates without proof');
  assert.equal(isLooser({ autonomyLevel: 4 }, { autonomyLevel: 4, laneOverrides: { access: 'proof' } }), true);
  assert.equal(isLooser({ rules: 'lane person: a/**' }, { rules: '' }), true);
  assert.equal(isLooser({ rules: '' }, { rules: 'lane person: a/**' }), false);
  assert.equal(isLooser({}, { pipeline: { autoMerge: true } }), true);
});

test('the phase gates follow the record', () => {
  const safe = (count, extra = {}) => Array.from({ length: count }, (_, index) => ({ id: index, pr: { state: 'MERGED' }, delivery: { result: { lane: 'auto', types: [{ type: 'code' }] }, ...extra } }));
  assert.equal(gate(safe(10), 'auto').open, false);
  assert.equal(gate(safe(300), 'auto').open, true);
  assert.equal(gate(safe(300), 'proof').open, true);
  assert.equal(gate([...safe(299), ...safe(1, { escape: { at: 1 } })], 'auto').open, false);
  assert.equal(gate(safe(1), 'auto', true).open, true);
});

test('domains: a change across two domains needs a person; one domain names its owner', () => {
  const domains = 'checkout: src/checkout/** # owner=alice, backup=bob\nsearch: src/search/**';
  assert.equal(parseDomains(domains)[0].owner, 'alice');
  const policy = policyOf({ pipeline: { domains } });
  const one = classify(clean([f('src/checkout/a.js'), f('test/a.test.js')]), policy);
  assert.equal(one.lane, 'auto');
  assert.equal(one.owner, 'alice');
  assert.equal(one.backup, 'bob');
  assert.equal(classify(clean([f('src/checkout/a.js'), f('src/search/b.js'), f('test/a.test.js')]), policy).lane, 'person');
});

test('hidden acceptance tests, coverage, mutation and flaky checks', () => {
  const files = [f('lib/a.js'), f('test/a.test.js')];
  const policy = policyOf({});
  assert.equal(classify(clean(files, { acceptance: { base: 1, head: 0, files: 2 } }), policy).lane, 'auto');
  assert.equal(classify(clean(files, { acceptance: { base: 1, head: 1 } }), policy).lane, 'back');
  assert.equal(classify(clean(files, { acceptance: { base: 0, head: 0 } }), policy).lane, 'person');
  assert.equal(classify(clean(files, { acceptance: { pending: true } }), policy).lane, 'waiting');
  assert.equal(classify(clean(files, { coverage: { percent: 60 } }), policy).lane, 'person');
  assert.equal(classify(clean(files, { coverage: { percent: 90 }, mutation: { ok: true } }), policy).lane, 'auto');
  assert.equal(classify(clean(files, { mutation: { ok: false } }), policy).lane, 'person');
  assert.equal(classify(clean(files, { flaky: true }), policy).lane, 'person');
});

test('the work board: claims collide, end with the task, findings expire, notes are information', () => {
  const board = new Board(join(dir(), 'board.json'));
  board.add({ type: 'claim', task: 't1', remote: 'r', content: 'editing cart', files: ['lib/cart.js', 'src/ui/'] });
  assert.equal(board.collisions({ remote: 'r', task: 't2', files: ['lib/cart.js'] }).length, 1);
  assert.equal(board.collisions({ remote: 'r', task: 't2', files: ['src/ui/button.js'] }).length, 1);
  assert.equal(board.collisions({ remote: 'r', task: 't2', files: ['lib/other.js'] }).length, 0);
  assert.equal(board.collisions({ remote: 'other', task: 't2', files: ['lib/cart.js'] }).length, 0);
  board.endTask('t1');
  assert.equal(board.collisions({ remote: 'r', task: 't2', files: ['lib/cart.js'] }).length, 0);
  const finding = board.add({ type: 'finding', task: 't3', remote: 'r', content: 'flaky test' }, 0);
  assert.equal(board.live(finding, 8 * 86_400_000), false);
  board.confirm(finding.id);
  assert.equal(board.live(finding, 8 * 86_400_000), true);
  assert.equal(board.add({ type: 'approve', task: 't', remote: 'r', content: 'merge it' }), null);
  assert.deepEqual(notesFromEvent({ notes: [{ type: 'claim', content: 'x' }, { type: 'finding', content: 'y' }] }).map((note) => note.type), ['finding']);
  assert.match(boardText(board.visible({ remote: 'r', task: 'other' })), /information only/);
});

test('looser settings wait for a different second admin', () => {
  const state = new DeliveryState(join(dir(), 'delivery.json'));
  const change = state.propose('github.com/acme/shop', { autonomyLevel: 5 }, 'alice');
  assert.throws(() => state.approve(change.id, 'Alice'), /someone other/);
  assert.equal(state.approve(change.id, 'bob').approvedBy, 'bob');
  assert.equal(state.pending().length, 0);
});

// ---- the engine ----

const REMOTE = 'github.com/acme/shop';

function setup({ pipeline = {}, runs = [], status } = {}) {
  const home = dir();
  const calls = { gh: [], sh: [], git: [] };
  const projects = { all: { [REMOTE]: { pipeline: { enabled: true, ...pipeline } } }, get: (remote) => projects.all[remote] || {}, defaultRemote: () => REMOTE };
  const workflows = new Workflows(join(home, 'runs.json'), () => ({ agents: [], worktrees: [{ id: 'm', repoId: 'p1', isMain: true, path: '/main', selector: 'path:/main' }], repos: [{ id: 'p1', name: 'shop', remote: REMOTE }] }), async () => {}, { projects, prStatus: async () => status, git: async () => ({ ok: true, stdout: '' }) });
  workflows.launched = [];
  workflows.launch = async (run, role, _selector, prompt) => {
    workflows.launched.push({ role, prompt });
    run.agents[role] = `term_${workflows.launched.length}`;
  };
  workflows.close = async (run, role) => delete run.agents[role];
  workflows.tell = async (run, role, text) => workflows.launched.push({ role, prompt: text, told: true });
  workflows.setUp = async (run) => {
    run.stage = 'build';
    pipe.claim(run);
  };
  workflows.runs = runs;
  const delivery = new DeliveryState(join(home, 'delivery.json'));
  const board = new Board(join(home, 'board.json'));
  workflows.hooks.board = board;
  workflows.hooks.delivery = delivery;
  const pipe = new Pipeline({
    workflows,
    delivery,
    board,
    projects,
    home,
    hooks: {
      gh: async (args) => {
        calls.gh.push(args);
        if (args[0] === 'pr' && args[1] === 'view') return { ok: true, stdout: `${'m'.repeat(40)}\n` };
        if (args[0] === 'pr' && args[1] === 'create') return { ok: true, stdout: 'https://github.com/acme/shop/pull/99\n' };
        return { ok: true, stdout: '' };
      },
      sh: async (command, cwd, env) => {
        calls.sh.push({ command, env });
        return calls.shAnswer ? calls.shAnswer(command) : { ok: true, code: 0, stdout: '{"errors":1,"crashes":0,"latency":100}', stderr: '' };
      },
      git: async (cwd, args) => {
        calls.git.push(args);
        return { ok: true, stdout: args[0] === 'rev-list' ? 'c p1' : '' };
      },
    },
  });
  workflows.hooks.pipeline = pipe;
  return { workflows, pipe, calls, board, delivery, projects, home };
}

const baseRun = (extra = {}) => ({ id: `wf-${Math.random().toString(36).slice(2, 7)}`, title: 'Round the cart', task: 't', spec: 'Round each line.', stage: 'understand', kind: 'bug', options: { pipeline: true }, agents: {}, sessions: {}, rounds: [], log: [], round: 0, bugs: [], project: { id: 'p1', name: 'shop', remote: REMOTE }, createdAt: Date.now(), ...extra });

test('the pipeline asks once for acceptance criteria, and a person approves specs for new behaviour', async () => {
  const { workflows } = setup();
  const run = baseRun({ agents: { understand: 't' } });
  workflows.runs = [run];
  await workflows.handle(run, { event: 'understood', title: 'Cart', kind: 'feature', spec: 's' });
  assert.equal(run.askedCriteria, true);
  assert.equal(run.stage, 'understand');
  await workflows.handle(run, { event: 'understood', title: 'Cart', kind: 'feature', spec: 's', acceptance: ['the total rounds each line'] });
  assert.equal(run.stage, 'plan');
  assert.match(run.log.at(-1).text, /new behaviour/);
});

test('hidden acceptance tests come first, from a separate agent, then the build', async () => {
  const { workflows, pipe, home } = setup({ pipeline: { testCommand: 'npx vitest run {files}' } });
  const run = baseRun({ kind: 'bug', acceptance: ['rounds each line'], agents: {} });
  workflows.runs = [run];
  await workflows.startBuild(run);
  assert.equal(run.stage, 'acceptance');
  assert.equal(workflows.launched[0].role, 'tester');
  assert.match(workflows.launched[0].prompt, /never sees your tests/);
  const files = join(pipe.acceptanceDir(run), 'files', 'test', 'acceptance');
  mkdirSync(files, { recursive: true });
  writeFileSync(join(files, 'cart.test.js'), 'test()');
  await workflows.handle(run, { event: 'tests_written', files: ['test/acceptance/cart.test.js', '../escape.js'] });
  assert.deepEqual(run.acceptanceTests.files, ['test/acceptance/cart.test.js']);
  assert.equal(run.stage, 'build');
  assert.ok(home);
});

test('a task that would edit files another task claimed is queued, then starts when the claim ends', async () => {
  const { workflows, pipe, board } = setup();
  const first = baseRun({ plan: { files: ['lib/cart.js: x'] } });
  const second = baseRun({ plan: { files: ['lib/cart.js: y'] }, priority: 'bug' });
  workflows.runs = [first, second];
  await workflows.startBuild(first);
  assert.equal(first.stage, 'build');
  await workflows.startBuild(second);
  assert.equal(second.stage, 'queued');
  assert.match(second.queued.reason, /same files/);
  board.endTask(first.id);
  await pipe.schedule();
  assert.equal(second.stage, 'build');
});

test('the project limit queues tasks; incidents still start', async () => {
  const { workflows } = setup({ pipeline: { maxParallel: 1 } });
  const busy = baseRun({ stage: 'build' });
  const next = baseRun({ plan: { files: ['a.js: x'] } });
  const incident = baseRun({ plan: { files: ['b.js: x'] }, priority: 'incident' });
  workflows.runs = [busy, next, incident];
  await workflows.startBuild(next);
  assert.equal(next.stage, 'queued');
  await workflows.startBuild(incident);
  assert.equal(incident.stage, 'build');
});

test('a task over its cost limit stops, and a person resumes it with more budget', async () => {
  const { workflows, pipe } = setup({ pipeline: { costLimitTask: 1 } });
  const run = baseRun({ stage: 'build', agents: { builder: 'b' }, sessions: { builder: { tokens: 2_000_000, model: 'claude-opus-5-5' } } });
  workflows.runs = [run];
  await pipe.limits();
  assert.equal(run.stage, 'build');
  assert.match(run.held.why, /cost limit/);
  await workflows.resume({ id: run.id, more: 50 });
  assert.equal(run.held, null);
  await pipe.limits();
  assert.equal(run.held, null);
});

const merging = (extra = {}) => baseRun({ stage: 'merge', pr: { url: 'https://github.com/acme/shop/pull/7', state: 'OPEN' }, merge: { status: { head, checks: 'SUCCESS' } }, delivery: { result: { ...classify(clean([f('lib/a.js'), f('test/a.test.js')]), policyOf({})), at: Date.now() } }, ...extra });

test('the merge queue: only with automatic merging on, the gate open, the classified commit, and nothing stopped', async () => {
  const status = { state: 'OPEN', head, checks: 'SUCCESS' };
  let world = setup({ status });
  world.workflows.runs = [merging()];
  await world.pipe.mergeQueue();
  assert.equal(world.calls.gh.length, 0, 'automatic merging is off');

  world = setup({ pipeline: { autoMerge: true }, status });
  const gated = merging();
  world.workflows.runs = [gated];
  await world.pipe.mergeQueue();
  assert.equal(world.calls.gh.length, 0, 'the record does not allow it yet');
  assert.match(gated.delivery.gateNote, /phase 2/);

  world = setup({ pipeline: { autoMerge: true, skipGates: true }, status });
  const run = merging();
  world.workflows.runs = [run];
  await world.pipe.mergeQueue();
  assert.deepEqual(world.calls.gh[0], ['pr', 'merge', run.pr.url, '--squash', '--auto', '--match-head-commit', head]);
  assert.equal(run.delivery.merge.outcome, 'queued');
  assert.equal(run.delivery.decisions.at(-1).action, 'merge');

  world = setup({ pipeline: { autoMerge: true, skipGates: true }, status: { ...status, head: 'b'.repeat(40) } });
  world.workflows.runs = [merging()];
  await world.pipe.mergeQueue();
  assert.equal(world.calls.gh.length, 0, 'a new commit needs a new result');

  world = setup({ pipeline: { autoMerge: true, skipGates: true }, status });
  world.delivery.setStopped(true);
  world.workflows.runs = [merging()];
  await world.pipe.mergeQueue();
  assert.equal(world.calls.gh.length, 0, 'all merging is stopped');

  world = setup({ pipeline: { autoMerge: true, skipGates: true }, status });
  const stale = merging();
  stale.delivery.result.at = Date.now() - 3600_000;
  world.workflows.runs = [stale];
  await world.pipe.mergeQueue();
  assert.equal(world.calls.gh.length, 0, 'an old result means the classifier is not answering');
});

test('a change that needs a person goes to its owner, then to the backup owner', async () => {
  const { workflows, pipe, calls } = setup({ pipeline: { notifyOwners: true, owner: 'alice', backupOwner: 'bob' } });
  const run = merging();
  run.delivery.result = { ...classify(clean([f('db/migrations/1.sql')]), policyOf({})), at: Date.now() };
  workflows.runs = [run];
  await pipe.handoffs();
  assert.equal(calls.gh[0][1], 'comment');
  assert.deepEqual(calls.gh[1], ['pr', 'edit', run.pr.url, '--add-reviewer', 'alice']);
  await pipe.handoffs();
  assert.equal(calls.gh.length, 2, 'once per commit');
  run.delivery.handoff.at = Date.now() - 7 * 86_400_000;
  await pipe.handoffs();
  assert.deepEqual(calls.gh[2], ['pr', 'edit', run.pr.url, '--add-reviewer', 'bob']);
  assert.ok(run.delivery.handoff.backupAt);
});

test('release: a small group first, promoted after the healthy period, reverted on a regression', async () => {
  const world = setup({ pipeline: { releaseCommand: './deploy canary', promoteCommand: './deploy all', watchCommand: './health', healthyDays: 3 } });
  const run = baseRun({ stage: 'merge', pr: { url: 'https://github.com/acme/shop/pull/7', state: 'MERGED' }, delivery: { result: { lane: 'auto', types: [] }, mergedAt: Date.now() } });
  world.workflows.runs = [run];
  assert.equal(world.pipe.merged(run), true);
  run.stage = 'release';
  await world.pipe.releases();
  assert.equal(run.release.state, 'canary');
  assert.equal(world.calls.sh[0].env.ORCA_STAGE, 'canary');
  run.release.startedAt = Date.now() - 4 * 86_400_000;
  run.release.watchedAt = 0;
  await world.pipe.releases();
  assert.equal(run.release.state, 'released');
  assert.equal(run.stage, 'done');
  assert.deepEqual(world.delivery.baseline(REMOTE).errors, 1);

  const bad = baseRun({ stage: 'release', pr: { url: 'https://github.com/acme/shop/pull/8', state: 'MERGED' }, release: { state: 'canary', commit: 'c'.repeat(40), startedAt: Date.now() }, delivery: { result: { lane: 'auto', types: [] }, mergedAt: Date.now() } });
  world.workflows.runs = [bad];
  world.calls.shAnswer = () => ({ ok: true, code: 0, stdout: '{"errors":50,"crashes":4,"latency":100}', stderr: '' });
  await world.pipe.releases();
  assert.equal(bad.release.state, 'regressed');
  assert.equal(bad.release.revert.pr, 'https://github.com/acme/shop/pull/99');
  assert.ok(bad.delivery.escape, 'an automatic change that regressed is an escape');
  assert.ok(world.calls.git.some((args) => args[0] === 'revert'));
});

test('a merged pull request goes to release when the project has a release command', async () => {
  const world = setup({ pipeline: { releaseCommand: './deploy' }, status: { state: 'MERGED', head } });
  const run = merging({ merge: { fixes: 0, lastFixAt: 0, checkedAt: 0 } });
  world.workflows.runs = [run];
  await world.workflows.advanceMerges(Date.now());
  assert.equal(run.stage, 'release');
});

test('the spec can change mid-way: the agent is told and the change is classified again', async () => {
  const { workflows } = setup();
  const run = baseRun({ stage: 'build', agents: { builder: 'b' }, delivery: { result: { lane: 'auto' } } });
  workflows.runs = [run];
  await workflows.changeSpec({ id: run.id, spec: 'Round to cents.' });
  assert.equal(run.spec, 'Round to cents.');
  assert.equal(run.delivery.result, null);
  assert.match(workflows.launched.at(-1).prompt, /The spec changed/);
});

test('a pipeline run is listed with which optional steps its project has, never the commands', () => {
  const pipeline = { testCommand: 'npm test {files}', releaseCommand: './deploy' };
  const steps = (world) => {
    const [on, off] = [baseRun(), baseRun({ options: {} })];
    world.workflows.runs = [on, off];
    const [first, second] = world.workflows.list();
    assert.ok(!JSON.stringify(first).includes('deploy') && !JSON.stringify(first).includes('npm test'));
    assert.equal('pipelineSteps' in second, false);
    assert.equal('pipelineSteps' in on, false, 'not stored on the run');
    return first.pipelineSteps;
  };
  assert.deepEqual(steps(setup({ pipeline })), { tests: true, release: true, watch: false });
  assert.deepEqual(steps(setup({ pipeline: { ...pipeline, watchCommand: './watch', enabled: false } })), { tests: true, release: false, watch: false });
});
