import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PIPE_NODES, pipeNode, pipeProgress, pipeStage, pipeTrouble, pipeView } from '../public/pipeline-bar.js';

const PATH = ['understand', 'plan', 'acceptance', 'queued', 'setup', 'build', 'selftest', 'manual', 'pr', 'review', 'finish', 'merge'];
const HOUR = 3600_000;
/** A run at a stage that went through the given stages to get there. */
const sample = (stage, extra = {}, path = PATH.includes(stage) ? PATH.slice(0, PATH.indexOf(stage)) : PATH) => ({
  id: 'wf-1', title: 'Round the cart (SHOP-123)', project: { name: 'shop-web', remote: 'acme/shop-web' },
  stage, round: 0, options: { pipeline: true }, live: { state: 'working' },
  pipelineSteps: { tests: true, release: true, watch: true },
  timeline: [...path, stage].map((name, index) => ({ stage: name, at: index * HOUR })), ...extra,
});
const states = (run) => Object.fromEntries(Object.entries(pipeView(run).nodes).map(([key, node]) => [key, node.state]));
const parts = (run) => pipeView(run).nodes.build.parts.map((part) => part.state);
const lane = (name, reason = 'every check passed') => ({ result: { lane: name, reasons: [reason], commit: 'abc' } });
const merged = (extra = {}) => sample('done', { round: 1, planApprovedAt: 1, acceptanceTests: { files: ['a.test.js'] }, pr: { url: 'u', state: 'MERGED' }, delivery: lane('auto'), ...extra }, [...PATH, 'release']);

test('every stage has its node', () => {
  const expected = { understand: 'intake', questions: 'intake', split: 'intake', plan: 'plan', queued: 'schedule', setup: 'schedule', acceptance: 'build', build: 'build', selftest: 'build', manual: 'build', pr: 'build', prfix: 'build', review: 'hunt', fix: 'fix', reconsider: 'fix', finish: 'classify', done: null };
  for (const [stage, key] of Object.entries(expected)) assert.equal(pipeNode(stage), key, stage);
});

test('merge is Classify until there is a lane that can merge', () => {
  for (const name of [undefined, 'waiting', 'back']) assert.equal(pipeNode('merge', { delivery: { result: { lane: name } } }), 'classify');
  assert.equal(pipeNode('merge', {}), 'classify');
  for (const name of ['auto', 'proof', 'person']) assert.equal(pipeNode('merge', { delivery: lane(name) }), 'merge');
});

test('release follows the release state', () => {
  const at = (release) => pipeNode('release', { release });
  assert.equal(at({ state: 'pending' }), 'small');
  assert.equal(at({ state: 'canary', startedAt: 1 }), 'small');
  assert.equal(at({ state: 'regressed', startedAt: 1 }), 'watch');
  assert.equal(at({ state: 'failed' }), 'small');
  assert.equal(at({ state: 'failed', startedAt: 1 }), 'everyone');
  assert.equal(at(undefined), 'small');
});

test('the step count: 10 steps, the loop is one of them, skipped ones count', () => {
  assert.equal(new Set(PIPE_NODES.map((node) => node.step)).size, 10);
  assert.deepEqual(pipeProgress(sample('understand')), { step: 1, percent: 0, label: 'Step 1 of 10: Intake' });
  assert.deepEqual(pipeProgress(sample('review', { round: 2 })), { step: 5, percent: 43, label: 'Step 5 of 10: Bug hunt, round 2 of 3' });
  assert.deepEqual(pipeProgress(sample('fix', { round: 1 })), { step: 5, percent: 42, label: 'Step 5 of 10: Fix, round 1 of 3' });
  assert.equal(pipeProgress(sample('finish')).label, 'Step 6 of 10: Classify');
  assert.deepEqual(pipeProgress(merged()), { step: 10, percent: 100, label: 'All 10 steps done' });
  assert.equal(pipeProgress(merged({ release: { state: 'released', revert: { why: 'x' } } })).label, 'Reverted');
});

test('intake and plan', () => {
  assert.equal(pipeView(sample('understand', { acceptance: ['a', 'b'] })).nodes.intake.line, '2 acceptance criteria');
  assert.equal(states(sample('questions')).intake, 'you');
  assert.deepEqual(pipeView(sample('plan')).nodes.plan, { state: 'you', line: 'Waiting for you' });
  assert.deepEqual(pipeView(sample('understand', { planChanges: [{ text: 'x' }] })).nodes.plan, { state: 'pending', line: 'You asked for changes' });
  assert.deepEqual(pipeView(sample('build', { planApprovedAt: 1 })).nodes.plan, { state: 'done', line: 'Approved' });
  assert.deepEqual(pipeView(sample('build')).nodes.plan, { state: 'skipped', line: 'Not needed' });
  assert.equal(states(sample('understand')).plan, 'pending');
});

test('the hidden tests are written before the run is queued', () => {
  const writing = sample('acceptance');
  assert.equal(states(writing).build, 'running');
  assert.equal(states(writing).schedule, 'pending');
  assert.equal(parts(writing)[0], 'running');
  const queued = sample('queued', { acceptanceTests: { files: ['a.test.js'] }, queued: { reason: 'the limit is 2' }, live: null });
  assert.deepEqual(pipeView(queued).nodes.schedule, { state: 'running', line: 'Queued: the limit is 2' });
  assert.equal(states(queued).build, 'pending');
  assert.deepEqual(parts(queued), ['done', 'pending', 'pending', 'pending', 'pending']);
  assert.equal(pipeView(sample('build', { plan: { files: ['lib/cart.js'] } })).nodes.schedule.line, 'Files claimed');
  assert.equal(pipeView(sample('build')).nodes.schedule.line, 'Started');
});

test("Build's parts", () => {
  assert.equal(parts(sample('queued', { acceptanceTests: { files: [] } }))[0], 'skipped');
  assert.equal(parts(sample('understand', { pipelineSteps: { tests: false } }))[0], 'skipped');
  assert.equal(parts(sample('understand'))[0], 'pending');
  assert.deepEqual(parts(sample('build')), ['skipped', 'running', 'pending', 'pending', 'pending']);
  assert.deepEqual(parts(sample('manual', { acceptanceTests: { files: ['a'] } })), ['done', 'done', 'done', 'you', 'pending']);
  assert.deepEqual(parts(sample('build', { problem: { text: 'x' } }, ['build', 'selftest', 'manual'])), ['skipped', 'running', 'done', 'pending', 'pending']);
  assert.equal(parts(sample('pr', { manualSkipped: true }))[3], 'skipped');
  assert.equal(parts(sample('build', { options: { pipeline: true, skipManual: true } }))[3], 'skipped');
});

test('the loop: Fix is skipped when the hunt found nothing', () => {
  assert.equal(states(sample('review', { round: 1 })).fix, 'pending');
  assert.equal(states(sample('review', { round: 2 })).fix, 'done');
  assert.equal(states(sample('finish', { round: 1 })).fix, 'skipped');
  const asked = states(sample('reconsider', { round: 3 }));
  assert.equal(asked.hunt, 'done');
  assert.equal(asked.fix, 'you');
});

test('an agent that is gone or stuck fails its step; steps without an agent are never lost', () => {
  assert.equal(states(sample('build', { live: null })).build, 'failed');
  assert.equal(pipeTrouble(sample('build', { live: { state: 'done' }, stuck: true })), 'stuck');
  for (const stage of ['setup', 'queued', 'merge', 'release', 'done']) assert.equal(pipeTrouble(sample(stage, { live: null })), null, stage);
});

test('a run sent back keeps what ran, and the arrow to Build is lit', () => {
  const run = sample('prfix', { round: 1, merge: { fixes: 2 }, delivery: lane('back', 'Review: 1 open finding') });
  const view = pipeView(run);
  assert.equal(view.current, 'build');
  assert.equal(view.nodes.build.line, 'Fixing round 2');
  assert.deepEqual(parts(run).slice(1), ['done', 'done', 'done', 'done']);
  assert.deepEqual([view.nodes.schedule.state, view.nodes.hunt.state, view.nodes.fix.state, view.nodes.classify.state, view.nodes.merge.state], ['done', 'done', 'skipped', 'done', 'pending']);
  assert.equal(view.back, 'on');
  assert.equal(pipeView(sample('merge', { delivery: lane('back') })).back, 'on');
  assert.equal(pipeView(sample('merge', { merge: { fixes: 1 }, delivery: lane('auto') })).back, 'used');
  assert.equal(pipeView(sample('merge', { delivery: lane('auto') })).back, '');
});

test('Classify and Merge say what happens', () => {
  assert.equal(pipeView(sample('finish')).nodes.classify.line, 'Getting ready for review');
  assert.equal(pipeView(sample('merge', { live: null })).nodes.classify.line, 'Not classified yet');
  const person = pipeView(sample('merge', { delivery: lane('person', 'database change') }));
  assert.deepEqual(person.nodes.classify, { state: 'done', line: '', lane: 'person', more: 'database change' });
  const line = (delivery) => pipeView(sample('merge', { delivery: { ...lane('auto'), ...delivery } })).nodes.merge.line;
  assert.equal(line({}), 'Waiting for the merge');
  assert.equal(line({ merge: { outcome: 'queued', commit: 'abc' } }), 'In the merge queue');
  assert.equal(line({ merge: { outcome: 'queued', commit: 'older' } }), 'Waiting for the merge');
  assert.equal(line({ merge: { outcome: 'failed' } }), 'Could not be queued');
  assert.equal(line({ handoff: { owner: 'alice' } }), 'Handed to alice');
  assert.equal(line({ gateNote: '10 of 300' }), 'Not by itself yet: 10 of 300');
});

test('a held run waits for you at its node', () => {
  const { nodes } = pipeView(sample('build', { held: { why: 'about $5 of $4' }, live: null }));
  assert.equal(nodes.build.state, 'you');
  assert.equal(nodes.build.line, 'Waiting: over its cost limit');
  assert.equal(nodes.build.detail, 'about $5 of $4');
  assert.equal(states(sample('cancelled', { held: { why: 'x' }, lastStage: 'build' })).build, 'skipped');
});

test('release and watch, from the small group to everyone', () => {
  const ship = (run) => ['small', 'everyone', 'watch'].map((key) => states(run)[key]);
  const at = (release, extra = {}) => sample('release', { live: null, pr: { state: 'MERGED' }, delivery: lane('auto'), release, ...extra });
  assert.equal(pipeView(at({ state: 'pending' })).nodes.small.line, 'Starting the release');
  assert.deepEqual(ship(at({ state: 'canary', startedAt: 1, watchedAt: 5 })), ['running', 'pending', 'pending']);
  assert.equal(pipeView(at({ state: 'canary', startedAt: 1, watchedAt: 5 })).nodes.small.watchedAt, 5);
  assert.deepEqual(ship(at({ state: 'failed', error: 'no access' })), ['failed', 'pending', 'pending']);
  assert.deepEqual(ship(at({ state: 'failed', error: 'x', startedAt: 1 })), ['done', 'failed', 'pending']);
  assert.deepEqual(ship(at({ state: 'regressed', why: 'errors up', startedAt: 1 })), ['done', 'pending', 'failed']);
  assert.deepEqual(ship(merged({ release: { state: 'released', startedAt: 1, watchedAt: 2 } })), ['done', 'done', 'done']);
  assert.deepEqual(ship(merged({ release: { state: 'released', startedAt: 1 } })), ['done', 'done', 'skipped']);
});

test('no release or watch command: skipped, from the settings before the end and from what happened after', () => {
  const ship = (run) => ['small', 'everyone', 'watch'].map((key) => states(run)[key]);
  assert.deepEqual(ship(sample('build', { pipelineSteps: { tests: true, release: false, watch: true } })), ['skipped', 'skipped', 'skipped']);
  assert.deepEqual(ship(sample('build', { pipelineSteps: { tests: true, release: true, watch: false } })), ['pending', 'pending', 'skipped']);
  assert.deepEqual(ship(merged()), ['skipped', 'skipped', 'skipped']);
  assert.deepEqual(ship(merged({ pipelineSteps: { release: false, watch: false }, release: { state: 'released', startedAt: 1, watchedAt: 2 } })), ['done', 'done', 'done']);
});

test('a reverted run', () => {
  const early = pipeView(merged({ release: { state: 'regressed', startedAt: 1, watchedAt: 2, revert: { why: 'errors up' } } }));
  assert.deepEqual([early.nodes.small.state, early.nodes.everyone.state, early.nodes.watch.state, early.reverted], ['done', 'skipped', 'failed', true]);
  assert.equal(early.nodes.watch.more, 'errors up');
  const late = pipeView(merged({ release: { state: 'released', startedAt: 1, revert: { why: 'by a person' } } }));
  assert.deepEqual([late.nodes.everyone.state, late.nodes.watch.state, late.nodes.watch.line], ['done', 'failed', 'Reverted']);
  const never = merged({ release: { state: 'regressed', at: 1, revert: { why: 'by a person' } } });
  never.timeline = never.timeline.filter((entry) => entry.stage !== 'release');
  assert.deepEqual([states(never).small, states(never).everyone, states(never).watch], ['skipped', 'skipped', 'failed']);
});

test('ended runs, with and without lastStage', () => {
  assert.equal(states(sample('cancelled', { lastStage: 'review' })).hunt, 'skipped');
  assert.equal(states(sample('failed', { lastStage: 'fix' })).fix, 'failed');
  assert.equal(pipeStage(sample('cancelled')), 'merge');
  assert.equal(states(sample('failed', {}, ['understand', 'queued', 'setup'])).schedule, 'failed');
  assert.equal(pipeStage({ stage: 'cancelled' }), 'understand');
  // Tried again after a failure at build, then closed on GitHub: lastStage is the old one.
  assert.equal(pipeStage(sample('cancelled', { lastStage: 'build' }, ['build', 'failed', 'build', 'review', 'merge'])), 'merge');
});

test('a run that ended does not say its step is still going on', () => {
  const release = { state: 'pending' };
  for (const [stage, key] of [['queued', 'schedule'], ['setup', 'schedule'], ['finish', 'classify'], ['release', 'small']]) {
    assert.ok(pipeView(sample(stage, { release })).nodes[key].line, stage);
    for (const end of ['cancelled', 'failed']) assert.equal(pipeView(sample(end, { lastStage: stage, release }, [stage])).nodes[key].line, '', `${end} at ${stage}`);
  }
});

test('Learn: an escape wins over the spot check', () => {
  const learn = (delivery) => pipeView(merged({ delivery: { ...lane('auto'), ...delivery } })).learn;
  assert.equal(learn({}), null);
  assert.deepEqual(learn({ spotCheck: true }), { state: 'you', line: 'Spot check: was it fine?' });
  assert.deepEqual(learn({ spotCheck: true, spotChecked: true }), { state: 'done', line: 'Spot check: fine' });
  assert.deepEqual(learn({ spotCheck: true, spotChecked: true, escape: { note: 'wrong total' } }), { state: 'failed', line: 'Escape', more: 'wrong total' });
});

test('a run with almost no fields still draws at every stage', () => {
  for (const stage of [...PATH, 'questions', 'fix', 'reconsider', 'prfix', 'release', 'done', 'waiting', 'cancelled', 'failed']) {
    assert.equal(Object.keys(pipeView({ stage }).nodes).length, PIPE_NODES.length, stage);
    assert.ok(pipeProgress({ stage }).label, stage);
  }
});
