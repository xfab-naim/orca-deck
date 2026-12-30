import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MOVED_SECONDS, TB_COLUMNS, TB_WORDS, cardSteps, countDown, isBack, lastMove, parentStage, placeSteps, runSteps, trackMoves } from '../public/task-board.js';

/** A run from its timeline, written as [stage, time] pairs; it is at the last one. */
const sample = (timeline, extra = {}) => ({
  id: 'wf-1', title: 'Round the cart (SHOP-123)', project: { name: 'shop-web', remote: 'acme/shop-web' },
  stage: timeline.at(-1)?.[0], timeline: timeline.map(([stage, at]) => ({ stage, at })), ...extra,
});
const piece = (index, timeline) => sample(timeline, { id: `wf-1-p${index}`, parent: { id: 'wf-1', index } });
const parent = (...later) => sample([['understand', 1], ['split', 5], ['parent', 10], ...later]);
const places = (run, pieces) => placeSteps(run, pieces).map((step) => [step.stage, step.at]);

test('every stage of the board has words and a place in the order', () => {
  for (const stage of TB_COLUMNS.flatMap((column) => column.stages)) {
    assert.ok(TB_WORDS[stage], stage);
    assert.equal(isBack('done', stage), stage !== 'done', stage);
  }
});

test('the last move is from the previous step to the current one', () => {
  const run = sample([['setup', 1], ['build', 2], ['selftest', 3]]);
  assert.deepEqual(lastMove(runSteps(run)), { from: 'build', to: 'selftest', back: false });
  assert.deepEqual(cardSteps(run, []).current, { stage: 'selftest', at: 3, since: 3 });
});

test('no move with one step or no timeline', () => {
  assert.equal(cardSteps(sample([['understand', 1]]), []).move, null);
  assert.deepEqual(cardSteps({ id: 'wf-1', stage: 'build' }, []), { current: null, move: null, moved: null });
});

test('a failure or a retry at the same step is not a move, and the time counts from the retry', () => {
  const failed = sample([['setup', 1], ['build', 2], ['failed', 3]]);
  assert.deepEqual(lastMove(runSteps(failed)), { from: 'setup', to: 'build', back: false });
  const retried = sample([['setup', 1], ['build', 2], ['failed', 3], ['build', 4]]);
  assert.deepEqual(runSteps(retried).at(-1), { stage: 'build', at: 2, since: 4 });
  assert.deepEqual(lastMove(runSteps(retried)), { from: 'setup', to: 'build', back: false });
});

test('which moves go back', () => {
  for (const [from, to] of [['manual', 'build'], ['plan', 'understand'], ['merge', 'prfix']]) assert.equal(isBack(from, to), true, `${from} to ${to}`);
  for (const [from, to] of [['fix', 'review'], ['questions', 'understand'], ['waiting', 'setup'], ['prfix', 'merge']]) assert.equal(isBack(from, to), false, `${from} to ${to}`);
});

test("a split task's history is its own steps, then the places its pieces gave it", () => {
  const pieces = [
    piece(1, [['waiting', 10], ['setup', 20], ['build', 30], ['selftest', 50]]),
    piece(2, [['waiting', 11], ['setup', 21], ['build', 40], ['selftest', 60]]),
  ];
  assert.deepEqual(places(parent(), pieces), [['understand', 1], ['split', 5], ['waiting', 10], ['setup', 20], ['build', 40], ['selftest', 60]]);
  assert.equal(placeSteps(parent(), pieces).at(-1).stage, parentStage(parent(), pieces));
  assert.deepEqual(cardSteps(parent(), pieces).move, { from: 'build', to: 'selftest', back: false });
});

test('a split task goes back with its least advanced piece', () => {
  const pieces = [piece(1, [['build', 10], ['selftest', 20], ['manual', 30], ['build', 50]]), piece(2, [['build', 11], ['selftest', 40]])];
  assert.deepEqual(cardSteps(parent(), pieces).move, { from: 'selftest', to: 'build', back: true });
});

test('another piece moving does not restart the time in the place', () => {
  const pieces = [piece(1, [['build', 10]]), piece(2, [['build', 11], ['selftest', 40]])];
  assert.deepEqual(cardSteps(parent(), pieces).current, { stage: 'build', at: 10, since: 10 });
});

test('a card placed by the pieces that wait for the first one did not go back', () => {
  const pieces = [piece(1, [['waiting', 10], ['setup', 20], ['build', 30]]), piece(2, [['waiting', 10]])];
  assert.deepEqual(cardSteps(parent(), pieces).move, { from: 'setup', to: 'waiting', back: false });
});

test('a piece that waits again after its setup failed did not go back, on both lines', () => {
  const { move, moved } = cardSteps(parent(), [piece(1, [['waiting', 10], ['setup', 20], ['failed', 30], ['waiting', 40]])]);
  assert.deepEqual(move, { from: 'setup', to: 'waiting', back: false });
  assert.deepEqual(moved.move, move);
});

test("a split task ends with its pieces or with the parent's own done", () => {
  assert.deepEqual(places(parent(['done', 40]), [piece(1, [['merge', 10], ['done', 30]]), piece(2, [['merge', 10], ['cancelled', 35]])]).slice(-2), [['merge', 10], ['done', 35]]);
  assert.deepEqual(places(parent(['done', 40]), [piece(1, [['merge', 10]])]).at(-1), ['done', 40]);
  assert.deepEqual(placeSteps(parent(), [{ id: 'wf-1-p1', stage: 'build' }]), []);
});

test('the piece that moved last, leaving out cancelled ones, single steps and retries', () => {
  const pieces = [
    piece(1, [['setup', 10], ['build', 20], ['failed', 80], ['build', 90]]),
    piece(2, [['setup', 10], ['manual', 25], ['build', 30]]),
    piece(3, [['setup', 10], ['build', 40], ['cancelled', 50]]),
    piece(4, [['waiting', 60]]),
  ];
  const { moved } = cardSteps(parent(), pieces);
  assert.equal(moved.piece.parent.index, 2);
  assert.deepEqual(moved.move, { from: 'manual', to: 'build', back: true });
  assert.equal(cardSteps(parent(), [pieces[3]]).moved, null);
});

const marked = (seen) => [...seen].filter(([, card]) => card.left > 0).map(([id]) => id);
const at = (run) => ({ id: run.id, at: cardSteps(run, []).current?.at });

test('a card is marked when its step is newer, within a column or across columns', () => {
  const seen = new Map();
  const path = [['build', 1], ['selftest', 2], ['manual', 3]];
  trackMoves(seen, [at(sample(path.slice(0, 1))), { id: 'wf-2', at: 1 }]);
  assert.deepEqual(marked(seen), []);
  trackMoves(seen, [at(sample(path.slice(0, 2))), { id: 'wf-2', at: 1 }]);
  assert.deepEqual(marked(seen), ['wf-1']);
  seen.get('wf-1').left = 0;
  trackMoves(seen, [at(sample(path)), { id: 'wf-2', at: 1 }]);
  assert.deepEqual(marked(seen), ['wf-1']);
});

test('nothing is marked on first sight, without a change, for a new card or after clearing', () => {
  const seen = new Map();
  trackMoves(seen, [{ id: 'wf-1', at: 1 }, { id: 'wf-3', at: undefined }]);
  trackMoves(seen, [{ id: 'wf-1', at: 1 }, { id: 'wf-2', at: 9 }, { id: 'wf-3', at: undefined }]);
  assert.deepEqual(marked(seen), []);
  trackMoves(seen, [{ id: 'wf-2', at: 9 }]);
  assert.deepEqual([...seen.keys()], ['wf-2']);
  trackMoves(seen, [{ id: 'wf-1', at: 5 }]);
  assert.deepEqual(marked(seen), []);
  seen.clear();
  trackMoves(seen, [{ id: 'wf-1', at: 7 }]);
  assert.deepEqual(marked(seen), []);
});

test('a mark lasts its seconds through redraws, and another move starts them again', () => {
  const seen = new Map();
  const second = (time) => { const drawn = countDown(seen); trackMoves(seen, [{ id: 'wf-1', at: time }]); return drawn; };
  trackMoves(seen, [{ id: 'wf-1', at: 1 }]);
  assert.equal(second(2), false);
  for (let count = 0; count < 10; count += 1) assert.equal(second(2), true);
  assert.equal(seen.get('wf-1').left, MOVED_SECONDS - 10);
  second(3);
  assert.equal(seen.get('wf-1').left, MOVED_SECONDS);
  for (let count = 0; count < MOVED_SECONDS; count += 1) assert.equal(second(3), true);
  assert.deepEqual(marked(seen), []);
  assert.equal(second(3), false);
});
