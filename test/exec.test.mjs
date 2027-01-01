// The command runner, with real child processes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { run } from '../lib/exec.mjs';

const node = (script, opts) => run(process.execPath, ['-e', script], opts);
const STAY_ALIVE = 'setInterval(() => {}, 1000);';

test('a command that runs past its timeout is reported as timed out', async () => {
  const r = await node(STAY_ALIVE, { timeout: 200 });
  assert.equal(r.timedOut, true);
  assert.equal(r.ok, false);
});

test('a command that succeeds did not time out', async () => {
  const r = await node('');
  assert.equal(r.timedOut, false);
  assert.equal(r.ok, true);
});

test('a command that fails by itself did not time out', async () => {
  const r = await node('process.exit(3)');
  assert.equal(r.timedOut, false);
  assert.equal(r.ok, false);
  assert.equal(r.code, 3);
});

test('a missing command did not time out', async () => {
  const r = await run('no-such-command-quarterdeck', []);
  assert.equal(r.timedOut, false);
  assert.equal(r.missing, true);
});

test('a command that catches SIGTERM and exits 0 still timed out', async () => {
  // 2 s, so that the handler is installed before the signal arrives.
  const r = await node(`process.on('SIGTERM', () => process.exit(0)); ${STAY_ALIVE}`, { timeout: 2000 });
  assert.equal(r.timedOut, true);
  assert.equal(r.ok, true);
  assert.equal(r.code, 0);
});

test('a command stopped for too much output did not time out', async () => {
  // The limit is 64 MiB.
  const r = await node(`process.stdout.write('x'.repeat(65 * 1024 * 1024)); ${STAY_ALIVE}`);
  assert.equal(r.timedOut, false);
  assert.equal(r.ok, false);
});

test('a command stopped by a signal from elsewhere did not time out', async () => {
  const r = await node(`process.kill(process.pid, 'SIGTERM'); ${STAY_ALIVE}`);
  assert.equal(r.timedOut, false);
  assert.equal(r.ok, false);
});
