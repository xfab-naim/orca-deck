import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanPieces, MAX_PIECES, mergeOrder, Workflows } from '../lib/workflow.mjs';

const piece = (title, after = [], more = {}) => ({ title, branch: `feat/${title.toLowerCase().replace(/\W+/g, '-')}`, summary: `${title} summary`, files: ['src/'], after, spec: `${title} spec`, ...more });

/** An engine with no Orca behind it: starting a piece only records that it started. */
function engine(hooks = {}) {
  const runs = new Workflows(join(mkdtempSync(join(tmpdir(), 'deck-')), 'runs.json'), () => ({ agents: [], worktrees: [] }), async () => {}, { prState: async () => 'OPEN', ...hooks });
  runs.started = [];
  runs.setUp = async (run) => {
    runs.started.push(run.id);
    run.stage = 'build';
  };
  runs.close = async () => {};
  runs.tell = async (_run, _role, text) => (runs.said = text);
  return runs;
}

function proposed(runs, pieces, more = {}) {
  const run = { id: 'wf-a', title: 'task', task: 'the task', stage: 'understand', options: {}, agents: { understand: 'term_x' }, sessions: {}, rounds: [], log: [], ...more };
  runs.runs = [run];
  runs.handle(run, { event: 'split', title: 'Exports', plan: 'the plan', pieces });
  return run;
}

test('pieces are cleaned: later pieces only, unique branches, a limit', () => {
  const cleaned = cleanPieces([piece('A', [1, 2]), piece('B', [1, 1, 5, 'x']), { title: '', spec: 'x' }, piece('C', [2], { branch: 'feat/a' }), ...Array.from({ length: 12 }, (_, index) => piece(`N${index}`))]);
  assert.equal(cleaned.length, MAX_PIECES);
  assert.deepEqual(cleaned[0].after, []);
  assert.deepEqual(cleaned[1].after, [1]);
  assert.deepEqual(cleaned[2].after, [2]);
  assert.notEqual(cleaned[2].branch, cleaned[0].branch);
});

test('a proposed split waits for the user, and one piece is no split', async () => {
  const runs = engine();
  const run = proposed(runs, [piece('A'), piece('B', [1])]);
  assert.equal(run.stage, 'split');
  assert.equal(run.split.pieces.length, 2);
  await runs.tick();
  assert.deepEqual(runs.started, [], 'nothing starts before the user decides');

  const other = engine();
  other.setUp = async () => {};
  const single = proposed(other, [piece('Only')]);
  assert.equal(single.stage, 'setup');
  assert.equal(single.spec, 'Only spec');
});

test('accepting a split makes a run per piece; a dependent piece waits until the one it needs is ready, then stacks on it', async () => {
  const states = {};
  const runs = engine({ prState: async (url) => states[url] || 'OPEN' });
  const run = proposed(runs, [piece('A'), piece('B', [1]), piece('C')]);
  await runs.splitApprove({ id: run.id });
  assert.equal(run.stage, 'parent');
  assert.deepEqual(runs.runs.map((item) => item.id), ['wf-a', 'wf-a-p1', 'wf-a-p2', 'wf-a-p3']);
  const [, a, b, c] = runs.runs;
  assert.match(b.spec, /piece 2 of 3/);
  assert.match(b.spec, /the plan/);

  await runs.advanceSplits();
  assert.deepEqual(runs.started, ['wf-a-p1', 'wf-a-p3']);
  assert.equal(a.stackOn, null, 'a free piece starts from main');
  assert.equal(b.stage, 'waiting');
  assert.match(b.hold, /piece 1 is not ready for review yet/);

  a.worktree = { branch: 'feat/a' };
  a.pr = { url: 'https://github.com/acme/shop/pull/1' };
  a.stage = 'review';
  await runs.advanceSplits();
  assert.equal(b.stage, 'waiting', 'a draft still in bug hunting is not built on');

  a.stage = 'done';
  await runs.advanceSplits();
  assert.equal(b.stage, 'build');
  assert.deepEqual(b.stackOn, { id: 'wf-a-p1', index: 1, branch: 'feat/a', pr: 'https://github.com/acme/shop/pull/1' });
  assert.equal(run.stage, 'parent', 'the parent stays open while pieces are not merged');

  for (const [item, url] of [[b, 'pr-b'], [c, 'pr-c']]) {
    item.pr = { url };
    item.stage = 'done';
  }
  await runs.advanceSplits();
  assert.match(run.log.at(-1).text, /Merge in this order: 1\. https:\/\/github.com\/acme\/shop\/pull\/1, 2\. pr-b, 3\. pr-c/);

  for (const item of [a, b, c]) item.pr.state = 'MERGED';
  await runs.advanceSplits();
  assert.equal(run.stage, 'done');
});

test("pieces whose branches become the same with the project's prefix get their number", async () => {
  const projects = { get: () => ({ branchPrefix: 'feat/' }) };
  const runs = engine({ projects });
  const run = proposed(runs, [piece('A', [], { branch: 'feat/cart' }), piece('B', [], { branch: 'fix/cart' }), piece('C', [], { branch: 'fix/login' })], { project: { id: 'r1', name: 'shop', remote: 'github.com/acme/shop' } });
  await runs.splitApprove({ id: run.id });
  assert.deepEqual(runs.runs.slice(1).map((item) => item.branchWanted), ['feat/cart', 'feat/cart-2', 'feat/login']);
});

test('a piece whose earlier piece is already merged starts from main; with two open ones it stacks on the last and merges the other', async () => {
  const runs = engine();
  const run = proposed(runs, [piece('A'), piece('B'), piece('C', [1, 2])]);
  await runs.splitApprove({ id: run.id });
  const [, a, b, c] = runs.runs;
  Object.assign(a, { stage: 'done', worktree: { branch: 'feat/a' }, pr: { url: 'pr-a', state: 'OPEN', checkedAt: Date.now() } });
  Object.assign(b, { stage: 'done', worktree: { branch: 'feat/b' }, pr: { url: 'pr-b', state: 'OPEN', checkedAt: Date.now() } });
  assert.deepEqual(runs.stackOf(c), { stackOn: { id: 'wf-a-p2', index: 2, branch: 'feat/b', pr: 'pr-b' }, mergeIn: ['feat/a'] });
  a.pr.state = 'MERGED';
  assert.deepEqual(runs.stackOf(c), { stackOn: { id: 'wf-a-p2', index: 2, branch: 'feat/b', pr: 'pr-b' }, mergeIn: [] });
  b.pr.state = 'MERGED';
  assert.deepEqual(runs.stackOf(c), { stackOn: null, mergeIn: [] });
});

test('the merge order follows the pieces and leaves out cancelled ones and ones without a pull request', () => {
  const at = (index, more) => ({ parent: { index }, stage: 'done', ...more });
  const order = mergeOrder([at(3, { pr: { url: 'c' } }), at(1, { pr: { url: 'a' } }), at(2, { stage: 'cancelled', pr: { url: 'b' } }), at(4, {})]);
  assert.deepEqual(order.map((piece) => piece.pr.url), ['a', 'c']);
});

test('pieces wait while there is no room, and a waiting piece can be started without its merge', async () => {
  let room = 'the limit is reached';
  const runs = engine({ room: () => room });
  const run = proposed(runs, [piece('A'), piece('B', [1])]);
  await runs.splitApprove({ id: run.id, pieces: run.split.pieces });
  await runs.advanceSplits();
  assert.deepEqual(runs.started, []);
  assert.equal(runs.runs[1].hold, 'the limit is reached');
  room = null;
  runs.startPiece({ id: 'wf-a-p2' });
  await runs.advanceSplits();
  assert.deepEqual(runs.started, ['wf-a-p1', 'wf-a-p2']);
});

test('a cancelled earlier piece holds the piece after it, and cancelling the parent cancels the rest', async () => {
  const runs = engine();
  const run = proposed(runs, [piece('A'), piece('B', [1])]);
  await runs.splitApprove({ id: run.id });
  await runs.cancel({ id: 'wf-a-p1' });
  await runs.advanceSplits();
  assert.match(runs.runs[2].hold, /piece 1 was cancelled, so there is nothing to build on/);
  await runs.cancel({ id: run.id });
  assert.deepEqual(runs.runs.map((item) => item.stage), ['cancelled', 'cancelled', 'cancelled']);
});

test('keeping the task whole sends the first agent back to write one spec', async () => {
  const runs = engine();
  const run = proposed(runs, [piece('A'), piece('B')]);
  await runs.splitDecline({ id: run.id });
  assert.equal(run.stage, 'understand');
  assert.equal(run.split, null);
  assert.match(runs.said, /ONE task/);
});

test('a Jira sub-task is made per piece when asked, and a failure does not stop the split', async () => {
  const made = [];
  const runs = engine({
    subtask: async ({ parent, title }) => {
      if (title === 'B') throw new Error('Jira answered 400');
      made.push(`${parent}:${title}`);
      return { key: 'SHOP-91', url: 'https://jira.example/browse/SHOP-91' };
    },
  });
  const run = proposed(runs, [piece('A'), piece('B')], { ticket: { key: 'SHOP-7', url: 'https://jira.example/browse/SHOP-7' } });
  await runs.splitApprove({ id: run.id, subtasks: true });
  assert.deepEqual(made, ['SHOP-7:A']);
  assert.equal(runs.runs[1].ticket.key, 'SHOP-91');
  assert.match(runs.runs[1].spec, /ticket key SHOP-91/);
  assert.equal(runs.runs[2].ticket.key, 'SHOP-7');
  assert.match(runs.runs[2].log.at(-1).text, /No Jira sub-task/);
});

test('manual tests keep their parts, and an old plain line is one test', async () => {
  const { cleanChecklist } = await import('../lib/workflow.mjs');
  const [full, old, bare] = cleanChecklist([
    { title: 'Export a CSV', setup: 'Sign in as admin', steps: ['Open Customers', { do: 'Make data:', commands: 'npm run seed' }, 'Click "Export"', ''], expect: 'A file customers.csv downloads', fail: 'Nothing downloads', skipIf: '' },
    'Click Export and see a file',
    { steps: ['Open Settings'] },
    null,
    { title: '' },
  ]);
  assert.deepEqual(full, { text: 'Export a CSV', reproduce: [{ do: 'Sign in as admin', commands: '' }], steps: [{ do: 'Open Customers', commands: '' }, { do: 'Make data:', commands: 'npm run seed' }, { do: 'Click "Export"', commands: '' }], expect: 'A file customers.csv downloads', fail: 'Nothing downloads', skipIf: '', done: false });
  assert.deepEqual(old, { text: 'Click Export and see a file', done: false });
  assert.equal(bare.text, 'Open Settings');
  assert.equal(cleanChecklist('x').length, 0);
});

test('asking for step-by-step tests sends the builder back, and the rewritten tests keep their ticks', async () => {
  const runs = engine();
  const run = { id: 'wf-m', title: 't', stage: 'manual', options: {}, agents: { builder: 'term_b' }, sessions: {}, rounds: [], log: [], checklist: [{ text: 'Open it. Expected: it opens', done: true }, { text: 'Close it', done: false }] };
  runs.runs = [run];
  await runs.rewriteTests({ id: 'wf-m' });
  assert.equal(run.stage, 'build');
  assert.match(runs.said, /same tests again, in the same order/);
  await runs.handle(run, { event: 'tested', answer: 'Rewritten.', changed: false, checklist: [{ title: 'Open it', reproduce: ['Start the app'], steps: ['Click Open'], expect: 'It opens' }, { title: 'Close it', reproduce: ['Start the app'], steps: ['Click Close'], expect: 'It closes' }] });
  assert.equal(run.stage, 'manual');
  assert.deepEqual(run.checklist.map((item) => [item.text, item.done]), [['Open it', true], ['Close it', false]]);
  assert.deepEqual(run.checklist[0].steps, [{ do: 'Click Open', commands: '' }]);
  await assert.rejects(runs.rewriteTests({ id: 'wf-m' }).then(() => runs.rewriteTests({ id: 'wf-m' })), /not in manual testing/);
});

test('tests without steps to reproduce or steps to test go back once to be written out', async () => {
  const runs = engine();
  const run = { id: 'wf-t', title: 't', stage: 'selftest', options: {}, agents: { builder: 'term_b' }, sessions: {}, rounds: [], log: [] };
  runs.runs = [run];
  await runs.handle(run, { event: 'tested', summary: 'All good', howToRun: 'npm start', checklist: [{ title: 'Open it', steps: ['Click Open'], expect: 'It opens' }] });
  assert.equal(run.stage, 'build');
  assert.match(runs.said, /no steps to reproduce or no steps to test: "Open it"/);
  assert.equal(run.howToRun, 'npm start');
  await runs.handle(run, { event: 'tested', answer: 'Rewritten.', checklist: [{ title: 'Open it', reproduce: [{ do: 'Start it:', commands: 'npm start' }], steps: ['Click **Open**'], expect: 'It opens' }] });
  assert.equal(run.stage, 'manual');
  assert.equal(run.reply, undefined);
  assert.deepEqual(run.checklist[0].reproduce, [{ do: 'Start it:', commands: 'npm start' }]);
  assert.equal(run.howToRun, 'npm start');
  // Only once: a second thin list is shown as it is rather than sent back again.
  run.stage = 'selftest';
  run.testsSentBack = true;
  await runs.handle(run, { event: 'tested', summary: 'ok', checklist: [{ title: 'Thin', steps: ['x'] }] });
  assert.equal(run.stage, 'manual');
});

test('runs waiting on old one-line tests have them rewritten once, one run at a time, ticks kept', async () => {
  const runs = engine();
  const old = (id, checklist) => ({ id, title: id, stage: 'manual', options: {}, agents: { builder: 'term_' + id }, sessions: {}, rounds: [], log: [], checklist });
  const a = old('wf-a', [{ text: 'Open it. Expected: it opens', done: true }, { text: 'Close it', done: false }]);
  const b = old('wf-b', [{ text: 'Open it', done: false }]);
  const ticked = old('wf-c', [{ text: 'Open it', done: true }]);
  runs.runs = [ticked, a, b];
  await runs.upgradeTests();
  assert.equal(ticked.stage, 'manual');
  assert.equal(a.stage, 'build');
  assert.equal(b.stage, 'manual');
  assert.match(runs.said, /steps to reproduce and steps to test/);
  await runs.handle(a, { event: 'tested', answer: 'Rewritten.', checklist: [{ title: 'Open it', reproduce: ['Start it'], steps: ['Click Open'], expect: 'It opens' }, { title: 'Close it', reproduce: ['Start it'], steps: ['Click Close'], expect: 'It closes' }] });
  assert.equal(a.stage, 'manual');
  assert.deepEqual(a.checklist.map((item) => item.done), [true, false]);
  await runs.upgradeTests();
  assert.equal(b.stage, 'build');
  b.stage = 'manual';
  await runs.upgradeTests();
  assert.equal(b.stage, 'manual');
});

test('manual testing can be skipped, at the start or from the manual step', async () => {
  const runs = engine();
  const make = (id, options = {}) => ({ id, title: id, stage: 'selftest', options, agents: { builder: 'term_' + id }, sessions: {}, rounds: [], log: [] });
  const skipping = make('wf-s', { skipManual: true });
  const asking = make('wf-k');
  runs.runs = [skipping, asking];
  const thin = { event: 'tested', summary: 'ok', howToRun: 'npm start', checklist: [{ title: 'Open it', steps: ['Click Open'] }] };
  await runs.handle(skipping, thin);
  assert.equal(skipping.stage, 'pr');
  assert.equal(skipping.manualSkipped, true);
  assert.match(runs.said, /The user skipped manual testing\..*not tested by hand/s);
  asking.testsSentBack = true;
  await runs.handle(asking, thin);
  assert.equal(asking.stage, 'manual');
  await assert.rejects(runs.createPr({ id: 'wf-k' }), /Tick every checklist item/);
  await runs.createPr({ id: 'wf-k', skip: true });
  assert.equal(asking.stage, 'pr');
  assert.match(asking.log.at(-1).text, /You skipped manual testing/);
});

test('a closed bug hunter is replaced after fixes, and a failed run can be tried again', async () => {
  const runs = engine();
  const launched = [];
  runs.launch = async (run, role, _selector, prompt) => { launched.push([role, prompt]); run.agents[role] = `term_new_${role}`; };
  runs.tell = async () => { throw new Error('terminal_not_writable'); };
  const run = { id: 'wf-r', title: 't', stage: 'fix', round: 1, options: {}, worktree: { selector: 'path:/x' }, pr: { url: 'https://github.com/acme/shop-web/pull/9' }, agents: { reviewer: 'term_gone', fixer: 'term_f' }, sessions: {}, rounds: [], bugs: [[{ title: 'b' }]], log: [] };
  runs.runs = [run];
  await runs.handle(run, { event: 'fixed', summary: 'fixed b' });
  assert.equal(run.stage, 'review');
  assert.equal(run.round, 2);
  assert.equal(launched[0][0], 'reviewer');
  assert.match(run.log.at(-1).text, /terminal was closed, so a new one started bug hunt round 2/);
  // A run that failed in a step goes back to it; with no agent open, a new one continues.
  Object.assign(run, { stage: 'failed', lastStage: 'review', error: 'terminal_not_writable' });
  await runs.retry({ id: 'wf-r' });
  assert.equal(run.stage, 'review');
  assert.equal(run.error, null);
  assert.equal(launched[1][0], 'reviewer');
  assert.match(launched[1][1], /lost part-way/);
  await assert.rejects(runs.retry({ id: 'wf-r' }), /cannot be tried again/);
});

test('an accepted split gets a worktree for the whole task before any piece starts', async () => {
  const runs = engine();
  const order = [];
  runs.makeHome = async (run) => {
    order.push(`home:${runs.runs.length}`);
    run.home = { name: 'task-wf-a', path: '/wt/task', selector: 'path:/wt/task', branch: 'feat/task' };
    return run.home;
  };
  const run = proposed(runs, [piece('A'), piece('B', [1])]);
  await runs.splitApprove({ id: run.id });
  assert.deepEqual(order, ['home:1'], 'made while the pieces did not exist yet');
  assert.equal(run.home.path, '/wt/task');
  assert.match(run.log.at(-2).text, /Worktree "task-wf-a" made for the whole task/);
});

test('a split still goes ahead when the whole task cannot get a worktree', async () => {
  const runs = engine();
  runs.makeHome = async () => { throw new Error('Orca is not running'); };
  const run = proposed(runs, [piece('A'), piece('B')]);
  await runs.splitApprove({ id: run.id });
  assert.equal(run.stage, 'parent');
  assert.equal(run.home, undefined);
  assert.ok(run.log.some((entry) => /No worktree for the whole task \(Orca is not running\)/.test(entry.text)));
  await runs.tick();
  assert.deepEqual(runs.started, ['wf-a-p1', 'wf-a-p2']);
});
