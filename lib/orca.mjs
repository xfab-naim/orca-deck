// Thin wrapper over the Orca CLI. Everything the dashboard knows about agents
// comes from `orca ... --json`.
import { run } from './exec.mjs';
import { modelsFor } from './models.mjs';
import { config } from './home.mjs';

const ORCA = process.env.ORCA_BIN || 'orca';

export class OrcaError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

/** Runs `orca <args> --json` and returns `result`, or throws OrcaError. */
export async function orca(args) {
  const res = await run(ORCA, [...args, '--json']);
  if (res.missing) throw new OrcaError('Orca is not installed: the orca command was not found. Install Orca from https://orca.dev to see and start agents; pull requests and Jira work without it.', 'not_installed');
  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    // Failures print the JSON envelope first and a plain `error:` line after it.
    const firstLine = res.stdout.split('\n')[0];
    try {
      parsed = JSON.parse(firstLine);
    } catch {
      /* not JSON at all */
    }
  }
  if (parsed?.ok) return parsed.result;
  const message = parsed?.error?.message || res.stderr.trim() || res.stdout.trim() || 'orca command failed';
  throw new OrcaError(message, parsed?.error?.code || 'cli_failed');
}

const clip = (text, max) => (typeof text === 'string' && text.length > max ? `${text.slice(0, max)}…` : text ?? null);
const shortBranch = (ref) => (ref || '').replace(/^refs\/heads\//, '');

// ---- remotes: SSH host aliases -----------------------------------------------------------

/**
 * The host, owner and repository of a git remote URL: "git@github-work:acme/shop.git",
 * "ssh://git@github-work/acme/shop", "https://github.com/acme/shop.git". `ssh` says whether
 * the host could be an alias from ~/.ssh/config (only SSH remotes go through it).
 */
export function parseRemote(url) {
  const text = String(url || '').trim();
  let match = text.match(/^(?:ssh:\/\/)?(?:[^@\/\s]+@)?([^:\/\s]+)(?::\d+)?[:\/]([^\s]+?)(?:\.git)?\/?$/);
  const ssh = /^ssh:\/\//.test(text) || /^[^\/\s]+@[^:\/\s]+:/.test(text) || /^[^:\/\s]+:[^\/]/.test(text);
  if (/^https?:\/\//.test(text)) match = text.match(/^https?:\/\/(?:[^@\/]+@)?([^\/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/);
  if (!match) return null;
  const parts = match[2].split('/').filter(Boolean);
  if (parts.length < 2) return null;
  return { host: match[1].toLowerCase(), path: parts.slice(-2).join('/'), ssh: ssh && !/^https?:/.test(text) };
}

/**
 * The remote as "host/owner/repo", with an SSH host alias replaced by the real host:
 * first from the settings (`gitHosts`, alias to host), then from `resolve` (ssh -G).
 * Falls back to Orca's own key.
 */
export function canonicalRemote(identity, { hosts = {}, resolve = () => null } = {}) {
  const key = identity?.canonicalKey || null;
  const parsed = parseRemote(identity?.remoteUrl);
  if (!parsed) return { remote: key, alias: null, host: null, ssh: false };
  const chosen = hosts[parsed.host];
  const real = chosen || (parsed.ssh ? resolve(parsed.host) : null) || parsed.host;
  return { remote: `${real}/${parsed.path}`, alias: real !== parsed.host ? parsed.host : null, via: chosen ? 'settings' : real !== parsed.host ? 'ssh' : null, host: parsed.host, ssh: parsed.ssh, sshHost: parsed.ssh ? resolve(parsed.host) : null };
}

const sshHosts = new Map();
/** The real host behind an SSH alias, from `ssh -G <alias>` (its "hostname" line), cached per alias. */
export async function sshHostname(alias) {
  if (sshHosts.has(alias)) return sshHosts.get(alias);
  if (!/^[\w.-]+$/.test(alias)) return null;
  const res = await run('ssh', ['-G', alias], { timeout: 5000 });
  const line = res.ok ? res.stdout.split('\n').find((text) => text.startsWith('hostname ')) : null;
  const host = line ? line.slice('hostname '.length).trim().toLowerCase() : null;
  sshHosts.set(alias, host && host !== alias ? host : null);
  return sshHosts.get(alias);
}

/** Every host alias the repositories' SSH remotes use, resolved once so canonicalRemote can stay synchronous. */
async function resolveAliases(repos) {
  const aliases = new Set(repos.map((repo) => parseRemote(repo.gitRemoteIdentity?.remoteUrl)).filter((item) => item?.ssh).map((item) => item.host));
  await Promise.all([...aliases].map((alias) => sshHostname(alias)));
  return (alias) => sshHosts.get(alias) ?? null;
}

const remoteUrls = new Map(); // repository path -> { url, at }
/**
 * Orca's identity of a repository with the remote URL the checkout has now. Orca keeps the one it
 * saw when the project was added, which is wrong after a repository is renamed or moved.
 * Asked again once a minute; where git has no answer, Orca's own stands.
 */
export async function currentIdentity(repo, { git = (args) => run('git', args, { timeout: 5000 }), now = Date.now() } = {}) {
  const identity = repo.gitRemoteIdentity;
  if (!identity || !repo.path) return identity;
  let known = remoteUrls.get(repo.path);
  if (!known || now - known.at > 60_000) {
    const res = await git(['-C', repo.path, 'remote', 'get-url', identity.remoteName || 'origin']).catch(() => null);
    known = { url: res?.ok ? res.stdout.trim() : null, at: now };
    remoteUrls.set(repo.path, known);
  }
  return known.url ? { ...identity, remoteUrl: known.url } : identity;
}

/** One snapshot of every workspace and agent on this Orca host. */
export async function snapshot() {
  const [ps, list, repos] = await Promise.all([
    orca(['worktree', 'ps', '--agent-wait']),
    orca(['agent', 'list']),
    orca(['repo', 'list']),
  ]);
  await Promise.all(repos.repos.map(async (repo) => (repo.gitRemoteIdentity = await currentIdentity(repo))));

  const kindBySession = new Map(list.agents.map((agent) => [agent.orcaSessionId, agent.kind]));
  const seenSessions = new Set();
  const agents = [];

  const worktrees = ps.worktrees.map((wt) => {
    const worktree = {
      id: wt.worktreeId,
      selector: wt.address?.worktree || `path:${wt.path}`,
      name: wt.displayName,
      repo: wt.repo,
      repoId: wt.repoId,
      path: wt.path,
      branch: shortBranch(wt.branch),
      status: wt.status,
      boardStatus: wt.workspaceStatus,
      isMain: wt.isMainWorktree,
      parentId: wt.parentWorktreeId || null,
      unread: wt.unread,
      comment: wt.comment || '',
      lastActivityAt: wt.lastActivityAt,
      liveTerminals: wt.liveTerminalCount,
      pr: wt.linkedPR
        ? {
            number: wt.linkedPR.number,
            state: wt.linkedPR.state,
            title: wt.linkedPR.title,
            url: wt.linkedPR.url,
            checks: wt.linkedPR.checksStatus,
          }
        : null,
      links: (wt.linkedItems || []).map((item) => item.url).filter(Boolean),
      agentIds: [],
    };

    for (const agent of wt.agents || []) {
      const id = agent.orcaSessionId || agent.paneKey;
      if (agent.orcaSessionId) seenSessions.add(agent.orcaSessionId);
      const handle = agent.address?.startsWith('term_') ? agent.address : null;
      worktree.agentIds.push(id);
      agents.push({
        id,
        paneKey: agent.paneKey || null,
        sessionId: agent.orcaSessionId || null,
        kind: kindBySession.get(agent.orcaSessionId) || (handle ? 'terminal' : 'chat'),
        handle,
        agent: agent.agentType,
        state: agent.state,
        stateStartedAt: agent.stateStartedAt || agent.updatedAt,
        updatedAt: agent.updatedAt,
        title: agent.conversationName || agent.taskTitle || agent.displayName || clip(agent.prompt, 80) || '(untitled)',
        prompt: clip(agent.prompt, 2000),
        lastMessage: clip(agent.lastAssistantMessage, 2000),
        // Whole, for the agents whose session files are not read here; see lastMessageOf.
        fullMessage: isClaude(agent.agentType) ? null : agent.lastAssistantMessage || null,
        tool: agent.toolName || null,
        toolInput: clip(agent.toolInput, 300),
        interrupted: !!agent.interrupted,
        live: !!agent.hasLivePty || !handle,
        unread: !!agent.activity?.unread,
        wait: agent.agentWait || null,
        // Subagents and background commands this agent started.
        children: (agent.children || []).map((child) => ({
          id: child.id,
          kind: child.kind,
          name: child.description || child.name || child.kind,
          state: child.state,
          tool: child.operation?.toolName || null,
        })),
        isSubagent: !!agent.parentPaneKey,
        worktreeId: wt.worktreeId,
      });
    }
    return worktree;
  });

  // Agents that finished and went to sleep are no longer in `worktree ps`.
  for (const agent of list.agents) {
    if (seenSessions.has(agent.orcaSessionId)) continue;
    agents.push({
      id: agent.orcaSessionId,
      sessionId: agent.orcaSessionId,
      kind: agent.kind,
      handle: null,
      agent: agent.agent,
      state: agent.state,
      stateStartedAt: agent.updatedAt,
      updatedAt: agent.updatedAt,
      title: agent.title || '(untitled)',
      prompt: null,
      lastMessage: clip(agent.lastAssistantMessage, 2000),
      tool: null,
      toolInput: null,
      interrupted: false,
      live: false,
      unread: false,
      wait: null,
      children: [],
      isSubagent: false,
      worktreeId: agent.worktreeId,
    });
  }

  const resolve = await resolveAliases(repos.repos);
  const hosts = config().gitHosts || {};
  return {
    agents,
    worktrees,
    repos: repos.repos.map((repo) => {
      const { remote, alias, via, host, ssh, sshHost } = canonicalRemote(repo.gitRemoteIdentity, { hosts, resolve });
      return { id: repo.id, name: repo.displayName, path: repo.path, remote, alias, via: via || null, host, ssh, sshHost: sshHost || null };
    }),
  };
}

/**
 * Ends an agent's session: removes its tab from Orca, then stops the terminal
 * process itself. Closing only the tab can leave the process running unseen.
 */
export async function closeSession(handle) {
  let tabError = null;
  await orca(['terminal', 'close', '--terminal', handle, '--tab']).catch((error) => (tabError = error));
  const stopped = await orca(['terminal', 'close', '--terminal', handle]).then(() => true, () => false);
  if (tabError && !stopped) throw tabError;
}

// ---- which agent program (harness) and model does the work -------------------

/**
 * The harnesses Orca has installed, each with the models to suggest for it.
 * Any other model id can be typed; Orca passes it to the harness as it is.
 */
export async function harnesses() {
  const { agents } = await orca(['agent', 'installed']);
  const ids = agents.map((agent) => agent.id);
  return agents.map((agent) => ({ id: agent.id, name: agent.name, default: !!agent.default, models: modelsFor(agent.id, ids) }));
}

export const isClaude = (harness) => !harness || harness.startsWith('claude');

/**
 * Checks a harness and model choice from the page against what is installed.
 * No harness means Orca's default one; no model means the harness's own default.
 */
export function runnerFrom(choice, installed) {
  const fallback = (installed.find((item) => item.default) || installed[0] || { id: 'claude' }).id;
  const agent = choice?.agent || fallback;
  if (installed.length && !installed.some((item) => item.id === agent)) throw Object.assign(new Error(`Orca has no agent called "${agent}" installed`), { status: 400 });
  const model = String(choice?.model || '').trim();
  if (model && !/^[\w.:/@[\]-]{1,100}$/.test(model)) throw Object.assign(new Error('That model id has characters a model id cannot have'), { status: 400 });
  return { agent, model: model || null };
}

/** `orca agent launch` arguments for a terminal agent with the chosen harness and model. */
export function launchArgs(runner, selector, prompt) {
  return ['agent', 'launch', '--agent', runner?.agent || 'claude', ...(runner?.model ? ['--model', runner.model] : []), '--surface', 'terminal', '--worktree', selector, '--prompt', prompt];
}

/**
 * How a harness is told to use one of the skills in ~/.claude/skills. Claude
 * Code runs it as a slash command; the others are pointed at the file.
 */
export function skillPrompt(runner, name, args) {
  if (isClaude(runner?.agent)) return `/${name} ${args}`;
  return `Read the file ~/.claude/skills/${name}/SKILL.md and follow its instructions exactly, with these arguments: ${args}`;
}

/**
 * The last message of an opencode session, from opencode's own record of it.
 * The session is the newest one in that folder whose first prompt has the marker.
 */
async function lastMessageFromOpencode(cwd, marker, known) {
  const json = async (args) => {
    const result = await run(process.env.OPENCODE_BIN || 'opencode', args, { cwd, timeout: 30_000 });
    return result.code === 0 ? JSON.parse(result.stdout) : null;
  };
  const ids = known ? [known] : ((await json(['session', 'list', '--format', 'json', '-n', '20'])) || []).map((session) => session.id);
  for (const id of ids) {
    const session = await json(['session', 'export', id]);
    const messages = session?.messages || [];
    if (!messages.find((message) => message.type === 'user')?.text?.includes(marker)) continue;
    const said = messages
      .filter((message) => message.type === 'assistant')
      .map((message) => (message.content || []).filter((part) => part.type === 'text').map((part) => part.text).join(''))
      .filter((text) => text.trim());
    return { id, text: said.at(-1) || null };
  }
  return { id: null, text: null };
}

/**
 * The last message of an agent that is not Claude Code. opencode keeps its own
 * record; for the others Orca's transcript reader is tried, then the copy of the
 * last message Orca shows in its agent list.
 * @returns {Promise<{id: string|null, text: string|null}>} id: the harness's own session id, when known
 */
export async function lastMessageOf(agent, session) {
  if (agent.agent === 'opencode') {
    const found = await lastMessageFromOpencode(session.cwd, session.marker, session.harnessSession).catch(() => null);
    if (found?.text) return found;
  }
  try {
    const result = await orca(['agent', 'read', `orca_session_id:${agent.sessionId}`, '--limit', '5']);
    const text = (result.entries || []).filter((entry) => entry.role === 'assistant' && entry.text?.trim()).at(-1)?.text;
    if (text) return { id: null, text };
  } catch {
    /* Orca cannot read this harness's transcript */
  }
  return { id: null, text: agent.fullMessage || agent.lastMessage || null };
}
