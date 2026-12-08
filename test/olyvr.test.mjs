import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lastEvents, stateOf } from '../lib/olyvr.mjs';

const session = (overrides = {}) => ({ status: 'running', turn_started_at: 100, turn_ended_at: 0, updated: 90, created: 80, last_answer: '', ...overrides });
const ev = (kind, text, turn = 2) => ({ kind, text, turn });

test('a running turn that calls a tool is working, with the tool name', () => {
  const now = stateOf(session(), [ev('status', 'Claude started', 2), ev('tool', 'Bash {"command": "ls"}'), ev('tool_result', 'x')], true);
  assert.equal(now.state, 'working');
  assert.equal(now.tool, 'Bash');
  assert.equal(now.stateStartedAt, 100_000);
});

test('an approval as the last event of a running turn needs the person', () => {
  const now = stateOf(session(), [ev('tool', 'Bash {}'), ev('approval', 'Waiting for approval: Bash rm -rf build')], true);
  assert.equal(now.state, 'blocked');
  assert.equal(now.approval, 'Bash rm -rf build');
});

test('a finished turn is done, with its answer, even while the process lingers', () => {
  const now = stateOf(session({ status: 'done', turn_ended_at: 200, last_answer: 'All set.' }), [ev('text', 'All set.'), ev('status', 'Finished')], true);
  assert.equal(now.state, 'done');
  assert.equal(now.tool, null);
  assert.equal(now.lastMessage, 'All set.');
  assert.equal(now.stateStartedAt, 200_000);
});

test('tools of an earlier turn do not count for the current one', () => {
  const now = stateOf(session(), [ev('tool', 'Edit {}', 1), ev('status', 'Finished', 1), ev('user', 'next', 2)], true);
  assert.equal(now.state, 'working');
  assert.equal(now.tool, null);
});

test('lastEvents skips a half-written last line and a missing file', () => {
  const folder = mkdtempSync(join(tmpdir(), 'olyvr-'));
  const file = join(folder, 'ds_1.jsonl');
  writeFileSync(file, `${JSON.stringify(ev('user', 'hi', 1))}\n${JSON.stringify(ev('text', 'hello', 1))}\n{"kind": "to`);
  assert.deepEqual(lastEvents(file).map((event) => event.kind), ['user', 'text']);
  assert.deepEqual(lastEvents(join(folder, 'none.jsonl')), []);
});
