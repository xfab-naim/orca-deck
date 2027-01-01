// Where Quarterdeck keeps its files, and how it reads the files it ships with.
// A checkout keeps its data in ./.data; an installed copy uses ~/.quarterdeck. Data from before
// the rename (~/.orca-deck) is used where it is until the command moves it (old-name.mjs).
// Inside a single-file executable the shipped files are embedded assets.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

let sea = null;
try {
  const loaded = createRequire(import.meta.url ?? __filename)('node:sea');
  if (loaded.isSea()) sea = loaded;
} catch {
  /* this Node has no single-executable support, so this is a normal run */
}

export const IS_BINARY = !!sea;
/** The folder the code runs from; null inside the single-file executable. */
export const ROOT = sea ? null : dirname(dirname(fileURLToPath(import.meta.url)));
const local = ROOT && join(ROOT, '.data');
const named = join(homedir(), '.quarterdeck');
const before = join(homedir(), '.orca-deck');
export const HOME = process.env.QUARTERDECK_HOME || process.env.ORCA_DECK_HOME || (local && existsSync(local) ? local : !existsSync(named) && existsSync(before) ? before : named);
mkdirSync(HOME, { recursive: true });

/** A file shipped with Quarterdeck, by its path from the project root, e.g. "public/app.js". */
export function shipped(path) {
  if (sea) {
    try {
      return Buffer.from(sea.getAsset(path));
    } catch {
      throw Object.assign(new Error(`Not found: ${path}`), { code: 'ENOENT' });
    }
  }
  return readFileSync(join(ROOT, path));
}

/** The version of this copy, from package.json: major.minor.patch, raised by "npm run release". */
export const VERSION = (() => {
  try {
    return JSON.parse(shipped('package.json')).version;
  } catch {
    return 'unknown';
  }
})();

const CONFIG = join(HOME, 'config.json');
/** Settings the CLI writes and the server reads: { port, hosts }. */
export function config() {
  try {
    return JSON.parse(readFileSync(CONFIG, 'utf8'));
  } catch {
    return {};
  }
}
export function saveConfig(change) {
  const next = { ...config(), ...change };
  writeFileSync(CONFIG, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}
