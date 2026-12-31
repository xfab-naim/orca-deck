// The recognition thread of dictation: TinyASR's WebAssembly build, one session per stream.
// lib/speech.mjs starts it from its source text (new Worker(source, { eval: true })), so that it also starts inside
// the single-file executable. That runs it as a plain script: only require() of Node built-ins, no import.
// In: { id, op: 'open' | 'push' | 'finish' | 'drop', stream, pcm }. Out: { ready } once, then { id, phrases } or { id, error }.
const { parentPort, workerData } = require('node:worker_threads');
const { readFileSync } = require('node:fs');
const { gunzipSync } = require('node:zlib');

const x = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(workerData.wasm)), { env: { now: () => performance.now() / 1000 } }).exports;
const bytes = () => new Uint8Array(x.memory.buffer);
function text(pointer) {
  const all = bytes();
  let end = pointer;
  while (pointer && all[end]) end++;
  return Buffer.from(all.subarray(pointer, end)).toString('utf8');
}
/** Runs `call` with `data` copied into the library's memory, and frees it after. */
function lend(data, call) {
  const pointer = x.tinyasr_alloc(data.byteLength);
  bytes().set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), pointer);
  try {
    return call(pointer, data.byteLength);
  } finally {
    x.tinyasr_dealloc(pointer, data.byteLength);
  }
}
/** A call that returns a pointer, or 0 with the reason written to an error buffer. */
function made(call) {
  return lend(new Uint8Array(512), (error, size) => {
    const pointer = call(error, size);
    if (!pointer) throw new Error(text(error) || 'TinyASR gave no reason');
    return pointer;
  });
}

const models = lend(gunzipSync(readFileSync(workerData.pack)), (pack, packSize) =>
  lend(gunzipSync(readFileSync(workerData.vad)), (vad, vadSize) => made((error, size) => x.tinyasr_load(pack, packSize, vad, vadSize, error, size))),
);

// Only "commit" events are passed on: the library never changes those words again. "replace" comes only with the
// paragraph model, which is not loaded, and "partial" words can still change.
const phrases = (events) =>
  JSON.parse(text(events) || '[]')
    .filter((event) => event.type === 'commit')
    .map((event) => event.words.map((word) => word.text).join(' ').trim())
    .filter(Boolean);

const sessions = new Map();
const close = (stream) => {
  if (sessions.has(stream)) x.tinyasr_session_free(sessions.get(stream));
  sessions.delete(stream);
};
const ops = {
  open(stream) {
    // Language "en", the library's own clock, a greedy full-context pass (as Telegram's demo page runs it).
    sessions.set(stream, lend(Buffer.from('en\0'), (lang) => made((error, size) => x.tinyasr_session_new(models, lang, x.tinyasr_clock(), 1, 0, error, size))));
    return [];
  },
  push(stream, pcm) {
    const session = sessions.get(stream);
    return session ? lend(pcm, (pointer) => phrases(x.tinyasr_session_push(session, pointer, pcm.length))) : [];
  },
  finish(stream) {
    const session = sessions.get(stream);
    const last = session ? phrases(x.tinyasr_session_finish(session)) : [];
    close(stream);
    return last;
  },
  drop(stream) {
    close(stream);
    return [];
  },
};

parentPort.on('message', ({ id, op, stream, pcm }) => {
  try {
    parentPort.postMessage({ id, phrases: ops[op](stream, pcm) });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message });
  }
});
parentPort.postMessage({ ready: true });
