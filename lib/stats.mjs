// Resource numbers for the agents panel: memory and CPU per agent from Orca's
// own diagnostics, tokens per agent from Claude Code's session files.
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { run } from './exec.mjs';
import { orca } from './orca.mjs';
import { usage } from './usage.mjs';

const CLAUDE = join(homedir(), '.claude');
const KEEP_MS = 30_000; // the background reads Orca every few seconds; these numbers need not be that fresh
let cached = { at: 0, value: null };

// Token totals per session file, continued from where the last read stopped.
const files = new Map();

/** Adds the usage of the lines appended to a session file since the last read. */
function readUsage(file) {
  const size = statSync(file).size;
  let entry = files.get(file);
  if (!entry || size < entry.offset) entry = { offset: 0, rest: '', seen: new Set(), input: 0, output: 0, cacheRead: 0, cacheWrite: 0, context: 0, model: null };
  files.set(file, entry);
  if (size === entry.offset) return entry;
  const buffer = Buffer.alloc(size - entry.offset);
  const handle = openSync(file, 'r');
  try {
    readSync(handle, buffer, 0, buffer.length, entry.offset);
  } finally {
    closeSync(handle);
  }
  entry.offset = size;
  const lines = (entry.rest + buffer.toString('utf8')).split('\n');
  entry.rest = lines.pop(); // a line still being written
  for (const line of lines) {
    if (!line.includes('"usage"')) continue;
    let message;
    try {
      message = JSON.parse(line).message;
    } catch {
      continue;
    }
    const usage = message?.usage;
    // One reply is written as several lines that repeat the same usage.
    if (!usage || !message.id || entry.seen.has(message.id)) continue;
    entry.seen.add(message.id);
    entry.input += usage.input_tokens || 0;
    entry.output += usage.output_tokens || 0;
    entry.cacheRead += usage.cache_read_input_tokens || 0;
    entry.cacheWrite += usage.cache_creation_input_tokens || 0;
    if (message.model === '<synthetic>') continue; // a notice Claude Code wrote itself, not a model reply
    entry.context = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
    entry.model = message.model || entry.model;
  }
  return entry;
}

/** Tokens of one Claude Code session, with the subagents it started. */
export function sessionTokens(cwd, sessionId) {
  const folder = join(CLAUDE, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  const main = join(folder, `${sessionId}.jsonl`);
  if (!existsSync(main)) return null;
  const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, context: 0, model: null };
  const subagents = join(folder, sessionId, 'subagents');
  const parts = [main, ...(existsSync(subagents) ? readdirSync(subagents).filter((name) => name.endsWith('.jsonl')).map((name) => join(subagents, name)) : [])];
  for (const [index, file] of parts.entries()) {
    const usage = readUsage(file);
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) total[key] += usage[key];
    if (index === 0) Object.assign(total, { context: usage.context, model: usage.model });
  }
  return total;
}

/** The Claude Code processes running now: pid, session and folder, from the records Claude Code keeps. */
function claudeSessions(alive) {
  const folder = join(CLAUDE, 'sessions');
  if (!existsSync(folder)) return [];
  const sessions = [];
  for (const name of readdirSync(folder).filter((entry) => entry.endsWith('.json'))) {
    try {
      const record = JSON.parse(readFileSync(join(folder, name), 'utf8'));
      if (alive.has(record.pid)) sessions.push(record);
    } catch {
      /* being rewritten */
    }
  }
  return sessions;
}

/**
 * Numbers for the given agents. An agent is tied to its Claude Code process by
 * the terminal that process runs under; failing that, by being the only one in
 * its folder. An agent that cannot be tied to a process gets no numbers.
 */
export async function agentStats(agents, worktrees) {
  if (Date.now() - cached.at < KEEP_MS) return cached.value;
  const [memory, processes] = await Promise.all([orca(['diagnostics', 'memory']), run('ps', ['-axo', 'pid=,ppid='])]);
  const parentOf = new Map(processes.stdout.trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number)));

  const panes = new Map(); // terminal pid -> { paneKey, cpu, memory }
  for (const worktree of memory.worktrees || []) for (const session of worktree.sessions || []) panes.set(session.pid, session);

  const sessions = claudeSessions(parentOf);
  const byPane = new Map();
  for (const session of sessions) {
    for (let pid = session.pid, hops = 0; pid > 1 && hops < 12; pid = parentOf.get(pid), hops += 1) {
      const pane = panes.get(pid);
      if (!pane) continue;
      session.pane = pane;
      if (!byPane.has(pane.paneKey) || byPane.get(pane.paneKey).startedAt < session.startedAt) byPane.set(pane.paneKey, session);
      break;
    }
  }

  const pathOf = new Map(worktrees.map((worktree) => [worktree.id, worktree.path]));
  const used = new Set(byPane.values());
  const perAgent = {};
  const total = { cpu: 0, memory: 0, tokens: 0, output: 0, cacheRead: 0, counted: 0 };
  for (const agent of agents) {
    let session = byPane.get(agent.paneKey);
    if (!session) {
      const sameFolder = sessions.filter((item) => !used.has(item) && item.cwd === pathOf.get(agent.worktreeId));
      const agentsThere = agents.filter((item) => item.worktreeId === agent.worktreeId && !byPane.has(item.paneKey));
      if (sameFolder.length === 1 && agentsThere.length === 1) session = sameFolder[0];
    }
    if (!session) continue;
    used.add(session);
    const tokens = sessionTokens(session.cwd, session.sessionId);
    const row = {
      cpu: session.pane?.cpu ?? null,
      memory: session.pane?.memory ?? null,
      // What was sent and written; text re-read from the cache is counted apart, it costs a tenth.
      tokens: tokens ? tokens.input + tokens.cacheWrite + tokens.output : null,
      output: tokens?.output ?? null,
      cacheRead: tokens?.cacheRead ?? null,
      context: tokens?.context ?? null,
      model: tokens?.model ?? null,
    };
    perAgent[agent.id] = row;
    total.cpu += row.cpu || 0;
    total.memory += row.memory || 0;
    total.tokens += row.tokens || 0;
    total.output += row.output || 0;
    total.cacheRead += row.cacheRead || 0;
    total.counted += 1;
  }

  const value = {
    at: Date.now(),
    agents: perAgent,
    total,
    usage: usage(), // per day, across every Claude Code session on this machine
    // Everything Orca runs: every terminal and the app itself.
    orca: { cpu: memory.totalCpu, memory: memory.totalMemory, appMemory: memory.app?.memory ?? null },
    host: {
      memory: memory.host?.totalMemory ?? null,
      memoryUsedPercent: memory.host?.memoryUsagePercent ?? null,
      cores: memory.host?.cpuCoreCount ?? null,
      load: memory.host?.loadAverage1m ?? null,
    },
  };
  cached = { at: Date.now(), value };
  return value;
}
