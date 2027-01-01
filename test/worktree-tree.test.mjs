import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildTree } from '../public/worktree-tree.js';

const repos = [{ id: 'r1', name: 'shop' }, { id: 'r2', name: 'docs' }];
const tree = (name, more = {}) => ({ id: name, name, path: `/w/${name}`, branch: name, repoId: 'r1', repo: 'shop', lastActivityAt: 1, parentId: null, ...more });
const agent = (id, worktreeId, more = {}) => ({ id, handle: `term_${id}`, worktreeId, state: 'done', live: true, stateStartedAt: 1, ...more });

test('pieces sit under their task, in order, with the piece that has no worktree yet', () => {
  const runs = [
    { id: 'wf-a', title: 'Cart', stage: 'parent', home: { path: '/w/cart' }, project: { id: 'r1' }, agents: { orchestrator: 'term_o' } },
    { id: 'wf-a-p2', title: 'Two', stage: 'manual', parent: { id: 'wf-a', index: 2 }, worktree: { path: '/w/two' }, agents: {} },
    { id: 'wf-a-p1', title: 'One', stage: 'build', parent: { id: 'wf-a', index: 1 }, worktree: { path: '/w/one' }, agents: { builder: 'term_b' } },
    { id: 'wf-a-p3', title: 'Three', stage: 'waiting', parent: { id: 'wf-a', index: 3 }, project: { id: 'r1' }, agents: {} },
  ];
  // "one" is linked by Orca, "two" only by its run.
  const worktrees = [tree('cart'), tree('two'), tree('one', { parentId: 'cart' })];
  const [group] = buildTree({ worktrees, runs, repos, agents: [agent('o', 'cart'), agent('b', 'one', { state: 'working' })] });
  assert.equal(group.nodes.length, 1);
  const [cart] = group.nodes;
  assert.deepEqual(cart.children.map((node) => [node.name, node.state]), [['one', 'working'], ['two', 'attn'], ['Three', 'idle']]);
  assert.equal(cart.children[2].worktree, null);
  assert.equal(cart.agents[0].role, 'orchestrator');
  assert.deepEqual([cart.inside.total, cart.inside.attn, cart.inside.working], [3, 1, 1]);
});

test('quiet worktrees are left out and counted, unless asked for; a family with something going on is whole', () => {
  const worktrees = [tree('old'), tree('busy'), tree('kid', { parentId: 'busy', pr: { number: 3, state: 'merged', url: 'https://github.com/acme/shop/pull/3' } }), tree('other', { repoId: 'r2', repo: 'docs' })];
  const agents = [agent('a', 'busy', { state: 'working' })];
  const groups = buildTree({ worktrees, agents, repos });
  assert.deepEqual(groups.map((group) => [group.name, group.nodes.length, group.hidden, group.total]), [['shop', 1, 1, 3], ['docs', 0, 1, 1]]);
  assert.equal(groups[0].nodes[0].children[0].pr.state, 'merged');
  assert.equal(buildTree({ worktrees, agents, repos, all: true })[0].nodes.length, 2);
});

test('a worktree of two runs shows the one still going; parents in a loop still show', () => {
  const runs = [{ id: 'new', stage: 'cancelled', createdAt: 9, worktree: { path: '/w/a' } }, { id: 'live', stage: 'review', createdAt: 1, worktree: { path: '/w/a' } }];
  const [group] = buildTree({ worktrees: [tree('a', { parentId: 'b' }), tree('b', { parentId: 'a' })], runs, repos, all: true });
  const names = [];
  const walk = (node) => (names.push(node.name), node.children.forEach(walk));
  group.nodes.forEach(walk);
  assert.deepEqual(names.sort(), ['a', 'b']);
  assert.equal([group.nodes[0], ...group.nodes[0].children].find((node) => node.name === 'a').run.id, 'live');
});

test('what needs the user wins over what works', () => {
  const state = (run, agents = []) => buildTree({ worktrees: [tree('a')], runs: run ? [{ id: 'x', worktree: { path: '/w/a' }, agents: {}, ...run }] : [], repos, agents, all: true })[0].nodes[0].state;
  assert.equal(state({ stage: 'build' }, [agent('1', 'a', { state: 'working' }), agent('2', 'a', { state: 'blocked' })]), 'attn');
  assert.equal(state({ stage: 'failed' }), 'bad');
  assert.equal(state({ stage: 'build', stuck: true }), 'attn');
  assert.equal(state({ stage: 'done', pr: { state: 'MERGED', url: 'x/1' } }), 'quiet');
  assert.equal(state(null, [agent('1', 'a')]), 'idle');
  assert.equal(state(null, [agent('1', 'a', { live: false })]), 'quiet');
});
