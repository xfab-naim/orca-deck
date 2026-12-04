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
