// Thin wrapper over the Orca CLI. Everything the dashboard knows about agents
// comes from `orca ... --json`.
import { run } from './exec.mjs';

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

/** One snapshot of every workspace and agent on this Orca host. */
export async function snapshot() {
  const [ps, list, repos] = await Promise.all([
    orca(['worktree', 'ps', '--agent-wait']),
    orca(['agent', 'list']),
    orca(['repo', 'list']),
  ]);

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

  return {
    agents,
    worktrees,
    repos: repos.repos.map((repo) => ({
      id: repo.id,
      name: repo.displayName,
      path: repo.path,
      remote: repo.gitRemoteIdentity?.canonicalKey || null,
    })),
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
