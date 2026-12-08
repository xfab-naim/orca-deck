import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Workflows } from '../lib/workflow.mjs';

// tell() must mark the run as sent before the send finishes, so a poll that runs
// while the message is on its way does not read the agent's previous answer as the reply.
test('a run counts as sent as soon as a message starts on its way', async () => {
  const runs = new Workflows(join(mkdtempSync(join(tmpdir(), 'deck-')), 'runs.json'), () => ({ agents: [], worktrees: [] }), async () => {});
  const run = { id: 'wf-test', sentAt: 0, agents: { understand: 'term_x' }, log: [] };
  const before = Date.now();
  const sending = runs.tell(run, 'understand', 'answers').catch(() => {});
  assert.ok(run.sentAt >= before, 'sentAt is set before the send is awaited');
  await sending;
});

// An agent cannot tell how long it has worked, so the budget names the clock time it ends.
test('a step budget names the clock time it ends', async () => {
  const { budget } = await import('../lib/workflow.mjs');
  const at = new Date(2026, 11, 9, 1, 42).getTime();
  assert.match(budget('build', at), /30 minutes, so until 02:12 \(it is 01:42 now\)/);
});

test('more time tells the agent the real clock and clears the stuck note', async () => {
  const runs = new Workflows(join(mkdtempSync(join(tmpdir(), 'deck-')), 'runs.json'), () => ({ agents: [], worktrees: [] }), async () => {});
  const run = { id: 'wf-more', stage: 'build', stuck: true, sentAt: Date.now() - 6 * 60_000, timeline: [{ stage: 'build', at: Date.now() - 6 * 60_000 }], agents: { builder: 'term_x' }, log: [] };
  runs.runs = [run];
  let said = '';
  runs.agentOf = () => ({ handle: 'term_x' });
  runs.roleOf = () => 'builder';
  runs.tell = async (_run, _role, text) => (said = text);
  await runs.moreTime({ id: 'wf-more' });
  assert.equal(run.stuck, false);
  assert.match(said, /6 minutes ago/);
  assert.match(said, /30 more minutes, until \d\d:\d\d/);
});
