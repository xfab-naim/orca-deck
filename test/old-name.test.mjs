import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { moveOldHome, retireOldApp, retireOldJob } from '../lib/old-name.mjs';

const home = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'old-name-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const put = (path, text) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
};

test('the data of the old name moves, and its old path still reaches it', (t) => {
  const dir = home(t);
  put(join(dir, '.orca-deck', 'config.json'), '{"port":1}');
  assert.equal(moveOldHome(dir), true);
  assert.equal(readFileSync(join(dir, '.quarterdeck', 'config.json'), 'utf8'), '{"port":1}');
  assert.equal(lstatSync(join(dir, '.orca-deck')).isSymbolicLink(), true);
  assert.equal(readFileSync(join(dir, '.orca-deck', 'config.json'), 'utf8'), '{"port":1}');
  assert.equal(moveOldHome(dir), false);
});

test('data already under the new name is never replaced', (t) => {
  const dir = home(t);
  put(join(dir, '.orca-deck', 'config.json'), 'old');
  put(join(dir, '.quarterdeck', 'config.json'), 'new');
  assert.equal(moveOldHome(dir), false);
  assert.equal(readFileSync(join(dir, '.quarterdeck', 'config.json'), 'utf8'), 'new');
  assert.equal(readFileSync(join(dir, '.orca-deck', 'config.json'), 'utf8'), 'old');
  assert.equal(moveOldHome(home(t)), false);
});

test('the old launchd job is unloaded and removed once', { skip: process.platform !== 'darwin' }, async (t) => {
  const dir = home(t);
  const plist = join(dir, 'Library', 'LaunchAgents', 'local.orca-deck.plist');
  put(plist, '');
  const calls = [];
  const launchctl = async (args) => calls.push(args.join(' '));
  assert.equal(await retireOldJob(dir, launchctl), true);
  assert.equal(existsSync(plist), false);
  assert.match(calls.join(), /^bootout gui\/\d+\/local\.orca-deck$/);
  assert.equal(await retireOldJob(dir, launchctl), false);
});

test('the old app goes, and what it remembered is kept for the new one', (t) => {
  const dir = home(t);
  put(join(dir, 'Applications', 'Orca Deck.app', 'x'), '');
  put(join(dir, 'Library', 'WebKit', 'local.orca-deck.app', 'theme'), 'dark');
  assert.equal(retireOldApp(dir), true);
  assert.equal(existsSync(join(dir, 'Applications', 'Orca Deck.app')), false);
  assert.equal(readFileSync(join(dir, 'Library', 'WebKit', 'local.quarterdeck.app', 'theme'), 'utf8'), 'dark');
  assert.equal(retireOldApp(dir), false);
});
