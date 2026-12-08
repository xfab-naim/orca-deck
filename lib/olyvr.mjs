// Olyvr Code, read only. Olyvr has no API that Orca Deck may call yet (docs/olyvr-code-support.md), so this
// reads what Olyvr writes for itself: its database (opened read-only), each session's event log, and `ps`.
// Nothing here changes anything in Olyvr.
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { run } from './exec.mjs';
import { sessionTokens } from './stats.mjs';

/** What Orca Deck cannot do with Olyvr Code yet. The page shows it as a warning. */
export const UNSUPPORTED = [
  'Starting agents in Olyvr Code: task workflows, Review, Fix and Jira workflows run in Orca only',
  'Opening an agent in the Olyvr Code window',
  'Sending a message to an agent, answering its approvals, stopping or closing it',
  'Subagents and background commands of an agent',
  'Tokens of Codex and opencode agents (Claude only)',
];
export const NOT_YET = 'Olyvr Code does not support that yet: Olyvr has no API that Orca Deck may use to start or control its agents. Switch the engine at the top of the page to Orca.';

const TAIL_BYTES = 64 * 1024; // enough of an event log for the last tool, approval and message
const RECENT_MS = 7 * 86400_000; // sessions not touched in a week are left out

/** Olyvr's own note of where it runs: `~/.olyvr/cli.json`, written at each start. `OLYVR_STATE_DIR` overrides the folder. */
function handshake() {
  let info = {};
  try {
    info = JSON.parse(readFileSync(join(homedir(), '.olyvr', 'cli.json'), 'utf8'));
  } catch {
    /* Olyvr never ran here */
  }
  const stateDir = process.env.OLYVR_STATE_DIR || info.state_dir || null;
  return { stateDir, pid: Number(info.pid) || null };
}

/** Rows of one entity kind, from the database opened read-only (Olyvr keeps writing it). */
async function entities(database, kind) {
  const result = await run('sqlite3', ['-json', `file:${database}?mode=ro`, `select body from entities where kind = '${kind}'`], { timeout: 15_000 });
  if (!result.ok) throw new Error(`Could not read Olyvr Code's database: ${result.stderr.trim().split('\n')[0] || 'sqlite3 failed'}`);
  const rows = result.stdout.trim() ? JSON.parse(result.stdout) : [];
  return rows.map((row) => JSON.parse(row.body));
}

/** The last events of a session's log, newest last. */
export function lastEvents(file) {
  if (!existsSync(file)) return [];
  const size = statSync(file).size;
  const length = Math.min(size, TAIL_BYTES);
  const buffer = Buffer.alloc(length);
  const handle = openSync(file, 'r');
  try {
    readSync(handle, buffer, 0, length, size - length);
  } finally {
    closeSync(handle);
  }
  const lines = buffer.toString('utf8').split('\n');
  if (length < size) lines.shift(); // cut in the middle
  const events = [];
  for (const line of lines) {
    try {
      if (line.trim()) events.push(JSON.parse(line));
    } catch {
      /* a line still being written */
    }
  }
  return events;
}

/**
 * What a session is doing, from its stored status, its last turn's events and whether its process runs.
 * A turn that ended with an approval and nothing after it waits for the person.
 */
export function stateOf(session, events, live) {
  const turn = events.length ? events.at(-1).turn : null;
  const current = events.filter((event) => event.turn === turn);
  const last = current.at(-1);
  const ended = last?.kind === 'status' && /^(Finished|Stopped|Failed|Interrupted)/i.test(last.text || '');
  const working = (session.status === 'running' || live) && !ended;
  const waiting = working && last?.kind === 'approval';
  const tool = working ? current.filter((event) => event.kind === 'tool').at(-1)?.text?.split(/[\s{]/)[0] || null : null;
  const said = [...events].reverse().find((event) => event.kind === 'text')?.text || null;
  const since = (working ? session.turn_started_at : session.turn_ended_at || session.updated) || session.created;
  return {
    state: waiting ? 'blocked' : working ? 'working' : 'done',
    tool,
    approval: waiting ? String(last.text || '').replace(/^Waiting for approval:\s*/, '') : null,
    lastMessage: session.last_answer || said,
    stateStartedAt: Math.round(since * 1000),
  };
}

/** Processes per Claude session id: the CLI that Olyvr started, with memory and CPU of all it runs. */
async function processes(sessionIds) {
  const listed = await run('ps', ['-axo', 'pid=,ppid=,rss=,%cpu=,command=']);
  if (!listed.ok) return new Map();
  const rows = listed.stdout.split('\n').map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.*)$/.exec(line)).filter(Boolean)
    .map(([, pid, ppid, rss, cpu, command]) => ({ pid: Number(pid), ppid: Number(ppid), memory: Number(rss) * 1024, cpu: Number(cpu), command }));
  const children = new Map();
  for (const row of rows) children.set(row.ppid, [...(children.get(row.ppid) || []), row]);
  const found = new Map();
  for (const id of sessionIds) {
    const root = rows.find((row) => row.command.includes(id) && /(^|\/)(claude|codex|opencode)\b/.test(row.command.split(' ')[0]));
    if (!root) continue;
    const total = { memory: 0, cpu: 0 };
    for (const stack = [root]; stack.length; ) {
      const row = stack.pop();
      total.memory += row.memory;
      total.cpu += row.cpu;
      stack.push(...(children.get(row.pid) || []));
    }
    found.set(id, total);
  }
  return found;
}

/** One read of Olyvr Code: its projects, workstreams and agents, with tokens, memory and CPU. */
export async function olyvrSnapshot() {
  const { stateDir } = handshake();
  const database = stateDir && join(stateDir, 'olyvr.sqlite3');
  if (!database || !existsSync(database)) return { installed: false, projects: [], agents: [], stats: null, unsupported: UNSUPPORTED };

  const [projects, workstreams, sessions] = await Promise.all(['dev_project', 'dev_workstream', 'dev_session'].map((kind) => entities(database, kind)));
  const recent = sessions.filter((session) => !session.archived && Date.now() - (session.updated || 0) * 1000 < RECENT_MS);
  const live = await processes(recent.map((session) => session.cli_session_id).filter(Boolean));

  const projectOf = new Map(projects.map((project) => [project.id, project]));
  const workstreamOf = new Map(workstreams.map((workstream) => [workstream.id, workstream]));
  const perAgent = {};
  const total = { cpu: 0, memory: 0, tokens: 0, output: 0, counted: 0 };
  const agents = recent.map((session) => {
    const workstream = workstreamOf.get(session.workstream_id);
    const proc = session.cli_session_id ? live.get(session.cli_session_id) : null;
    const now = stateOf(session, lastEvents(join(stateDir, 'dev-session-events', `${session.id}.jsonl`)), !!proc);
    const tokens = session.runtime === 'claude' && session.cli_session_id ? sessionTokens(session.cwd, session.cli_session_id) : null;
    const row = {
      cpu: proc?.cpu ?? null,
      memory: proc?.memory ?? null,
      tokens: tokens ? tokens.input + tokens.cacheWrite + tokens.output : null,
      output: tokens?.output ?? null,
      cacheRead: tokens?.cacheRead ?? null,
      context: tokens?.context ?? null,
      model: tokens?.model ?? null,
    };
    perAgent[session.id] = row;
    total.cpu += row.cpu || 0;
    total.memory += row.memory || 0;
    total.tokens += row.tokens || 0;
    total.output += row.output || 0;
    if (row.tokens != null || proc) total.counted += 1;
    return {
      id: session.id,
      title: session.title || '(untitled)',
      project: projectOf.get(session.project_id)?.name || null,
      workstream: workstream ? (workstream.is_base ? 'Main' : workstream.name) : null,
      branch: workstream?.branch || null,
      runtime: session.runtime,
      permission: session.permission,
      status: session.status,
      error: session.error || null,
      turns: session.turns,
      cwd: session.cwd,
      ...now,
    };
  });
  agents.sort((a, b) => b.stateStartedAt - a.stateStartedAt);
  return {
    installed: true,
    projects: projects.map((project) => ({ id: project.id, name: project.name, repos: (project.repositories || []).map((repo) => repo.github || repo.path) })),
    agents,
    stats: { agents: perAgent, total },
    unsupported: UNSUPPORTED,
  };
}
