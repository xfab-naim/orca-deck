// The Worktrees view: every project's worktrees as a tree, each with its state, its workflow run and its agents.
// Pure data, no DOM; app.js draws it and test/worktree-tree.test.mjs tests it.

import { runNeedsMe } from './needs-me.js';
import { TB_WORDS } from './task-board.js';

const OVER = ['done', 'cancelled'];
const waits = (agent) => agent.state === 'blocked' || agent.state === 'waiting' || !!agent.wait;

/** One node's own state (not its children's): [state, words]. States: attn, bad, working, idle, good, quiet. */
function stateOf({ worktree, run, agents }) {
  const working = agents.some((agent) => agent.state === 'working');
  const words = run && (run.stage === 'parent' ? 'Split into pieces' : TB_WORDS[run.stage] || run.stage);
  if (run?.stage === 'failed') return ['bad', 'Failed'];
  const live = run && !OVER.includes(run.stage);
  if (agents.some(waits)) return ['attn', 'An agent needs you'];
  if (live && run.held) return ['attn', run.held.paused ? 'Paused' : 'Stopped at a limit'];
  if (live && run.stuck) return ['attn', 'Agent stopped without finishing'];
  if (live && run.orchestrator?.requests?.length) return ['attn', 'The orchestrator asks you'];
  if (live && runNeedsMe(run)) return ['attn', words];
  if (working) return ['working', live && run.stage !== 'parent' ? words : 'Working'];
  if (live && run.stage === 'merge') return ['good', words];
  if (live) return ['idle', words];
  const pr = String(run?.pr?.state || worktree?.pr?.state || '').toLowerCase();
  if (pr === 'merged') return [agents.length ? 'idle' : 'quiet', 'Merged'];
  if (agents.length) return ['idle', 'Agent idle'];
  if (pr === 'open' || pr === 'draft') return ['good', pr === 'draft' ? 'Draft pull request' : 'Pull request open'];
  if (pr === 'closed') return ['quiet', 'Pull request closed'];
  return ['quiet', run?.stage === 'cancelled' ? 'Cancelled' : 'Nothing running'];
}

/** The pull request of a node: { number, url, state, checks }, or null. Lower-case state and checks. */
function prOf({ worktree, run }) {
  const own = worktree?.pr;
  const url = run?.pr?.url || own?.url;
  if (!url) return null;
  return { url, number: own?.number || Number(String(url).split('/').pop()) || null, state: String(run?.pr?.state || own?.state || 'open').toLowerCase(), checks: String(own?.checks || '').toLowerCase() || null };
}

/**
 * The tree: [{ id, name, nodes, hidden, total }], one entry per project, those with something going on first.
 * A node is { id, name, branch, worktree, run, agents, state, words, pr, children, inside }; `inside` counts
 * the nodes under it, and how many of them need the user or are working.
 * Worktrees sit under the worktree Orca says they were made from, or under their task's when Orca does not say.
 * A run without a worktree yet (still being planned, or a piece in line) is a node of its own, with worktree null.
 * With `all` off, a worktree and all those under it are left out when nothing is going on in any of them.
 */
export function buildTree({ worktrees = [], agents = [], runs = [], repos = [], all = false }) {
  const byPath = new Map(worktrees.map((worktree) => [worktree.path, worktree]));
  // A worktree used by two runs shows the one still going, or else the newest.
  const runAt = new Map();
  const placed = new Map(); // run id -> node id
  for (const run of runs) {
    const worktree = byPath.get((run.worktree || run.home)?.path);
    if (!worktree) continue;
    placed.set(run.id, worktree.id);
    const other = runAt.get(worktree.id);
    const rank = (item) => [OVER.includes(item.stage) ? 0 : 1, item.createdAt || 0];
    if (!other || rank(run)[0] > rank(other)[0] || (rank(run)[0] === rank(other)[0] && rank(run)[1] > rank(other)[1])) runAt.set(worktree.id, run);
  }
  const nodes = new Map();
  const roles = new Map();
  for (const run of runs) for (const [role, handle] of Object.entries(run.agents || {})) roles.set(handle, role);
  for (const worktree of worktrees) {
    const run = runAt.get(worktree.id) || null;
    const own = agents.filter((agent) => agent.worktreeId === worktree.id && agent.live && !agent.isSubagent).map((agent) => ({ ...agent, role: (agent.handle && roles.get(agent.handle)) || null }));
    own.sort((a, b) => (b.role === 'orchestrator') - (a.role === 'orchestrator') || (b.state === 'working') - (a.state === 'working') || (b.stateStartedAt || 0) - (a.stateStartedAt || 0));
    nodes.set(worktree.id, { id: worktree.id, name: worktree.name, branch: worktree.branch, repoId: worktree.repoId, isMain: !!worktree.isMain, at: worktree.lastActivityAt || 0, worktree, run, agents: own, children: [], under: worktree.parentId || null });
  }
  // Runs without a worktree yet.
  for (const run of runs) {
    if (placed.has(run.id) || OVER.includes(run.stage)) continue;
    const id = `run:${run.id}`;
    placed.set(run.id, id);
    nodes.set(id, { id, name: run.title, branch: null, repoId: run.project?.id || null, isMain: false, at: run.updatedAt || run.createdAt || 0, worktree: null, run, agents: [], children: [], under: null });
  }
  for (const node of nodes.values()) {
    if (!nodes.has(node.under)) node.under = null;
    if (!node.under && node.run?.parent) node.under = placed.get(node.run.parent.id) || null;
    if (node.under === node.id) node.under = null;
  }
  // A loop of parents would hide its members; cut it.
  for (const node of nodes.values()) {
    const seen = new Set([node.id]);
    for (let up = node; up?.under; up = nodes.get(up.under)) {
      if (seen.has(up.under)) {
        up.under = null;
        break;
      }
      seen.add(up.under);
    }
  }
  for (const node of nodes.values()) {
    [node.state, node.words] = stateOf(node);
    node.pr = prOf(node);
    if (node.under) nodes.get(node.under).children.push(node);
  }

  const order = (a, b) => b.isMain - a.isMain || (a.run?.parent && b.run?.parent && a.run.parent.id === b.run.parent.id ? a.run.parent.index - b.run.parent.index : b.at - a.at);
  const walk = (node) => {
    node.children.sort(order).forEach(walk);
    node.inside = { total: 0, attn: 0, working: 0, going: 0 };
    for (const child of node.children) {
      node.inside.total += 1 + child.inside.total;
      node.inside.attn += ['attn', 'bad'].includes(child.state) + child.inside.attn;
      node.inside.working += (child.state === 'working') + child.inside.working;
      node.inside.going += (child.state !== 'quiet') + child.inside.going;
    }
  };

  const names = new Map(repos.map((repo) => [repo.id, repo.name]));
  const groups = new Map();
  for (const node of nodes.values()) {
    if (node.under) continue;
    const key = node.repoId || 'other';
    if (!groups.has(key)) groups.set(key, { id: key, name: names.get(node.repoId) || node.worktree?.repo || node.run?.project?.name || 'Other', nodes: [], hidden: 0, total: 0 });
    const group = groups.get(key);
    walk(node);
    const size = 1 + node.inside.total;
    group.total += size;
    if (all || node.state !== 'quiet' || node.inside.going) group.nodes.push(node);
    else group.hidden += size;
  }
  const rank = (group) => Math.max(0, ...group.nodes.map((node) => (node.state === 'attn' || node.state === 'bad' || node.inside.attn ? 3 : node.state === 'working' || node.inside.working ? 2 : 1)));
  return [...groups.values()].map((group) => ({ ...group, nodes: group.nodes.sort(order) })).sort((a, b) => rank(b) - rank(a) || a.name.localeCompare(b.name));
}
