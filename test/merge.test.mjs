import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_PR_FIXES, MERGE_CHECK_MS, prNeeds, Workflows } from '../lib/workflow.mjs';

/** An engine with no Orca or GitHub behind it: GitHub answers what the test says, agents are only recorded. */
function engine(statuses, hooks = {}) {
  const runs = new Workflows(join(mkdtempSync(join(tmpdir(), 'deck-')), 'runs.json'), () => ({ agents: [], worktrees: [] }), async () => {}, { prStatus: async () => statuses.shift() ?? null, ...hooks });
  runs.launched = [];
  runs.launch = async (run, role, _selector, prompt) => {
    runs.launched.push({ role, prompt });
    run.agents[role] = `term_${runs.launched.length}`;
  };
  runs.close = async (run, role) => delete run.agents[role];
  return runs;
}

const open = (more = {}) => ({ state: 'OPEN', conflicts: false, checks: 'SUCCESS', threads: 0, changesRequestedAt: 0, head: 'abc', ...more });

async function ready(runs) {
  const run = { id: 'wf-m', title: 'task', task: 't', stage: 'finish', options: {}, agents: { finisher: 'term_f' }, sessions: {}, rounds: [], log: [], round: 1, worktree: { selector: 'path:/w', branch: 'feat/x' }, pr: { url: 'https://github.com/acme/shop/pull/7' } };
  runs.runs = [run];
  await runs.handle(run, { event: 'ready', url: run.pr.url });
  return run;
}

test('prNeeds lists conflicts, failing checks, open threads, and only new requests for changes', () => {
  assert.deepEqual(prNeeds(open()), []);
  assert.equal(prNeeds(open({ checks: 'PENDING' })).length, 0, 'checks still running are waited for');
  const needs = prNeeds(open({ conflicts: true, checks: 'FAILURE', threads: 2, changesRequestedAt: 50 }), 10);
  assert.equal(needs.length, 4);
  assert.match(needs[2], /2 unresolved review threads/);
  assert.equal(prNeeds(open({ changesRequestedAt: 50 }), 100).length, 0, 'a request older than the last fix is already handled');
});

test('ready for review is not done: the run waits for the merge, fixes what it needs, and is done when merged', async () => {
  const statuses = [open(), open({ threads: 1 }), open({ threads: 0, head: 'def' }), open({ state: 'MERGED' })];
  const runs = engine(statuses);
  const run = await ready(runs);
  assert.equal(run.stage, 'merge');
  assert.match(run.log.at(-1).text, /checked every 3 minutes/);

  let now = Date.now();
  await runs.advanceMerges(now);
  assert.equal(statuses.length, 4, 'not looked at again right after being made ready');

  now += MERGE_CHECK_MS;
  await runs.advanceMerges(now);
  assert.equal(run.stage, 'merge', 'nothing to fix');

  now += MERGE_CHECK_MS;
  await runs.advanceMerges(now);
  assert.equal(run.stage, 'prfix', 'a review thread starts a fixing agent');
  assert.equal(runs.launched[0].role, 'prfixer');
  assert.match(runs.launched[0].prompt, /1 unresolved review thread/);
  assert.match(runs.launched[0].prompt, /fix-pr/);

  await runs.handle(run, { event: 'pr_fixed', summary: 'Renamed the helper.' });
  assert.equal(run.stage, 'merge');
  assert.equal(run.agents.prfixer, undefined, 'the fixing session is closed');

  now = Date.now() + MERGE_CHECK_MS;
  await runs.advanceMerges(now);
  assert.equal(run.stage, 'merge');
  now += MERGE_CHECK_MS;
  await runs.advanceMerges(now);
  assert.equal(run.stage, 'done');
  assert.match(run.log.at(-1).text, /merged/);
});

test('a closed pull request cancels the run; what a round could not fix waits for a change, and the rounds are limited', async () => {
  const closed = engine([open({ state: 'CLOSED' })]);
  const gone = await ready(closed);
  await closed.advanceMerges(Date.now() + MERGE_CHECK_MS);
  assert.equal(gone.stage, 'cancelled');

  const failing = () => open({ checks: 'FAILURE' });
  const statuses = [failing(), failing()];
  const runs = engine(statuses);
  const run = await ready(runs);
  let now = Date.now() + MERGE_CHECK_MS;
  await runs.advanceMerges(now);
  assert.equal(run.stage, 'prfix');
  run.stage = 'merge'; // the round ended without fixing it; the same commit still fails
  now += MERGE_CHECK_MS;
  await runs.advanceMerges(now);
  assert.equal(runs.launched.length, 1, 'the same picture is not handed to another round');

  run.merge.fixes = MAX_PR_FIXES;
  statuses.push(open({ checks: 'FAILURE', head: 'new' }));
  now += MERGE_CHECK_MS;
  await runs.advanceMerges(now);
  assert.equal(runs.launched.length, 1);
  assert.match(run.log.at(-1).text, /left to you/);

  runs.checkMerge({ id: run.id });
  statuses.push(open({ checks: 'FAILURE', head: 'new' }));
  await runs.advanceMerges(now);
  assert.equal(runs.launched.length, 2, 'Check now gives it another go');
});

test('a fixing agent waits while another agent works on the pull request or there is no room', async () => {
  const runs = engine([open({ conflicts: true })], { prBusy: () => 'a review is running' });
  const run = await ready(runs);
  await runs.advanceMerges(Date.now() + MERGE_CHECK_MS);
  assert.equal(run.stage, 'merge');
  assert.equal(run.merge.held, 'a review is running');
  assert.equal(runs.launched.length, 0);
});
