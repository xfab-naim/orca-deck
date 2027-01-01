// Quarterdeck was called Orca Deck. This carries an older installation over to the new name:
// its data folder, its launchd job and its Mac app. The command imports it before home.mjs,
// which decides where the data is.
import { cpSync, existsSync, lstatSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { run } from './exec.mjs';

/**
 * Moves ~/.orca-deck to ~/.quarterdeck and leaves a link in its place, so agents already at work
 * and a running Tailscale keep the paths they were given. Returns whether it moved anything.
 */
export function moveOldHome(home = homedir()) {
  const before = join(home, '.orca-deck');
  const named = join(home, '.quarterdeck');
  if (existsSync(named) || !existsSync(before) || lstatSync(before).isSymbolicLink()) return false;
  renameSync(before, named);
  symlinkSync(named, before);
  return true;
}

/** Removes the launchd job of the old name. Returns whether there was one, so the new one takes its place. */
export async function retireOldJob(home = homedir(), launchctl = (args) => run('launchctl', args, { timeout: 30_000 })) {
  const plist = join(home, 'Library', 'LaunchAgents', 'local.orca-deck.plist');
  if (process.platform !== 'darwin' || !existsSync(plist)) return false;
  await launchctl(['bootout', `gui/${process.getuid()}/local.orca-deck`]);
  rmSync(plist, { force: true });
  return true;
}

/** Once the new app is made: takes over what the old one remembered (theme, chosen project) and removes the old one. */
export function retireOldApp(home = homedir()) {
  const app = join(home, 'Applications', 'Orca Deck.app');
  if (!existsSync(app)) return false;
  const kept = (id) => join(home, 'Library', 'WebKit', id);
  if (existsSync(kept('local.orca-deck.app')) && !existsSync(kept('local.quarterdeck.app'))) cpSync(kept('local.orca-deck.app'), kept('local.quarterdeck.app'), { recursive: true });
  rmSync(app, { recursive: true, force: true });
  return true;
}

// Only the commands that run or set up the dashboard move the data; asking for help does not.
const moves = ['start', 'restart', 'serve', 'open', 'app', 'autostart', 'phone', 'update'];
if (moves.includes(process.argv[2]) && /quarterdeck(\.mjs|\.cjs|\.exe)?$/.test(process.argv[1] || process.execPath) && !process.env.QUARTERDECK_HOME && !process.env.ORCA_DECK_HOME) moveOldHome();
