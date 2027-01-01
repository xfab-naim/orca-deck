// Dictation: a microphone button next to a text box. The page records, brings the sound to 16 kHz and sends it
// about a second at a time to /api/speech; the server answers with finished phrases, which go in at the cursor.
// The three helpers at the top are pure (no DOM), so test/speech.test.mjs tests them.

const RATE = 16000;

/** Linear resampling of mono samples to 16 kHz, as Orca's own speech worker does it. */
export function resample(input, inRate) {
  const out = new Float32Array(Math.floor((input.length * RATE) / inRate));
  for (let i = 0; i < out.length; i++) {
    const p = (i * inRate) / RATE;
    const at = Math.floor(p);
    const f = p - at;
    out[i] = input[at] * (1 - f) + (input[at + 1] ?? input[at]) * f;
  }
  return out;
}

/** Samples in [-1, 1] as base64 of 16-bit little-endian numbers. */
export function encodePcm(samples) {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  samples.forEach((sample, i) => view.setInt16(i * 2, Math.round(Math.max(-1, Math.min(1, sample)) * 32767), true));
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** `phrase` put in place of value[start, end), with a space only where a word would touch another word. */
export function insertText(value, start, end, phrase, oneLine = false) {
  const before = value.slice(0, start);
  const after = value.slice(end);
  let text = (oneLine ? phrase.replace(/\s+/g, ' ') : phrase).trim();
  if (before && !/[\s(]$/.test(before)) text = ` ${text}`;
  if (after && !/^[\s.,;:!?)]/.test(after)) text += ' ';
  return { value: before + text + after, cursor: before.length + text.length };
}

/** The button and its note, to put after a text box. `key` names the box across redraws of the page. */
export const micHtml = (key) =>
  `<span class="mic-box" data-mic="${String(key).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)}"><button type="button" class="mic" aria-label="Dictate" aria-pressed="false" title="Dictate: speak instead of typing (Control+M)"><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M8 10.5A2.5 2.5 0 0 0 10.5 8V3.5a2.5 2.5 0 0 0-5 0V8A2.5 2.5 0 0 0 8 10.5Zm4-2.5a4 4 0 0 1-8 0H2.8a5.2 5.2 0 0 0 4.6 5.16V15h1.2v-1.84A5.2 5.2 0 0 0 13.2 8H12Z"/></svg></button><span class="mic-note" role="status"></span></span>`;

/** Whether a key press is Control+M with nothing else held. `code` covers a browser that reports it as Return. */
export const isShortcut = (event) =>
  event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && (event.key?.toLowerCase() === 'm' || (event.code === 'KeyM' && !/^[a-z]$/i.test(event.key || '')));

/** What to say when the microphone is refused. The Quarterdeck Mac app ends its user agent in "Quarterdeck"; there the permission is the app's, in System Settings. */
export const deniedMessage = (userAgent) =>
  / Quarterdeck$/.test(userAgent || '')
    ? 'Microphone access was denied. Allow Quarterdeck under System Settings > Privacy & Security > Microphone, then press the microphone again.'
    : "Microphone access was denied. Allow it for this page in the browser's settings, then press the microphone again.";
const DENIED = deniedMessage(globalThis.navigator?.userAgent);
const MIC_ERRORS = { NotAllowedError: DENIED, SecurityError: deniedMessage(), NotFoundError: 'No microphone was found.', OverconstrainedError: 'No microphone was found.' };
const WORKLET = `registerProcessor('deck-mic', class extends AudioWorkletProcessor {
  process(inputs) { if (inputs[0][0]) this.port.postMessage(inputs[0][0].slice()); return true; }
});`;

let api = null;
let active = null; // the one recording: { key, media, context, stream, queue, queued, chain, stopping }
let shown = { key: null, text: '', pressed: false }; // what the button and note of one box say, kept across redraws
let escapeAt = 0;
let waiting = false; // a press of a button is waiting for the recording before it to finish
let next = null; // the box to record in after that, if any
const kept = new WeakSet(); // boxes with dictated text in them

/** True for a box whose text a redraw of the page must leave alone: dictation wrote into it. */
export const dictated = (field) => kept.has(field);
/** Called when a form was sent: the page may empty its boxes again. */
export const forget = (form) => form.querySelectorAll('textarea').forEach((field) => kept.delete(field));

const boxOf = (key) => [...document.querySelectorAll('.mic-box')].find((box) => box.dataset.mic === key);
const fieldOf = (key) => boxOf(key)?.parentElement.querySelector('textarea, input[name=message]');
// A box in a folded <details> still has a rectangle in Chrome; checkVisibility sees that it is hidden.
const visible = (field) => !!field?.getClientRects().length && field.checkVisibility?.() !== false;

function show(key, text, pressed = false) {
  shown = { key, text, pressed };
  sync();
}
/** Draws the state again (the page redraws its cards) and ends a recording whose box has left the page. */
function sync() {
  if (active && !visible(fieldOf(active.key))) cancel();
  for (const box of document.querySelectorAll('.mic-box')) {
    const mine = box.dataset.mic === shown.key;
    const pressed = String(mine && shown.pressed);
    const note = box.querySelector('.mic-note');
    if (box.firstElementChild.getAttribute('aria-pressed') !== pressed) box.firstElementChild.setAttribute('aria-pressed', pressed);
    if (note.textContent !== (mine ? shown.text : '')) note.textContent = mine ? shown.text : '';
  }
}

/**
 * The box Control+M is for: the one being typed in, else the one that is recording (to stop it), else the
 * first one in an open dialog, else the assistant's. Null when that one cannot be seen.
 */
function shortcutBox() {
  const keys = [...document.querySelectorAll('.mic-box')].map((box) => box.dataset.mic).filter((key) => visible(fieldOf(key)));
  const dialog = document.querySelector('dialog[open]');
  return (
    keys.find((key) => fieldOf(key) === document.activeElement)
    ?? active?.key
    ?? keys.find((key) => (dialog ? dialog.contains(fieldOf(key)) : key === 'ask'))
    ?? null
  );
}

/** Lets the microphone go, so the browser's recording sign goes away. */
function release(recording) {
  recording.media?.getTracks().forEach((track) => track.stop());
  if (recording.context?.state !== 'closed') recording.context?.close().catch(() => {});
}
function fail(recording, message) {
  if (active !== recording) return;
  active = null;
  release(recording);
  if (recording.stream) api('/api/speech', { op: 'cancel', stream: recording.stream }).catch(() => {});
  show(recording.key, message);
}
function cancel() {
  if (active) fail(active, '');
}

function insert(recording, phrases) {
  const field = fieldOf(recording.key);
  if (!field) return;
  if (phrases.length) kept.add(field);
  for (const phrase of phrases) {
    const next = insertText(field.value, field.selectionStart, field.selectionEnd, phrase, field.tagName === 'INPUT');
    field.value = next.value;
    field.setSelectionRange(next.cursor, next.cursor);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

/** Sends what was recorded since the last time. Requests go one at a time, in order. */
function flush(recording) {
  if (!recording.queued) return;
  const all = new Float32Array(recording.queued);
  let at = 0;
  for (const chunk of recording.queue) {
    all.set(chunk, at);
    at += chunk.length;
  }
  recording.queue = [];
  recording.queued = 0;
  const pcm = encodePcm(resample(all, recording.context.sampleRate));
  recording.chain = recording.chain.then(async () => {
    if (active !== recording) return;
    const { phrases } = await api('/api/speech', { op: 'audio', stream: recording.stream, pcm });
    if (active === recording) insert(recording, phrases); // nothing goes in after a cancel
  });
  recording.chain.catch((error) => fail(recording, error.message));
}

async function start(key) {
  const recording = { key, queue: [], queued: 0, chain: Promise.resolve() };
  active = recording;
  try {
    recording.media = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (error) {
    return fail(recording, MIC_ERRORS[error.name] || 'The microphone is in use by another app or could not be started.');
  }
  if (active !== recording) return release(recording);
  try {
    // The model is downloaded and loaded on first use; the status is read again every second until it is ready.
    for (let op = 'start'; !recording.stream; op = 'status') {
      let reply = await api('/api/speech', { op });
      if (op === 'status' && reply.state === 'ready') reply = await api('/api/speech', { op: 'start' });
      if (active !== recording) {
        if (reply.stream) api('/api/speech', { op: 'cancel', stream: reply.stream }).catch(() => {});
        return release(recording);
      }
      if (reply.state === 'error') return fail(recording, reply.error);
      recording.stream = reply.stream;
      if (reply.stream) break;
      show(key, reply.state === 'downloading' ? `Downloading the speech model, ${Math.round(reply.received / 1e6)} of ${Math.round(reply.total / 1e6)} MB…` : 'Loading the speech model…', true);
      await new Promise((done) => setTimeout(done, 1000));
      if (active !== recording) return release(recording);
    }
    const context = (recording.context = new AudioContext());
    const module = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
    await context.audioWorklet.addModule(module).finally(() => URL.revokeObjectURL(module));
    if (active !== recording) return release(recording);
    const node = new AudioWorkletNode(context, 'deck-mic');
    node.port.onmessage = ({ data }) => {
      if (active !== recording || recording.stopping) return;
      recording.queue.push(data);
      recording.queued += data.length;
      if (recording.queued >= context.sampleRate) flush(recording);
    };
    context.createMediaStreamSource(recording.media).connect(node).connect(context.destination);
    // A phone puts the page's sound to sleep in the background: stop then, instead of sending nothing.
    context.onstatechange = () => context.state !== 'running' && active === recording && stop();
    show(key, 'Listening…', true);
  } catch (error) {
    fail(recording, error.message);
  }
}

/** Ends the recording and waits for its last phrases. A second call while it is finishing waits for the same end. */
function stop() {
  const recording = active;
  if (!recording) return;
  if (!recording.stream) return cancel();
  return (recording.ending ??= finish(recording));
}
async function finish(recording) {
  recording.stopping = true;
  release(recording);
  flush(recording);
  show(recording.key, 'Finishing…');
  try {
    await recording.chain;
    if (active !== recording) return;
    const { phrases } = await api('/api/speech', { op: 'stop', stream: recording.stream });
    if (active !== recording) return;
    insert(recording, phrases);
    active = null;
    show(recording.key, '');
  } catch (error) {
    fail(recording, error.message);
  }
}

/** Shows or hides every microphone button: hidden when dictation is off or the browser has no microphone API. */
export function setDictation(enabled) {
  const on = !!enabled && !!navigator.mediaDevices?.getUserMedia;
  if (on && document.body.classList.contains('no-mic')) show(null, ''); // back on: the note that said it was off goes
  document.body.classList.toggle('no-mic', !on);
  if (!on) cancel();
}

/** Called once by app.js with its function for calling the server. */
export function initDictation(call) {
  api = call;
  document.querySelector('#askInput').insertAdjacentHTML('afterend', micHtml('ask'));
  document.querySelector('#wfTask').insertAdjacentHTML('afterend', micHtml('task'));
  setDictation(true);
  const press = async (key) => {
    // The box that is recording, or the one waiting to: pressed again, nothing starts. Escape takes the wait back too.
    next = active?.key === key || (waiting && next === key) ? null : key;
    if (waiting) return;
    waiting = true;
    await stop();
    waiting = false;
    if (next && !active && !document.body.classList.contains('no-mic')) start(next);
    next = null;
  };
  document.addEventListener('click', (event) => {
    const box = event.target.closest?.('.mic')?.parentElement;
    if (box) press(box.dataset.mic);
  });
  // Control+M, the same as the button of the box being typed in. It is taken before anything else sees it,
  // since macOS also reads Control+M as Return.
  document.addEventListener('keydown', (event) => {
    if (!isShortcut(event) || document.body.classList.contains('no-mic')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.repeat) return;
    const key = shortcutBox();
    if (!key) return;
    if (active?.key !== key) fieldOf(key).focus(); // the words go in at its cursor
    press(key);
  }, true);
  // The button never takes the focus: the box keeps its cursor, and the assistant bar does not shift under the pointer.
  document.addEventListener('mousedown', (event) => event.target.closest?.('.mic') && event.preventDefault());
  // Escape stops the recording and nothing else: it must not close the questions dialog.
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !active) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    escapeAt = Date.now();
    next = null;
    stop();
  }, true);
  document.addEventListener('cancel', (event) => (active || Date.now() - escapeAt < 500) && event.preventDefault(), true);
  document.addEventListener('submit', (event) => {
    if (active && event.target.contains(fieldOf(active.key))) cancel();
  }, true);
  addEventListener('pagehide', cancel);
  // Also when a box is hidden without leaving the page: a closed dialog, a folded section, a hidden form.
  new MutationObserver(sync).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'hidden', 'class', 'style'] });
}
