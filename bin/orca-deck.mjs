#!/usr/bin/env node
// The orca-deck command: starts, stops and inspects the dashboard, and sets up
// private phone access through Tailscale. No dependencies.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { run } from '../lib/exec.mjs';
import { HOME, IS_BINARY, ROOT, VERSION, config, saveConfig, shipped } from '../lib/home.mjs';

const REPO = process.env.ORCA_DECK_REPO || 'xfab-naim/orca-deck';
const PID_FILE = join(HOME, 'server.pid');
const LOG_FILE = join(HOME, 'server.log');
const [command = 'help', ...rest] = process.argv.slice(2);
const flag = (name) => rest.includes(`--${name}`);
const option = (name) => (rest.includes(`--${name}`) ? rest[rest.indexOf(`--${name}`) + 1] : undefined);
const port = () => Number(option('port') || process.env.PORT || config().port || 4517);
const address = () => `http://127.0.0.1:${port()}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const HELP = `orca-deck  dashboard for Orca agents, pull requests and Jira

Usage: orca-deck <command>

  start [--port N] [--open]   Start the dashboard in the background
  stop                        Stop it
  restart                     Stop, then start
  status                      Say whether it runs, where, and the phone link
  open                        Open the dashboard in the browser
  logs [-f]                   Print the server log (-f keeps following)
  serve [--open]              Run in the foreground (Ctrl+C stops it)
  doctor                      Check the tools Orca Deck needs
  phone                       Set up private phone access through Tailscale
  phone status | off          Show or switch off phone access
  phone reset                 Sign out of Tailscale and start over with a new link
                              (use it after a failed sign-in, or to change account)
  phone --auth-key KEY        Sign in with a Tailscale auth key, without a browser
  phone --name NAME           The computer's name in the phone link
  config                      Show the settings
  app [--no-open]             Make Orca Deck a Mac app in ~/Applications and open it
                              (its own window and Dock icon; needs Xcode Command Line Tools)
  config max-agents N         How many agents may work at once (6 unless set)
  config max-memory PERCENT   Start no agent above this memory use (75 unless set)
  config speech on | off      Dictation with the microphone (on unless set)
  autostart on | off | status Let macOS start it at login and again whenever it stops
  update                      Install the latest main and restart
  check                       In a worktree: apply the delivery pipeline's rules to this branch's diff
                              (size, types of change, domains, tests, rules); exits 1 if it would go back
  version                     Show the installed version and the commit it was built from

Data lives in ${HOME}
Jira needs JIRA_API_TOKEN in the environment of the shell that runs "start".`;

// ---- the server process -------------------------------------------------------

function runningPid() {
  try {
    const pid = Number(readFileSync(PID_FILE, 'utf8'));
    process.kill(pid, 0); // throws when no such process
    return pid;
  } catch {
    return null;
  }
}

async function answers() {
  try {
    return (await fetch(address(), { signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
}

async function start() {
  if (autostartOn()) return (await answers()) ? console.log(`Already running: ${address()}  (kept running by launchd)`) : launchdStart();
  if (runningPid()) return console.log(`Already running: ${address()}`);
  if (await answers()) fail(`Something already answers on ${address()} that this command did not start. Stop it, or use --port.`);
  if (option('port')) saveConfig({ port: port() });
  const log = openSync(LOG_FILE, 'a');
  // The executable runs itself again; a checkout runs this file again.
  const args = IS_BINARY ? ['serve'] : [process.argv[1], 'serve'];
  const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', log, log], env: { ...process.env, PORT: String(port()) } });
  child.unref();
  closeSync(log);
  writeFileSync(PID_FILE, String(child.pid));
  for (let tries = 0; tries < 40; tries++) {
    if (await answers()) {
      console.log(`Orca Deck  ${address()}`);
      const phone = config().phone;
      if (phone) console.log(`Phone      ${phone}`);
      if (!process.env.JIRA_API_TOKEN) console.log('Note: JIRA_API_TOKEN is not set, so the Jira panel will be empty.');
      if (flag('open')) await run('open', [address()]);
      return;
    }
    if (!runningPid()) break;
    await sleep(250);
  }
  rmSync(PID_FILE, { force: true });
  fail(`It did not start. Last lines of ${LOG_FILE}:\n${tail(15)}`);
}

async function stop() {
  // Under launchd, stopping means unloading it; it comes back at the next login.
  if (autostartOn()) {
    await launchctl(['bootout', `${DOMAIN}/${LABEL}`]);
    rmSync(PID_FILE, { force: true });
    return console.log('Stopped. Autostart is on, so it starts again at the next login or with: orca-deck start');
  }
  return stopProcess();
}

async function stopProcess() {
  const pid = runningPid();
  if (!pid) return console.log('Not running.');
  process.kill(pid, 'SIGTERM');
  for (let tries = 0; tries < 40 && runningPid(); tries++) await sleep(100);
  if (runningPid()) process.kill(pid, 'SIGKILL');
  rmSync(PID_FILE, { force: true });
  console.log('Stopped.');
}

const tail = (count) => (existsSync(LOG_FILE) ? readFileSync(LOG_FILE, 'utf8').trimEnd().split('\n').slice(-count).join('\n') : '(no log yet)');

async function status() {
  const pid = runningPid();
  if (pid) console.log(`Running    ${address()}  (pid ${pid})`);
  else console.log((await answers()) ? `Running    ${address()}  (not started by this command)` : 'Not running. Start it with: orca-deck start');
  const phone = config().phone;
  const state = phone ? await tailscaleState() : null;
  console.log(`Phone      ${phone ? `${phone}${state?.running ? '' : '  (Tailscale is not connected; run: orca-deck phone)'}` : 'off. Set it up with: orca-deck phone'}`);
  if (process.platform === 'darwin') console.log(`Autostart  ${autostartOn() ? 'on (launchd starts it at login and when it stops)' : 'off. Turn it on with: orca-deck autostart on'}`);
  console.log(`Agents     at most ${limit('maxAgents')} at once. Change it with: orca-deck config max-agents <number>`);
  console.log(`Data       ${HOME}`);
}

// ---- settings -----------------------------------------------------------------

// The same order the server uses: the saved setting, then the environment, then the default.
const LIMITS = { 'max-agents': ['maxAgents', 'MAX_AGENTS', 6, 100], 'max-memory': ['maxMemory', 'MAX_MEMORY_PERCENT', 75, 100] };
function limit(key) {
  const [, variable, usual] = Object.values(LIMITS).find((each) => each[0] === key);
  return Number(config()[key] || process.env[variable] || usual);
}

const speech = () => (config().speech === false ? 'off' : 'on');

function settings() {
  const [name, value] = rest;
  if (!name) {
    console.log(`max-agents   ${limit('maxAgents')}    agents working at once`);
    console.log(`max-memory   ${limit('maxMemory')}%  no agent is started above this memory use`);
    console.log(`port         ${port()}`);
    console.log(`speech       ${speech()}   dictation with the microphone`);
    return console.log('\nChange one with: orca-deck config <name> <value>   (takes effect at once, no restart)');
  }
  if (name === 'speech') {
    if (value === undefined) return console.log(speech());
    if (value !== 'on' && value !== 'off') fail('speech takes on or off.');
    saveConfig({ speech: value === 'on' });
    return console.log(`speech is now ${value}.`);
  }
  const known = LIMITS[name];
  if (!known) fail(`Unknown setting "${name}". Settings: ${Object.keys(LIMITS).join(', ')}, speech`);
  if (value === undefined) return console.log(limit(known[0]));
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > known[3]) fail(`${name} takes a whole number from 1 to ${known[3]}.`);
  saveConfig({ [known[0]]: number });
  console.log(`${name} is now ${number}.`);
}

// ---- doctor -------------------------------------------------------------------

async function has(tool, args = ['--version']) {
  const result = await run(tool, args, { timeout: 15_000 }).catch(() => null);
  return result && result.code === 0 ? (result.stdout || result.stderr).trim().split('\n')[0] : null;
}

async function doctor() {
  const checks = [
    ['node 20 or newer', Number(process.versions.node.split('.')[0]) >= 20 ? `v${process.versions.node}` : null, 'Install Node 20 or newer.'],
    ['orca', await has(process.env.ORCA_BIN || 'orca', ['status', '--json']).then((out) => out && 'found'), 'Install Orca from https://orca.dev and its orca command (or point ORCA_BIN at it). Without it the pull request and Jira panels still work; agents and workflows do not.'],
    ['gh, signed in', await has(process.env.GH_BIN || 'gh', ['auth', 'status']).then((out) => out && 'signed in'), 'Install GitHub CLI and run: gh auth login'],
    ['claude', await has('claude'), 'Install Claude Code; workflow agents are Claude sessions.'],
    ['Jira token (optional)', process.env.JIRA_API_TOKEN ? 'set' : null, 'Export JIRA_API_TOKEN to see your tickets.'],
    ['tailscale (optional)', (await tailscaleBin()) ? 'found' : null, 'Only for phone access: brew install tailscale, or let "orca-deck phone" do it.'],
  ];
  let missing = 0;
  for (const [name, found, hint] of checks) {
    const optional = name.includes('optional');
    if (!found && !optional) missing++;
    console.log(`${found ? 'ok     ' : optional ? 'absent ' : 'MISSING'} ${name}${found ? `  ${found}` : `\n        ${hint}`}`);
  }
  process.exitCode = missing ? 1 : 0;
}

// ---- phone access through Tailscale -------------------------------------------
// A machine that already runs Tailscale (the app or a system service) is used as
// it is. Otherwise a private copy runs without admin rights, in userspace mode.

const TS_DIR = join(HOME, 'tailscale');
const TS_SOCKET = join(TS_DIR, 'tailscaled.sock');
const TS_PLACES = ['tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];
let tailscale = null; // { bin, args } once found

async function tailscaleBin() {
  for (const bin of TS_PLACES) if (await has(bin, ['version'])) return bin;
  return null;
}

async function ts(args, options = {}) {
  return run(tailscale.bin, [...tailscale.args, ...args], { timeout: 30_000, ...options });
}

async function tailscaleState() {
  const bin = await tailscaleBin();
  if (!bin) return null;
  // Prefer the machine's own Tailscale; fall back to the private copy.
  for (const args of [[], [`--socket=${TS_SOCKET}`]]) {
    tailscale = { bin, args };
    const result = await ts(['status', '--json']).catch(() => null);
    if (!result || result.code !== 0) continue;
    try {
      const status = JSON.parse(result.stdout);
      return { own: args.length > 0, running: status.BackendState === 'Running', loginUrl: status.AuthURL || null, name: (status.Self?.DNSName || '').replace(/\.$/, '') };
    } catch {
      /* not JSON: this daemon is not usable */
    }
  }
  return { own: true, down: true, running: false };
}

async function startOwnDaemon(bin) {
  mkdirSync(TS_DIR, { recursive: true });
  const daemon = bin.endsWith('/tailscale') ? `${bin}d` : 'tailscaled';
  if (!(await has(daemon, ['--version']))) fail('Found tailscale but not its tailscaled service. Install it with: brew install tailscale');
  const log = openSync(join(TS_DIR, 'tailscaled.log'), 'a');
  spawn(daemon, ['--tun=userspace-networking', `--socket=${TS_SOCKET}`, `--statedir=${TS_DIR}`], { detached: true, stdio: ['ignore', log, log] }).unref();
  closeSync(log);
  tailscale = { bin, args: [`--socket=${TS_SOCKET}`] };
  for (let tries = 0; tries < 40; tries++) {
    const result = await ts(['status', '--json']).catch(() => null);
    if (result?.stdout.includes('BackendState')) return;
    await sleep(250);
  }
  fail(`Tailscale did not start. See ${join(TS_DIR, 'tailscaled.log')}`);
}

async function phone() {
  const sub = rest[0] && !rest[0].startsWith('-') ? rest[0] : undefined; // later words are option values
  if (sub === 'status') {
    const state = await tailscaleState();
    if (!state) return console.log('Tailscale is not installed. Run: orca-deck phone');
    return console.log(config().phone && state.running ? `On: ${config().phone}` : state.running ? 'Tailscale is connected, but phone access is off. Run: orca-deck phone' : `Tailscale is not signed in.${state.loginUrl ? ` Sign in at ${state.loginUrl}` : ' Run: orca-deck phone'}`);
  }
  if (sub === 'off') {
    if (await tailscaleState()) await ts(['serve', 'reset']).catch(() => {});
    saveConfig({ phone: null, hosts: [] });
    if (runningPid()) {
      await stop();
      await start();
    }
    return console.log('Phone access is off.');
  }

  if (sub === 'reset') {
    const state = await tailscaleState();
    if (state && !state.down) {
      await ts(['serve', 'reset']).catch(() => {});
      await ts(['logout']).catch(() => {});
      // The private copy is stopped and its saved sign-in removed, so nothing of the old account is left.
      if (state.own) {
        await run('pkill', ['-f', `--socket=${TS_SOCKET}`]);
        rmSync(TS_DIR, { recursive: true, force: true });
      }
    }
    saveConfig({ phone: null, hosts: [] });
    console.log('Signed out of Tailscale. Starting over.');
  } else if (sub) fail(`Unknown: phone ${sub}. Use: phone, phone status, phone off, phone reset.`);

  let bin = await tailscaleBin();
  if (!bin) {
    if (!(await has('brew'))) fail('Tailscale is not installed and Homebrew is not available to install it.\nInstall Tailscale from https://tailscale.com/download, then run this again.');
    console.log('Installing Tailscale with Homebrew (no admin rights needed)...');
    const result = await run('brew', ['install', 'tailscale'], { timeout: 1_800_000 });
    bin = await tailscaleBin();
    if (!bin) fail(`Homebrew could not install Tailscale:\n${result.stderr.trim().split('\n').slice(-5).join('\n')}`);
  }

  let state = await tailscaleState();
  if (state.down) {
    await startOwnDaemon(bin);
    state = await tailscaleState();
  }
  if (!state.running) {
    // "up" keeps waiting for the sign-in, so it runs detached while the link is read from the status.
    const key = option('auth-key');
    spawn(tailscale.bin, [...tailscale.args, 'up', ...(state.own ? [`--hostname=${option('name') || 'orca-deck'}`] : []), ...(key ? [`--auth-key=${key}`] : [])], { detached: true, stdio: 'ignore' }).unref();
    let shown = null;
    const wait = flag('no-wait') ? 20_000 : 900_000;
    for (const began = Date.now(); Date.now() - began < wait; await sleep(2000)) {
      state = await tailscaleState();
      if (state.running) break;
      if (state.loginUrl && state.loginUrl !== shown) {
        shown = state.loginUrl;
        console.log(`\nSign this computer in to Tailscale. Open this link on any device:\n\n  ${shown}\n\nThen install the Tailscale app on your phone and sign in with the same account.
If the page says "Authorization failed ... logged into another tailnet", that browser is already signed in to
a different Tailscale account: sign in with that account, or sign out at https://login.tailscale.com/logout and
open the link again. To avoid the browser, make a key at https://login.tailscale.com/admin/settings/keys and run:
  orca-deck phone --auth-key <key>\n${flag('no-wait') ? 'Run "orca-deck phone" again after signing in.' : 'Waiting for the sign-in...'}`);
        if (flag('no-wait')) return;
      }
    }
    if (!state.running) fail('Still not signed in. Run "orca-deck phone" again when ready.');
  }

  // Tailscale serves the dashboard under this machine's private name; only devices on the same account reach it.
  const target = `http://127.0.0.1:${port()}`;
  let scheme = 'https';
  let served = await ts(['serve', '--bg', '--https=443', target], { timeout: 60_000 });
  if (served.code !== 0) {
    // HTTPS needs certificates switched on for the account; plain HTTP inside the private network works without.
    scheme = 'http';
    const first = (served.stderr || served.stdout).trim();
    served = await ts(['serve', '--bg', '--http=80', target], { timeout: 60_000 });
    if (served.code !== 0) fail(`Tailscale could not share the dashboard:\n${first}\n${(served.stderr || served.stdout).trim()}`);
  }
  const url = `${scheme}://${state.name}`;
  saveConfig({ phone: url, hosts: [state.name, `${state.name}:${scheme === 'https' ? 443 : 80}`] });
  if (runningPid()) await stop();
  await start();
  console.log(`\nPhone link: ${url}\nIt works on devices signed in to your Tailscale account, with Tailscale switched on.`);
}

// ---- version and update ---------------------------------------------------------
// Releases have version numbers (package.json, CHANGELOG.md, a vX.Y.Z tag and a GitHub
// release). "update" installs the newest commit of main, so between releases a copy
// is ahead of its version number; the commit says exactly what it is.

const isCheckout = () => !IS_BINARY && existsSync(join(ROOT, '.git'));
const git = (args) => run('git', ['-C', ROOT, ...args], { timeout: 120_000 });

/** The commit this copy was built from, as far as it can be known. */
async function installed() {
  if (isCheckout()) {
    const head = await git(['log', '-1', '--format=%h %cs %s']);
    return `${VERSION}  ${head.stdout.trim() || 'unknown commit'}  (checkout at ${ROOT})`;
  }
  const commit = config().commit;
  return commit ? `${VERSION}  ${commit.sha.slice(0, 7)} ${commit.date}  (${IS_BINARY ? 'executable' : 'installed with npm'})` : `${VERSION}  unknown commit; "orca-deck update" records it  (${IS_BINARY ? 'executable' : 'installed with npm'})`;
}

async function update() {
  if (IS_BINARY) fail(`This single executable cannot replace itself. Build a new one from the latest main:\n  git clone https://github.com/${REPO} && cd orca-deck && npm run build:binary`);
  const wasRunning = !!runningPid();

  if (isCheckout()) {
    // A checkout follows its own branch; local edits are never thrown away.
    const before = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    const pulled = await git(['pull', '--ff-only']);
    if (pulled.code !== 0) fail(`Could not update this checkout:\n${(pulled.stderr || pulled.stdout).trim()}`);
    const after = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    if (before === after) return console.log(`Already up to date: ${await installed()}`);
    console.log(`Updated: ${await installed()}`);
  } else {
    // The repository is private, so GitHub is reached through gh, which is signed in already.
    const head = await run(process.env.GH_BIN || 'gh', ['api', `repos/${REPO}/commits/main`, '--jq', '.sha + " " + (.commit.committer.date | .[0:10])'], { timeout: 60_000 });
    if (head.code !== 0) fail(`Could not ask GitHub for the latest commit:\n${head.stderr.trim()}`);
    const [sha, date] = head.stdout.trim().split(' ');
    if (config().commit?.sha === sha && !flag('force')) return console.log(`Already up to date: ${await installed()}`);
    const archive = join(HOME, 'update.tgz');
    const out = openSync(archive, 'w');
    const fetched = await new Promise((resolve) => spawn(process.env.GH_BIN || 'gh', ['api', `repos/${REPO}/tarball/${sha}`], { stdio: ['ignore', out, 'inherit'] }).on('close', resolve).on('error', () => resolve(1)));
    closeSync(out);
    if (fetched !== 0) fail('Could not download the latest main from GitHub.');
    console.log(`Installing ${sha.slice(0, 7)} (${date})...`);
    const done = await run('npm', ['install', '-g', '--no-audit', '--no-fund', archive], { timeout: 600_000 });
    rmSync(archive, { force: true });
    if (done.code !== 0) fail(`npm could not install it:\n${done.stderr.trim().split('\n').slice(-8).join('\n')}`);
    saveConfig({ commit: { sha, date } });
    console.log(`Updated: ${await installed()}`);
  }

  // An app made earlier is made again, in case its code changed.
  if (existsSync(APP)) {
    const remade = await run(process.argv[1], ['app', '--no-open'], { timeout: 600_000 });
    if (remade.stdout.includes('Made')) console.log('The Mac app was made again; quit and reopen it to get the new one.');
  }
  // With autostart on, the launchd job is written again by the new code, which also restarts the server.
  if (autostartOn()) {
    const again = await run(process.argv[1], ['autostart', 'on'], { timeout: 600_000 });
    return console.log((again.stdout || again.stderr).trim());
  }
  if (!wasRunning) return console.log('Start it with: orca-deck start');
  // The running server still has the old code; the new command starts the new one.
  await stop();
  const again = await run(process.argv[1], ['start'], { timeout: 60_000 });
  console.log((again.stdout || again.stderr).trim());
}

// ---- autostart (macOS launchd) ------------------------------------------------

// With autostart on, launchd runs the server: it starts it at login and starts it
// again whenever it stops, for whatever reason.
const LABEL = 'local.orca-deck';
const PLIST = join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
const DOMAIN = `gui/${process.getuid?.() ?? 501}`;
const autostartOn = () => process.platform === 'darwin' && existsSync(PLIST);
const launchctl = (args) => run('launchctl', args, { timeout: 30_000 });
const loaded = async () => (await launchctl(['print', `${DOMAIN}/${LABEL}`])).code === 0;

async function waitForAnswer(seconds) {
  for (let tries = 0; tries < seconds * 4; tries++) {
    if (await answers()) return true;
    await sleep(250);
  }
  return false;
}

async function launchdStart() {
  if (await loaded()) await launchctl(['kickstart', `${DOMAIN}/${LABEL}`]);
  else {
    const booted = await launchctl(['bootstrap', DOMAIN, PLIST]);
    if (booted.code !== 0) fail(`launchd would not start it: ${(booted.stderr || booted.stdout).trim()}`);
  }
  if (!(await waitForAnswer(30))) fail(`It did not start. Last lines of ${LOG_FILE}:\n${tail(15)}`);
  console.log(`Orca Deck  ${address()}  (kept running by launchd)`);
  const phone = config().phone;
  if (phone) console.log(`Phone      ${phone}`);
}

async function autostart() {
  if (process.platform !== 'darwin') fail('Autostart uses launchd, so it is for macOS only.');
  const sub = rest[0];
  if (!sub || sub === 'status') return console.log(autostartOn() ? `On. launchd starts Orca Deck at login and again whenever it stops.${(await loaded()) ? '' : ' (not loaded right now; run: orca-deck start)'}` : 'Off. Turn it on with: orca-deck autostart on');
  if (sub === 'off') {
    if (!autostartOn()) return console.log('Autostart is already off.');
    await launchctl(['bootout', `${DOMAIN}/${LABEL}`]);
    rmSync(PLIST, { force: true });
    rmSync(PID_FILE, { force: true });
    console.log('Autostart is off and the server is stopped. Start it by hand with: orca-deck start');
    return;
  }
  if (sub !== 'on') fail('Use: orca-deck autostart on | off | status');
  // launchd starts the Mac app without a window, and the app runs the server (in a login
  // shell, so it gets the PATH and JIRA_API_TOKEN a terminal has). Through the app, macOS
  // asks once whether Orca Deck may read Documents and other protected folders; a server
  // launchd started directly is refused without asking, and git fails there.
  await macApp({ open: false });
  const program = [join(APP, 'Contents', 'MacOS', 'OrcaDeck'), '--serve'];
  mkdirSync(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true });
  writeFileSync(PLIST, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>${program.map((part) => `<string>${xml(part)}</string>`).join('')}</array>
  <key>EnvironmentVariables</key>
  <dict><key>PORT</key><string>${port()}</string><key>ORCA_DECK_HOME</key><string>${xml(HOME)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(LOG_FILE)}</string>
  <key>StandardErrorPath</key><string>${xml(LOG_FILE)}</string>
</dict>
</plist>
`);
  // The server started by hand makes way for the one launchd keeps running.
  if (runningPid()) await stopProcess();
  if (await loaded()) await launchctl(['bootout', `${DOMAIN}/${LABEL}`]);
  await launchdStart();
  console.log('Autostart is on: launchd starts it at login and again whenever it stops. Turn it off with: orca-deck autostart off');
}

// ---- the Mac app --------------------------------------------------------------

const APP = join(homedir(), 'Applications', 'Orca Deck.app');
const xml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// The part of Info.plist that is the same for every build. It is in the stamp, so a change here rebuilds the app.
const PLIST_EXTRAS = `  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSDocumentsFolderUsageDescription</key>
  <string>Orca Deck runs git in your repositories, and some of them are in Documents.</string>
  <key>NSDesktopFolderUsageDescription</key>
  <string>Orca Deck runs git in your repositories, and some of them are on the Desktop.</string>
  <key>NSDownloadsFolderUsageDescription</key>
  <string>Orca Deck runs git in your repositories, and some of them are in Downloads.</string>
  <key>NSRemovableVolumesUsageDescription</key>
  <string>Orca Deck runs git in your repositories, and some of them are on other drives.</string>
  <key>NSNetworkVolumesUsageDescription</key>
  <string>Orca Deck runs git in your repositories, and some of them are on network drives.</string>
  <key>NSMicrophoneUsageDescription</key>
  <string>Orca Deck listens while you dictate a task or a message. The audio is turned into text on this Mac and is not kept.</string>
  <key>NSAppTransportSecurity</key>
  <dict><key>NSAllowsLocalNetworking</key><true/></dict>
`;

/** Builds ~/Applications/Orca Deck.app: a window around the dashboard that starts the server when it is not running. */
async function macApp({ open = !flag('no-open') } = {}) {
  if (process.platform !== 'darwin') fail('The app is for macOS. Elsewhere, use: orca-deck open');
  // The app starts the server through this same command, so it keeps working after "orca-deck update".
  const command = IS_BINARY ? process.execPath : process.argv[1];
  const source = shipped('app/OrcaDeck.swift');
  const icon = shipped('app/icon.png');
  const stamp = createHash('sha256').update(source).update(icon).update(PLIST_EXTRAS).update(command).update(String(port())).digest('hex').slice(0, 16);
  const plistPath = join(APP, 'Contents', 'Info.plist');
  const current = existsSync(plistPath) && readFileSync(plistPath, 'utf8').includes(`<string>${stamp}</string>`);

  if (!current || flag('rebuild')) {
    const swiftc = await run('xcrun', ['--find', 'swiftc'], { timeout: 60_000 }).catch(() => null);
    if (!swiftc || swiftc.code !== 0) fail('Building the app needs the Xcode Command Line Tools. Install them with: xcode-select --install');
    console.log('Building the app...');
    const work = join(HOME, 'app-build');
    rmSync(work, { recursive: true, force: true });
    const bundle = join(work, 'Orca Deck.app');
    const macos = join(bundle, 'Contents', 'MacOS');
    const resources = join(bundle, 'Contents', 'Resources');
    const iconset = join(work, 'AppIcon.iconset');
    for (const dir of [macos, resources, iconset]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(work, 'OrcaDeck.swift'), source);
    writeFileSync(join(work, 'icon.png'), icon);

    // Through xcrun, which also points the compiler at the macOS SDK.
    const built = await run('xcrun', ['swiftc', '-O', '-o', join(macos, 'OrcaDeck'), join(work, 'OrcaDeck.swift'), '-framework', 'Cocoa', '-framework', 'WebKit'], { timeout: 600_000 });
    if (built.code !== 0) fail(`The app did not compile:\n${(built.stderr || built.stdout).trim().split('\n').slice(-10).join('\n')}`);
    for (const size of [16, 32, 128, 256, 512]) {
      for (const [scale, suffix] of [[1, ''], [2, '@2x']]) {
        await run('sips', ['-z', String(size * scale), String(size * scale), join(work, 'icon.png'), '--out', join(iconset, `icon_${size}x${size}${suffix}.png`)], { timeout: 60_000 });
      }
    }
    const icns = await run('iconutil', ['-c', 'icns', iconset, '-o', join(resources, 'AppIcon.icns')], { timeout: 60_000 });
    if (icns.code !== 0) console.log('Note: the icon could not be made, so the app has the plain one.');

    const keys = {
      CFBundleName: 'Orca Deck',
      CFBundleDisplayName: 'Orca Deck',
      CFBundleIdentifier: 'local.orca-deck.app',
      CFBundleExecutable: 'OrcaDeck',
      CFBundleIconFile: 'AppIcon',
      CFBundlePackageType: 'APPL',
      CFBundleShortVersionString: '1.0',
      CFBundleVersion: '1',
      LSMinimumSystemVersion: '12.0',
      OrcaDeckCommand: command,
      OrcaDeckPort: String(port()),
      OrcaDeckStamp: stamp,
    };
    writeFileSync(join(bundle, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${Object.entries(keys).map(([key, value]) => `  <key>${key}</key>\n  <string>${xml(value)}</string>`).join('\n')}
${PLIST_EXTRAS}</dict>
</plist>
`);
    // Signed for this machine only, which is what an app built here needs.
    await run('codesign', ['--force', '--deep', '--sign', '-', bundle], { timeout: 120_000 });
    mkdirSync(join(homedir(), 'Applications'), { recursive: true });
    rmSync(APP, { recursive: true, force: true });
    await run('mv', [bundle, APP]);
    rmSync(work, { recursive: true, force: true });
    console.log(`Made ${APP}`);
  }
  if (!open) return;
  await run('open', [APP]);
  console.log('Opened Orca Deck. Keep it in the Dock: right-click its icon, Options, Keep in Dock.');
}

// ---- the delivery pipeline's rule check ---------------------------------------

/**
 * Applies the same rules the classifier uses to the current branch's diff, without CI or a review:
 * the builder runs it before opening a pull request. Exits 1 when the change would go back to the builder.
 */
async function check() {
  const { classify, policyOf, resolveSettings, TYPES } = await import('../lib/delivery.mjs');
  const { parseNumstat } = await import('../lib/workflow.mjs');
  const git = (...args) => run('git', args, { timeout: 60_000 });
  const url = (await git('remote', 'get-url', 'origin')).stdout.trim();
  const remote = url.replace(/^git@github\.com:/, 'github.com/').replace(/^https?:\/\//, '').replace(/\.git$/, '');
  const head = (await git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD')).stdout.trim() || 'origin/main';
  const diff = await git('diff', '--numstat', `${head}...HEAD`);
  if (!diff.ok) fail(`Could not read the diff against ${head}: ${diff.stderr.trim()}`);
  const read = (file) => {
    try {
      return JSON.parse(readFileSync(join(HOME, file), 'utf8'));
    } catch {
      return {};
    }
  };
  const repoRules = await git('show', `${head}:.orca-deck/rules`);
  const { settings } = resolveSettings(read('delivery.json').org || {}, read('projects.json')[remote] || {});
  const policy = policyOf(settings, { repoRules: repoRules.ok ? repoRules.stdout : '' });
  const files = parseNumstat(diff.stdout);
  const result = classify({ commit: 'local', worktreeHead: 'local', files, checks: 'SUCCESS', review: { head: 'local', important: 0 } }, policy);
  console.log(`Rules version ${policy.version}, level ${policy.level}, ${files.length} files, ${result.lines} counted lines`);
  console.log(`Types: ${result.types.map((item) => `${TYPES[item.type]} (${item.decision})`).join(', ') || 'none'}`);
  for (const item of result.checks.filter((entry) => !['Exact commit', 'Build and tests', 'Review'].includes(entry.name))) console.log(`${{ pass: 'ok  ', fail: 'FAIL', pending: '... ', unavailable: '??  ' }[item.status] || '--  '} ${item.name}: ${item.detail}`);
  for (const problem of policy.problems) console.log(`FAIL rules: ${problem}`);
  console.log(`Lane without CI and review: ${result.lane}${result.lane === 'auto' ? '' : ` (${result.reasons[0]})`}`);
  if (result.lane === 'back' || policy.problems.length) process.exit(1);
}

// ---- dispatch -----------------------------------------------------------------

const COMMANDS = {
  help: () => console.log(HELP),
  version: async () => console.log(await installed()),
  update,
  serve: () => {
    // The pid is written here too, so status and stop know a server that launchd started.
    writeFileSync(PID_FILE, String(process.pid));
    return import('../server.mjs');
  },
  start,
  stop,
  restart: async () => {
    await stop();
    await start();
  },
  status,
  open: async () => {
    if (!(await answers())) await start();
    await run('open', [address()]);
  },
  logs: () => {
    if (!flag('f') && !rest.includes('-f')) return console.log(tail(200));
    spawn('tail', ['-n', '50', '-f', LOG_FILE], { stdio: 'inherit' });
  },
  doctor,
  phone,
  config: settings,
  app: macApp,
  autostart,
  check,
};
const alias = { '--help': 'help', '-h': 'help', '--version': 'version', '-v': 'version' };
const chosen = COMMANDS[alias[command] || command];
if (!chosen) fail(`Unknown command "${command}".\n\n${HELP}`);
// No top-level await: the single-file build is CommonJS.
Promise.resolve(chosen()).catch((error) => fail(error.message));
