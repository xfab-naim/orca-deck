// The task board: its columns and words, which steps a card came through, and which cards have just moved.
// Pure data, no DOM; app.js draws it and test/task-board.test.mjs tests it. Not lib/board.mjs, the agents' work board.

export const TB_COLUMNS = [
  { key: 'plan', title: 'Planning', stages: ['understand', 'questions', 'plan', 'split', 'acceptance', 'queued', 'setup', 'waiting'] },
  { key: 'build', title: 'In progress', stages: ['build'] },
  { key: 'test', title: 'Testing', stages: ['selftest', 'manual'] },
  { key: 'review', title: 'In review', stages: ['pr', 'review', 'fix', 'reconsider', 'finish', 'merge', 'prfix', 'release'] },
  { key: 'done', title: 'Done', stages: ['done'] },
];
export const TB_WORDS = { acceptance: 'Writing hidden tests', queued: 'Queued', release: 'Releasing', understand: 'Reading the code', questions: 'Questions for you', plan: 'Plan to approve', reconsider: 'Reconsider the approach', split: 'Split to approve', setup: 'Setting up', waiting: 'Waiting for earlier pieces', build: 'Building', selftest: 'Agent is testing', manual: 'Your turn to test', pr: 'Opening the pull request', review: 'Being reviewed', fix: 'Fixing review notes', finish: 'Finishing', merge: 'Waiting for review and merge', prfix: 'Fixing what reviewers found', done: 'Done' };

/** The stage a run counts as on the board: for a failed run, the step it failed at. */
export function boardStage(run) {
  if (run.stage !== 'failed') return run.stage;
  return [...(run.timeline || [])].reverse().find((step) => !['failed', 'cancelled'].includes(step.stage))?.stage || 'build';
}

/** A split task's stage on the board: that of its least advanced unfinished piece. */
export function parentStage(run, pieces) {
  const order = TB_COLUMNS.flatMap((column) => column.stages);
  const open = pieces.filter((piece) => !['done', 'cancelled'].includes(piece.stage));
  if (run.stage === 'done' || (pieces.length && !open.length)) return 'done';
  if (!open.length) return run.stage === 'split' ? 'split' : 'understand';
  return open.map(boardStage).sort((a, b) => order.indexOf(a) - order.indexOf(b))[0];
}

// How far along each stage is; stages in one group are equal. Not the order of TB_COLUMNS, which only places cards.
const PROGRESS = [
  ['waiting', 'understand', 'questions', 'split'], ['plan'], ['acceptance'], ['queued'], ['setup'], ['build'], ['selftest'], ['manual'],
  ['pr'], ['review', 'fix', 'reconsider'], ['finish'], ['prfix'], ['merge'], ['release'], ['done'],
];
const progress = (stage) => PROGRESS.findIndex((group) => group.includes(stage));

/** Whether going from one stage to another is a step back. */
export const isBack = (from, to) => progress(to) < progress(from);

/**
 * The steps a run went through: [{ stage, at, since }]. `at` is when it arrived there, `since` when it last
 * started there. A failure, or trying the same step again, is not a step of its own.
 */
export function runSteps(run) {
  const steps = [];
  for (const { stage, at } of run.timeline || []) {
    if (['failed', 'cancelled', 'parent'].includes(stage)) continue;
    if (steps.at(-1)?.stage === stage) steps.at(-1).since = at;
    else steps.push({ stage, at, since: at });
  }
  return steps;
}

/** The places a split task's card has been in: its own steps before the split, then parentStage replayed over its pieces' timelines. */
export function placeSteps(run, pieces) {
  const own = run.timeline || [];
  const moments = pieces.flatMap((piece) => (piece.timeline || []).map((entry) => entry.at));
  if (!moments.length) return [];
  const split = Math.min(...moments);
  const steps = runSteps({ timeline: own.filter((entry) => entry.at < split) });
  const asOf = (item, time) => {
    const timeline = (item.timeline || []).filter((entry) => entry.at <= time);
    return { ...item, timeline, stage: timeline.at(-1)?.stage };
  };
  moments.push(...own.filter((entry) => entry.stage === 'done' && entry.at >= split).map((entry) => entry.at));
  for (const time of [...new Set(moments)].sort((a, b) => a - b)) {
    const stage = parentStage(asOf(run, time), pieces.map((piece) => asOf(piece, time)).filter((piece) => piece.stage));
    // `since` stays: another piece moving does not restart the time the card has been in this place.
    if (steps.at(-1)?.stage !== stage) steps.push({ stage, at: time, since: time });
  }
  return steps;
}

/** The last move of a list of steps, { from, to, back }, or null when there was none. */
export function lastMove(steps) {
  if (steps.length < 2) return null;
  const [from, to] = steps.slice(-2).map((step) => step.stage);
  return { from, to, back: isBack(from, to) };
}

/** What a card says about its steps: { current, move }, and for a split task `moved`, the piece that moved last with its move. */
export function cardSteps(run, pieces) {
  const steps = pieces.length ? placeSteps(run, pieces) : runSteps(run);
  const move = lastMove(steps);
  const moved = pieces
    .filter((piece) => piece.stage !== 'cancelled')
    .map((piece) => ({ piece, steps: runSteps(piece) }))
    .filter((item) => item.steps.length > 1)
    .sort((a, b) => b.steps.at(-1).at - a.steps.at(-1).at)[0];
  const pieceMove = moved ? lastMove(moved.steps) : null;
  // Waiting for earlier pieces is not going back: once a first piece is past its setup, the pieces still waiting
  // for it place the card, and a piece whose setup is tried again waits once more.
  for (const item of [move, pieceMove]) if (pieces.length && item?.to === 'waiting') item.back = false;
  return { current: steps.at(-1) || null, move, moved: moved ? { piece: moved.piece, move: pieceMove } : null };
}

export const MOVED_SECONDS = 60;

/**
 * Notes where every card of the board is now and marks the ones that moved since the last drawing.
 * `seen` is a Map of run id to { at, left }, `left` being the seconds a card stays marked; `cards` is [{ id, at }].
 */
export function trackMoves(seen, cards) {
  const before = new Map(seen);
  seen.clear();
  for (const { id, at } of cards) {
    const old = before.get(id);
    seen.set(id, { at, left: old && at > old.at ? MOVED_SECONDS : old?.left || 0 });
  }
}

/** One second passed: takes it off every marked card. True when there was one, so the board is drawn again. */
export function countDown(seen) {
  const marked = [...seen.values()].filter((card) => card.left > 0);
  for (const card of marked) card.left -= 1;
  return marked.length > 0;
}
