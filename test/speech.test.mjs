import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { OFF, createSpeech } from '../lib/speech.mjs';

const sha = (text) => createHash('sha256').update(text).digest('hex');
const CONTENT = { 'a.wasm': 'runtime', 'b.tzf.gz': 'the model pack', 'c.onnx.gz': 'voice' };
const files = Object.entries(CONTENT).map(([name, text], index) => ({ key: ['wasm', 'pack', 'vad'][index], name, url: `https://example.test/${name}`, size: text.length, sha256: sha(text) }));

/** A speech service on a temp home, with a fake network and fake workers. `served` can be changed by a test. */
function setup(options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'deck-speech-'));
  const made = { home, fetched: [], workers: [], timers: [], served: { ...CONTENT } };
  const fetch = async (url) => {
    made.fetched.push(url);
    const entry = made.served[url.split('/').pop()];
    const body = typeof entry === 'function' ? entry() : entry;
    if (body instanceof Error) throw body;
    return body === undefined ? new Response('no', { status: 404 }) : new Response(body);
  };
  const startWorker = (paths) => {
    const worker = new EventEmitter();
    Object.assign(worker, { paths, posted: [], terminate: () => (worker.terminated = true) });
    worker.postMessage = (message) => {
      worker.posted.push(message);
      const phrases = message.op === 'push' ? [`heard ${message.pcm.length}`] : message.op === 'finish' ? ['the end.'] : [];
      if (!worker.silent) queueMicrotask(() => worker.emit('message', { id: message.id, phrases }));
    };
    queueMicrotask(() => worker.emit('message', { ready: true }));
    made.workers.push(worker);
    return worker;
  };
  const timers = { set: (run) => made.timers.push(run), clear: () => {} };
  made.speech = createSpeech({ home, fetch, startWorker, files, timers, ...options });
  return made;
}
/** Presses start once, then waits on the status as the page does; when ready, start gives the stream. */
async function start(speech) {
  await speech.request({ op: 'start' });
  for (let i = 0; i < 50; i++) {
    const now = speech.status();
    if (now.state === 'error') return now;
    if (now.state === 'ready') return speech.request({ op: 'start' });
    await tick();
  }
  throw new Error('never ready');
}
const pcm = (count) => Buffer.alloc(count * 2).toString('base64');
const refused = (status, message) => (error) => error.status === status && message.test(error.message);

test('the first start downloads the files and reports progress; the second downloads nothing', async () => {
  const made = setup();
  assert.equal(made.speech.status().state, 'missing');
  const first = await made.speech.request({ op: 'start' });
  assert.equal(first.state, 'downloading');
  assert.equal(first.received, 0);
  assert.equal(first.total, 26);
  const ready = await start(made.speech);
  assert.equal(ready.state, 'ready');
  assert.equal(made.speech.status().received, 26);
  assert.deepEqual(readdirSync(join(made.home, 'speech')).sort(), Object.keys(CONTENT));
  assert.equal(made.fetched.length, 3);
  assert.equal(made.workers[0].paths.pack, join(made.home, 'speech', 'b.tzf.gz'));

  // A new server on the same home finds the files and asks the network for nothing.
  const again = createSpeech({ home: made.home, files, startWorker: () => made.workers[0], fetch: async () => assert.fail('downloaded again') });
  await again.request({ op: 'start' });
  await tick();
  assert.equal(again.status().error, null);
});

test('two starts during a download share one download', async () => {
  const made = setup();
  await Promise.all([made.speech.request({ op: 'start' }), made.speech.request({ op: 'start' })]);
  await start(made.speech);
  assert.equal(made.fetched.length, 3);
  assert.equal(made.workers.length, 1);
});

test('a file with the wrong hash is not kept, and the next start tries again', async () => {
  const made = setup();
  made.served['b.tzf.gz'] = 'something else!';
  const failed = await start(made.speech);
  assert.equal(failed.state, 'error');
  assert.match(failed.error, /b\.tzf\.gz is not the file that was expected/);
  assert.deepEqual(readdirSync(join(made.home, 'speech')), ['a.wasm']);
  made.served['b.tzf.gz'] = CONTENT['b.tzf.gz'];
  assert.equal((await start(made.speech)).state, 'ready');
  assert.ok(existsSync(join(made.home, 'speech', 'b.tzf.gz')));
});

test('HTTP 404 and a network error give the plain message', async () => {
  const made = setup();
  delete made.served['a.wasm'];
  assert.equal((await start(made.speech)).error, 'Could not download the speech model: HTTP 404. Check the connection and press the microphone again.');
  made.served['a.wasm'] = Object.assign(new TypeError('fetch failed'), { cause: new Error('getaddrinfo ENOTFOUND example.test') });
  assert.equal((await start(made.speech)).error, 'Could not download the speech model: getaddrinfo ENOTFOUND example.test. Check the connection and press the microphone again.');
});

test('start, audio and stop pass the sound to the worker and return its phrases in order', async () => {
  const made = setup();
  const { stream } = await start(made.speech);
  const sound = Buffer.alloc(4);
  sound.writeInt16LE(-32768, 0);
  sound.writeInt16LE(16384, 2);
  assert.deepEqual(await made.speech.request({ op: 'audio', stream, pcm: sound.toString('base64') }), { phrases: ['heard 2'] });
  assert.deepEqual(await made.speech.request({ op: 'audio', stream, pcm: pcm(3) }), { phrases: ['heard 3'] });
  assert.deepEqual(await made.speech.request({ op: 'stop', stream }), { phrases: ['the end.'] });
  const [worker] = made.workers;
  assert.deepEqual(worker.posted.map((message) => message.op), ['open', 'push', 'push', 'finish']);
  assert.deepEqual([...worker.posted[1].pcm], [-1, 0.5]);
  await assert.rejects(made.speech.request({ op: 'audio', stream, pcm: pcm(1) }), refused(400, /Unknown dictation stream/));
});

test('cancel returns no text, and a new start ends the stream before it', async () => {
  const made = setup();
  const first = await start(made.speech);
  const second = await made.speech.request({ op: 'start' });
  assert.notEqual(second.stream, first.stream);
  await assert.rejects(made.speech.request({ op: 'audio', stream: first.stream, pcm: pcm(1) }), refused(400, /Unknown dictation stream/));
  assert.deepEqual(await made.speech.request({ op: 'cancel', stream: second.stream }), { phrases: [] });
  assert.deepEqual(made.workers[0].posted.map((message) => message.op), ['open', 'drop', 'open', 'drop']);
});

test('bad input is refused with a message', async () => {
  const made = setup();
  const { stream } = await start(made.speech);
  await assert.rejects(made.speech.request({ op: 'sing' }), refused(400, /Unknown speech op: sing/));
  await assert.rejects(made.speech.request({ op: 'audio', pcm: pcm(1) }), refused(400, /Unknown dictation stream/));
  await assert.rejects(made.speech.request({ op: 'stop', stream: 'nope' }), refused(400, /Unknown dictation stream/));
  await assert.rejects(made.speech.request({ op: 'audio', stream, pcm: 'not base64!' }), refused(400, /pcm must be base64/));
  await assert.rejects(made.speech.request({ op: 'audio', stream }), refused(400, /pcm must be base64/));
  await assert.rejects(made.speech.request({ op: 'audio', stream, pcm: pcm(30 * 16000 + 1) }), refused(400, /at most 30 seconds/));
  assert.deepEqual(await made.speech.request({ op: 'audio', stream, pcm: pcm(30 * 16000) }), { phrases: ['heard 480000'] });
});

test('switched off: everything but status is refused', async () => {
  let on = false;
  const made = setup({ enabled: () => on });
  assert.deepEqual(await made.speech.request({ op: 'status' }), { enabled: false, state: 'missing', received: 0, total: 26, error: null });
  for (const op of ['start', 'audio', 'stop', 'cancel', 'sing']) await assert.rejects(made.speech.request({ op, stream: 'x' }), (error) => error.status === 403 && error.message === OFF);
  assert.equal(made.fetched.length, 0);
  on = true;
  assert.equal((await start(made.speech)).state, 'ready');
});

test('a worker crash is an error reply, and the next start begins a fresh worker', async () => {
  const made = setup();
  const { stream } = await start(made.speech);
  made.workers[0].silent = true;
  const asked = made.speech.request({ op: 'audio', stream, pcm: pcm(1) });
  made.workers[0].emit('error', new Error('out of memory'));
  made.workers[0].emit('exit', 1);
  await assert.rejects(asked, /The speech recogniser stopped: out of memory\. Press the microphone again\./);
  assert.equal(made.speech.status().state, 'error');
  await assert.rejects(made.speech.request({ op: 'audio', stream, pcm: pcm(1) }), refused(400, /Unknown dictation stream/));
  assert.equal((await start(made.speech)).state, 'ready');
  assert.equal(made.workers.length, 2);
  assert.equal(made.fetched.length, 3);
});

test('the worker is stopped after the idle time and started again when needed', async () => {
  const made = setup();
  const { stream } = await start(made.speech);
  await made.speech.request({ op: 'stop', stream });
  made.timers.at(-1)();
  assert.equal(made.workers[0].terminated, true);
  made.workers[0].emit('exit', 1);
  assert.deepEqual([made.speech.status().state, made.speech.status().error], ['missing', null]);
  assert.equal((await start(made.speech)).state, 'ready');
  assert.equal(made.workers.length, 2);
});

test('a worker that cannot be started is an error with a plain message, and the next start tries again', async () => {
  let broken = true;
  const made = setup();
  const speech = createSpeech({ home: made.home, fetch: async (url) => new Response(CONTENT[url.split('/').pop()]), files, startWorker: () => {
    if (broken) throw new Error('boom');
    const worker = new EventEmitter();
    worker.postMessage = (message) => queueMicrotask(() => worker.emit('message', { id: message.id, phrases: [] }));
    queueMicrotask(() => worker.emit('message', { ready: true }));
    return worker;
  }, timers: { set: () => {}, clear: () => {} } });
  assert.equal((await start(speech)).error, 'The speech recogniser could not be started: boom. Press the microphone again.');
  broken = false;
  assert.equal((await start(speech)).state, 'ready');
});

test('two starts at the same moment get their own streams; the first one is ended', async () => {
  const made = setup();
  await start(made.speech);
  const [first, second] = await Promise.all([made.speech.request({ op: 'start' }), made.speech.request({ op: 'start' })]);
  assert.notEqual(first.stream, second.stream);
  await assert.rejects(made.speech.request({ op: 'audio', stream: first.stream, pcm: pcm(1) }), refused(400, /Unknown dictation stream/));
  assert.deepEqual(await made.speech.request({ op: 'audio', stream: second.stream, pcm: pcm(1) }), { phrases: ['heard 1'] });
});

test('the idle stop answers a call that was still waiting', async () => {
  const made = setup();
  const { stream } = await start(made.speech);
  made.workers[0].silent = true;
  const asked = made.speech.request({ op: 'audio', stream, pcm: pcm(1) });
  made.timers.at(-1)();
  await assert.rejects(asked, /The speech recogniser did not answer\. Press the microphone again\./);
  assert.equal(made.speech.status().state, 'missing');
});

test('a file that cannot be saved leaves no .part file behind', async () => {
  const made = setup();
  // The final name is taken by a folder while the file is on its way, so the rename fails.
  made.served['a.wasm'] = () => (mkdirSync(join(made.home, 'speech', 'a.wasm')), 'runtime');
  assert.match((await start(made.speech)).error, /^Could not save the speech model in /);
  assert.deepEqual(readdirSync(join(made.home, 'speech')), ['a.wasm']);
});

test('a .part file that cannot be removed does not hide the plain save error', async () => {
  const made = setup();
  const dir = join(made.home, 'speech');
  mkdirSync(dir);
  writeFileSync(join(dir, 'a.wasm.part'), 'left over');
  chmodSync(dir, 0o555); // the file can be written, but not renamed or removed
  const failed = await start(made.speech);
  chmodSync(dir, 0o755);
  assert.match(failed.error, /^Could not save the speech model in /);
});

test('switched off during a recording: its stream is ended at once', async () => {
  let on = true;
  const made = setup({ enabled: () => on });
  const { stream } = await start(made.speech);
  on = false;
  await assert.rejects(made.speech.request({ op: 'cancel', stream }), (error) => error.status === 403 && error.message === OFF);
  assert.deepEqual(made.workers[0].posted.map((message) => message.op), ['open', 'drop']);
  on = true;
  await assert.rejects(made.speech.request({ op: 'audio', stream, pcm: pcm(1) }), refused(400, /Unknown dictation stream/));
});

test('the page helpers: resampling, PCM encoding and inserting at the cursor', async () => {
  const { encodePcm, insertText, resample } = await import('../public/speech.js');
  assert.deepEqual([...resample(Float32Array.from([0, 1, 0, 1, 0, 1]), 48000)], [0, 1]);
  assert.deepEqual([...resample(Float32Array.from([0, 0.5]), 8000)], [0, 0.25, 0.5, 0.5]);
  assert.deepEqual([...Buffer.from(encodePcm(Float32Array.from([0, 1, -1, 2])), 'base64')], [0, 0, 0xff, 0x7f, 0x01, 0x80, 0xff, 0x7f]);
  assert.deepEqual(insertText('', 0, 0, 'Hello there.'), { value: 'Hello there.', cursor: 12 });
  assert.deepEqual(insertText('Fix the bug', 3, 3, 'login'), { value: 'Fix login the bug', cursor: 9 });
  assert.deepEqual(insertText('Fix the bug.', 4, 7, 'that'), { value: 'Fix that bug.', cursor: 8 });
  assert.deepEqual(insertText('One.', 4, 4, 'Two.'), { value: 'One. Two.', cursor: 9 });
  assert.deepEqual(insertText('a', 1, 1, 'one\ntwo', true), { value: 'a one two', cursor: 9 });
});

test('a refused microphone names System Settings in the Mac app and the browser settings elsewhere', async () => {
  const { deniedMessage } = await import('../public/speech.js');
  const safari = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)';
  const browser = "Microphone access was denied. Allow it for this page in the browser's settings, then press the microphone again.";
  assert.equal(deniedMessage(`${safari} Quarterdeck`), 'Microphone access was denied. Allow Quarterdeck under System Settings > Privacy & Security > Microphone, then press the microphone again.');
  assert.equal(deniedMessage(`${safari} Version/18.0 Safari/605.1.15`), browser);
  assert.equal(deniedMessage(undefined), browser);
});

test('Control+M, and only that, is the dictation shortcut', async () => {
  const { isShortcut } = await import('../public/speech.js');
  const press = (extra) => isShortcut({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: 'm', code: 'KeyM', ...extra });
  assert.equal(press(), true);
  assert.equal(press({ key: 'M' }), true, 'caps lock');
  assert.equal(press({ key: 'Enter' }), true, 'reported as Return');
  assert.equal(press({ key: 'Enter', code: 'Enter' }), false, 'Control+Return');
  assert.equal(press({ key: 'x' }), false, 'another letter on that key');
  for (const other of ['metaKey', 'altKey', 'shiftKey']) assert.equal(press({ [other]: true }), false, other);
  assert.equal(press({ ctrlKey: false }), false);
});
