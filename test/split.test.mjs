import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanPieces, MAX_PIECES, Workflows } from '../lib/workflow.mjs';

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

test('accepting a split makes a run per piece; free pieces start, dependent ones wait for the merge', async () => {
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
  assert.equal(b.stage, 'waiting');
  assert.match(b.hold, /piece 1 has no pull request yet/);

  a.pr = { url: 'pr-a' };
  a.stage = 'done';
  await runs.advanceSplits();
  assert.match(b.hold, /not merged yet/);

  states['pr-a'] = 'MERGED';
  a.pr.checkedAt = 0;
  await runs.advanceSplits();
  assert.equal(b.stage, 'build');
  assert.equal(run.stage, 'parent', 'the parent stays open while pieces are not merged');

  for (const [item, url] of [[b, 'pr-b'], [c, 'pr-c']]) {
    item.pr = { url, state: 'MERGED' };
    item.stage = 'done';
  }
  await runs.advanceSplits();
  assert.equal(run.stage, 'done');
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
  assert.match(runs.runs[2].hold, /piece 1 was cancelled/);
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
