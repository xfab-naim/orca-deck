// Dictation: speech from the page turned into text on this machine by Telegram's TinyASR.
// The runtime and the models are downloaded once into <home>/speech and checked against the hashes below;
// recognition runs in one worker thread (lib/speech-worker.mjs), so the server keeps answering meanwhile.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { HOME, shipped } from './home.mjs';

const WASM = 'https://raw.githubusercontent.com/dkaraush/tinyasr/39021c5372df3d311c9968583c60331e03ab097b/web';
const MODELS = 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models';
/** Everything dictation downloads, pinned by commit and SHA-256. This wasm was checked to load this pack. */
export const FILES = [
  { key: 'wasm', name: 'tinyasr.wasm', url: `${WASM}/tinyasr.wasm`, size: 885977, sha256: 'feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7' },
  { key: 'pack', name: 'en-ru-uk.tzf.gz', url: `${MODELS}/en-ru-uk.tzf.gz`, size: 33400935, sha256: '5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53' },
  { key: 'vad', name: 'silero_vad.onnx.gz', url: `${MODELS}/silero_vad.onnx.gz`, size: 1936861, sha256: '4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13' },
];
export const OFF = 'Dictation is switched off. Turn it on with: quarterdeck config speech on';
const IDLE = 5 * 60_000; // the model holds about 100 MB, so the worker goes when nobody dictates
const MAX_PCM = 30 * 16000 * 2; // 30 seconds of 16-bit samples at 16 kHz
const OPS = ['start', 'audio', 'stop', 'cancel'];

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const realWorker = (files) => new Worker(shipped('lib/speech-worker.mjs').toString(), { eval: true, workerData: files });

export function createSpeech({ home = HOME, fetch = globalThis.fetch, startWorker = realWorker, enabled = () => true, files = FILES, idle = IDLE, timers = { set: setTimeout, clear: clearTimeout } } = {}) {
  const dir = join(home, 'speech');
  const total = files.reduce((sum, file) => sum + file.size, 0);
  let state = 'missing';
  let received = 0;
  let error = null;
  let checked = false; // the files on disk have the pinned hashes
  let worker = null;
  let stream = null;
  let timer = null;
  let calls = 0;
  const waiting = new Map();

  const status = () => ({ enabled: !!enabled(), state, received, total, error });

  async function download(file) {
    const path = join(dir, file.name);
    let data;
    try {
      const response = await fetch(file.url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const chunks = [];
      for await (const chunk of response.body) {
        chunks.push(chunk);
        received += chunk.length;
      }
      data = Buffer.concat(chunks);
    } catch (failure) {
      throw new Error(`Could not download the speech model: ${failure.cause?.message || failure.message}. Check the connection and press the microphone again.`);
    }
    try {
      writeFileSync(`${path}.part`, data);
      if (data.length !== file.size || sha256(data) !== file.sha256) {
        throw bad(`Could not download the speech model: ${file.name} is not the file that was expected (wrong size or SHA-256). Press the microphone again to retry.`);
      }
      renameSync(`${path}.part`, path);
    } catch (failure) {
      try {
        rmSync(`${path}.part`, { force: true, recursive: true });
      } catch {
        // the error below says what went wrong
      }
      throw failure.status ? failure : new Error(`Could not save the speech model in ${dir}: ${failure.message}`);
    }
  }

  /** Makes sure the three files are in place with the right hashes, downloading the ones that are not. */
  async function fetchFiles() {
    try {
      mkdirSync(dir, { recursive: true });
    } catch (failure) {
      throw new Error(`Could not save the speech model in ${dir}: ${failure.message}`);
    }
    const absent = files.filter((file) => !existsSync(join(dir, file.name)) || sha256(readFileSync(join(dir, file.name))) !== file.sha256);
    received = total - absent.reduce((sum, file) => sum + file.size, 0);
    if (absent.length) state = 'downloading';
    for (const file of absent) await download(file);
    checked = true;
  }

  function lost(message) {
    worker = null;
    stream = null;
    checked = false;
    timers.clear(timer);
    state = 'error';
    error = message;
    unanswered(message);
  }
  function unanswered(message) {
    for (const call of waiting.values()) call.fail(new Error(message));
    waiting.clear();
  }

  function load() {
    const mine = startWorker(Object.fromEntries(files.map((file) => [file.key, join(dir, file.name)])));
    const gone = (why) => mine === worker && lost(`The speech recogniser stopped: ${why}. Press the microphone again.`);
    worker = mine;
    mine.on('error', (failure) => gone(failure.message));
    mine.on('exit', (code) => gone(`exit code ${code}`));
    mine.on('message', (message) => {
      if (mine !== worker) return;
      if (message.ready) state = 'ready';
      const call = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) call?.fail(new Error(message.error));
      else call?.done(message.phrases);
    });
    rest();
  }

  /** Starts the countdown again; when it runs out with nothing happening, the worker and its memory go. */
  function rest() {
    timers.clear(timer);
    timer = timers.set(() => {
      const old = worker;
      worker = null;
      stream = null;
      state = 'missing';
      unanswered('The speech recogniser did not answer. Press the microphone again.');
      old?.terminate();
    }, idle);
    timer?.unref?.();
  }

  function begin() {
    error = null;
    state = 'loading';
    (checked ? Promise.resolve() : fetchFiles())
      .then(() => {
        state = 'loading';
        try {
          load();
        } catch (failure) {
          throw new Error(`The speech recogniser could not be started: ${failure.message}. Press the microphone again.`);
        }
      })
      .catch((failure) => {
        state = 'error';
        error = failure.message;
      });
  }

  function call(op, pcm) {
    rest();
    return new Promise((done, fail) => {
      const id = ++calls;
      waiting.set(id, { done, fail });
      worker.postMessage({ id, op, stream, pcm }, pcm ? [pcm.buffer] : []);
    });
  }

  function samples(pcm) {
    if (typeof pcm !== 'string' || !pcm || !/^[A-Za-z0-9+/]+={0,2}$/.test(pcm)) throw bad('pcm must be base64 of 16-bit samples.');
    const bytes = Buffer.from(pcm, 'base64');
    if (bytes.length % 2) throw bad('pcm must be base64 of 16-bit samples.');
    if (bytes.length > MAX_PCM) throw bad('pcm is too long: at most 30 seconds per request.');
    const out = new Float32Array(bytes.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = bytes.readInt16LE(i * 2) / 32768;
    return out;
  }

  /** One POST /api/speech. Returns the reply, or throws an error with `status` and a plain message. */
  async function request(body) {
    const op = body?.op;
    if (op === 'status') return status();
    if (!enabled()) {
      // Switched off in the middle of a recording: its stream goes at once.
      if (stream) call('drop').catch(() => {});
      stream = null;
      throw bad(OFF, 403);
    }
    if (!OPS.includes(op)) throw bad(`Unknown speech op: ${op}`);
    if (op === 'start') {
      if (state === 'missing' || state === 'error') begin();
      if (state !== 'ready') return status();
      if (stream) call('drop').catch(() => {});
      const mine = (stream = randomUUID());
      await call('open');
      return { state, stream: mine };
    }
    if (!stream || body.stream !== stream) throw bad('Unknown dictation stream. Press the microphone again.');
    if (op === 'audio') return { phrases: await call('push', samples(body.pcm)) };
    const ending = call(op === 'stop' ? 'finish' : 'drop');
    stream = null;
    return { phrases: op === 'stop' ? await ending : [] };
  }

  return { request, status };
}
