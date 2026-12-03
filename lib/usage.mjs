// Token use per day, from every Claude Code session file on this machine:
// today, the last seven days, and the daily average. Session files are large
// (a gigabyte a week here), so each is read once and then only where it grew,
// a piece at a time, and the per-day totals are kept on disk between starts.
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HOME } from './home.mjs';

const PROJECTS = join(homedir(), '.claude', 'projects');
const STORE = join(HOME, 'usage.json');
const DAYS = 7;
const KEEP_DAYS = 35; // days of totals kept per file
const PIECE = 8 * 1024 * 1024; // read at most this much before letting the server answer requests
const EVERY_MS = 60_000;

/** "2026-12-03" for a time, in this machine's own time zone: a day is the user's day. */
export const dayOf = (time) => {
  const date = new Date(time);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};

// path -> { offset, days: { day: [sentAndWritten, written, cacheRead] } }; `rest` and `seen` live only in memory.
let files = {};
try {
  if (existsSync(STORE)) files = JSON.parse(readFileSync(STORE, 'utf8')).files || {};
} catch {
  /* a damaged store is rebuilt from the session files */
}
let scannedAt = 0;
let scanning = false;
let complete = false; // false until every recent file has been read once

/** Adds the usage in complete lines of `text` to a file's day totals. Exported for the test. */
export function addLines(entry, text) {
  const lines = ((entry.rest || '') + text).split('\n');
  entry.rest = lines.pop(); // a line still being written
  entry.seen ??= new Set();
  for (const line of lines) {
    if (!line.includes('"usage"')) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const usage = record.message?.usage;
    const id = record.message?.id;
    // One reply is written as several lines that repeat the same usage.
    if (!usage || !id || entry.seen.has(id) || !record.timestamp) continue;
    entry.seen.add(id);
    const day = (entry.days[dayOf(record.timestamp)] ??= [0, 0, 0]);
    day[0] += (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.output_tokens || 0);
    day[1] += usage.output_tokens || 0;
    day[2] += usage.cache_read_input_tokens || 0;
  }
}

const sessionFiles = (folder) =>
  readdirSync(folder, { withFileTypes: true }).flatMap((item) => (item.isDirectory() ? sessionFiles(join(folder, item.name)) : item.name.endsWith('.jsonl') ? [join(folder, item.name)] : []));

const pause = () => new Promise((resolve) => setImmediate(resolve));

async function scan() {
  if (!existsSync(PROJECTS)) return;
  const oldest = Date.now() - (DAYS + 1) * 86_400_000;
  const keepFrom = dayOf(Date.now() - KEEP_DAYS * 86_400_000);
  for (const file of sessionFiles(PROJECTS)) {
    let info;
    try {
      info = statSync(file);
    } catch {
      continue; // removed while listing
    }
    if (info.mtimeMs < oldest) continue; // nothing in it from the days shown
    let entry = files[file];
    if (!entry || info.size < entry.offset) entry = files[file] = { offset: 0, days: {} };
    while (entry.offset < info.size) {
      const buffer = Buffer.alloc(Math.min(PIECE, info.size - entry.offset));
      const handle = openSync(file, 'r');
      try {
        readSync(handle, buffer, 0, buffer.length, entry.offset);
      } finally {
        closeSync(handle);
      }
      entry.offset += buffer.length;
      addLines(entry, buffer.toString('utf8'));
      await pause();
    }
    for (const day of Object.keys(entry.days)) if (day < keepFrom) delete entry.days[day];
  }
  // Files that are gone or have nothing recent left are dropped from the store.
  for (const [file, entry] of Object.entries(files)) if (!Object.keys(entry.days).length && !existsSync(file)) delete files[file];
  complete = true;
  writeFileSync(STORE, JSON.stringify({ files: Object.fromEntries(Object.entries(files).map(([file, entry]) => [file, { offset: entry.offset, days: entry.days }])) }));
}

/** Totals per day from the files' day totals. Exported for the test. */
export function summarize(entries, now = Date.now()) {
  const days = [];
  for (let back = DAYS - 1; back >= 0; back--) {
    const date = new Date(now);
    date.setDate(date.getDate() - back);
    days.push({ day: dayOf(date), tokens: 0, output: 0, cacheRead: 0 });
  }
  const byDay = new Map(days.map((day) => [day.day, day]));
  let first = null; // the earliest day with any use, to average over the days there was something to count
  for (const entry of entries) {
    for (const [day, [tokens, output, cacheRead]] of Object.entries(entry.days)) {
      const slot = byDay.get(day);
      if (!slot) continue;
      slot.tokens += tokens;
      slot.output += output;
      slot.cacheRead += cacheRead;
      if (tokens && (!first || day < first)) first = day;
    }
  }
  const week = days.reduce((sum, day) => sum + day.tokens, 0);
  const counted = first ? days.filter((day) => day.day >= first).length : 0;
  return { days, today: days.at(-1).tokens, week, average: counted ? Math.round(week / counted) : 0, averagedOver: counted };
}

/**
 * Today's, the week's and the average daily token use. Answers from what has
 * been read so far and reads on in the background.
 */
export function usage() {
  if (!scanning && Date.now() - scannedAt > EVERY_MS) {
    scanning = true;
    scan()
      .catch((error) => console.error(`usage: ${error.message}`))
      .finally(() => {
        scanning = false;
        scannedAt = Date.now();
      });
  }
  return { ...summarize(Object.values(files)), complete };
}
