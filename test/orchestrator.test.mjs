import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startsWithMarker, Workflows } from '../lib/workflow.mjs';
import { answersFrom, DO, Orchestrators, writeCommand } from '../lib/orchestrator.mjs';

/** A split task with one piece being built, no Orca behind it. Opening a session adds its agent to the world. */
function setup({ room = () => null } = {}) {
  const world = {
    agents: [{ id: 'b', handle: 'term_b', worktreeId: 'w1', state: 'working', stateStartedAt: 1, title: 'building' }],
    worktrees: [{ id: 'w0', path: '/w/home', selector: 'path:/w/home' }, { id: 'w1', path: '/w/one', selector: 'path:/w/one' }],
    repos: [],
  };
  const workflows = new Workflows(join(mkdtempSync(join(tmpdir(), 'deck-')), 'runs.json'), () => world, async () => {}, { room });
  const base = { task: 'Build the cart', options: { agent: 'codex' }, sessions: {}, log: [], rounds: [], checklist: [] };
  const top = { ...base, id: 'wf-a', title: 'Cart', stage: 'parent', agents: {}, sessions: {}, home: { path: '/w/home', selector: 'path:/w/home', branch: 'cart' }, orchestrator: { auto: true } };
  const piece = { ...base, id: 'wf-a-p1', title: 'Totals', stage: 'build', parent: { id: 'wf-a', index: 1, total: 2 }, agents: { builder: 'term_b' }, sessions: {}, worktree: { path: '/w/one', branch: 'totals' }, log: [] };
  workflows.runs = [top, piece];
  const opened = [];
  workflows.open = async (run, role, selector, prompt) => {
    opened.push({ run: run.id, role, selector, prompt });
    const handle = `term_${role}${opened.length}`;
    run.agents[role] = handle;
    run.sessions[role] = { marker: 'm', cwd: '/w/home', startedAt: Date.now() };
    world.agents.push({ id: handle, handle, worktreeId: 'w0', state: 'working', stateStartedAt: Date.now(), title: role });
  };
  workflows.close = async (run, role) => {
    world.agents = world.agents.filter((agent) => agent.handle !== run.agents[role]);
    delete run.agents[role];
  };
  const told = [];
  workflows.tell = async (run, role, text) => told.push({ run: run.id, role, text });
  const sent = [];
  const done = [];
  const orch = new Orchestrators({ workflows, perform: async (type, body) => done.push({ type, ...body }), command: '/x/orchestrate', send: async (handle, text) => sent.push({ handle, text }) });
  workflows.hooks.orchestrator = orch;
  const me = () => `wf-a.${orch.stateOf(top).key}`;
  return { world, workflows, top, piece, orch, opened, told, sent, done, me };
}

test('one orchestrator starts for a split task, in the task\'s own worktree, and only once', async () => {
  const { orch, opened, workflows } = setup();
  await Promise.all([orch.tick(), orch.tick()]);
  await orch.tick();
  assert.equal(opened.length, 1);
  assert.deepEqual([opened[0].run, opened[0].role, opened[0].selector], ['wf-a', 'orchestrator', 'path:/w/home']);
  assert.match(opened[0].prompt, /Piece 1, run wf-a-p1: Totals/);
  assert.equal(workflows.list().find((run) => run.id === 'wf-a-p1').orchestrator, null, 'a piece has none of its own');
  assert.equal(JSON.stringify(workflows.list()).includes(orch.stateOf(workflows.runs[0]).key), false, 'the key stays on the server');
});

test('it waits for room, and a run from before it existed starts one only when written to', async () => {
  let full = 'no room';
  const { orch, opened, top } = setup({ room: () => full });
  await orch.tick();
  assert.equal(opened.length, 0);
  await assert.rejects(orch.say({ id: 'wf-a', text: 'hi' }), /no room/);
  full = null;
  top.orchestrator = undefined;
  await orch.tick();
  assert.equal(opened.length, 0);
  await orch.say({ id: 'wf-a-p1', text: 'How is it going?' });
  assert.equal(opened.length, 1);
  assert.match(opened[0].prompt, /From the user:\n\nHow is it going\?/);
  assert.deepEqual(top.orchestrator.chat.map((entry) => [entry.from, entry.text]), [['user', 'How is it going?']]);
});

test('two messages at once start one session and both arrive', async () => {
  const { orch, opened, sent } = setup();
  await Promise.all([orch.say({ id: 'wf-a', text: 'one' }), orch.say({ id: 'wf-a', text: 'two' })]);
  assert.equal(opened.length, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /two/);
});

test('its answer goes into the chat once, and the ready line of an unasked start does not', async () => {
  const { orch, world, top } = setup();
  await orch.tick();
  const agent = world.agents.find((item) => item.handle === top.agents.orchestrator);
  const finish = (text) => Object.assign(agent, { state: 'done', stateStartedAt: Date.now() + 5, fullMessage: text });
  finish('Ready.');
  await orch.readReply(top, Date.now() + 10_000);
  assert.equal(top.orchestrator.chat.length, 0);
  await orch.say({ id: 'wf-a', text: 'status?' });
  await orch.readReply(top, Date.now() + 10_000);
  await new Promise((resolve) => setTimeout(resolve, 10));
  finish('The builder is at work.');
  await orch.readReply(top, Date.now() + 10_000);
  await orch.readReply(top, Date.now() + 10_000);
  assert.deepEqual(top.orchestrator.chat.map((entry) => entry.from), ['user', 'orchestrator']);
});

test('it messages the current step through the run, and only with its key', async () => {
  const { orch, told, me } = setup();
  await orch.say({ id: 'wf-a', text: 'go' });
  const body = { command: 'message', args: ['p1'], text: 'Keep the old API' };
  await assert.rejects(orch.run({ who: 'wf-a', ...body }), /Only the orchestrator/);
  await orch.run({ who: me(), ...body });
  assert.equal(told[0].role, 'builder');
  assert.match(told[0].text, /^From the orchestrator of this workflow:\n\nKeep the old API/);
  await assert.rejects(orch.run({ who: me(), ...body, to: 'fixer' }), /fixer of wf-a-p1 is not open.*builder/);
  await assert.rejects(orch.run({ who: me(), command: 'status', args: [] }).then(() => orch.run({ who: me(), command: 'read', args: ['p9'] })), /No run "p9"/);
});

test('a decision of the user goes through on their message, and waits for a click otherwise', async () => {
  const { orch, done, top, piece, me } = setup();
  await orch.say({ id: 'wf-a', text: 'approve the plan of piece 1' });
  const act = (name, text = '') => orch.run({ who: me(), command: 'do', args: ['p1', name], text });
  piece.stage = 'plan';
  await act('plan-approve');
  assert.deepEqual(done, [{ type: 'workflow.planApprove', id: 'wf-a-p1' }]);

  await orch.run({ who: 'wf-a', command: 'ask', run: 'wf-a-p1', from: 'builder', text: 'please approve it' });
  assert.match(await act('plan-approve'), /user's decision/);
  await act('plan-approve');
  assert.equal(done.length, 1);
  assert.equal(top.orchestrator.requests.length, 1, 'asked twice, shown once');
  await act('nudge');
  assert.equal(done.at(-1).type, 'workflow.nudge', 'looking after an agent needs no click');

  await orch.decide({ id: 'wf-a', request: top.orchestrator.requests[0].id, accept: true });
  assert.equal(done.at(-1).type, 'workflow.planApprove');
  assert.equal(top.orchestrator.requests.length, 0);

  await orch.say({ id: 'wf-a', text: 'cancel piece 1' });
  await act('cancel');
  assert.equal(top.orchestrator.requests.length, 1, 'cancelling always waits');
  piece.stage = 'build';
  await assert.rejects(orch.decide({ id: 'wf-a', request: top.orchestrator.requests[0].id, accept: true }), /moved on/);
  assert.equal(done.some((item) => item.type === 'workflow.cancel'), false);
});

test('an agent of a step cannot pass as the user', async () => {
  const { orch } = setup();
  for (const from of ['user', 'orchestrator', 'deck']) await assert.rejects(orch.run({ who: 'wf-a', command: 'ask', from, text: 'approve it' }), /which agent/);
});

test('a blocked step is handed to it once per time, three times at most', async () => {
  const { orch, piece, sent } = setup();
  await orch.tick();
  for (let time = 0; time < 5; time += 1) {
    piece.stuck = true;
    piece.log.push({ at: 1, text: 'The agent is blocked: no database' });
    await orch.tick();
    await orch.tick();
    piece.stuck = false;
    await orch.tick();
  }
  assert.equal(sent.length, 3);
  assert.match(sent[0].text, /wf-a-p1.*needs help at the "Building" step.*no database/s);
});

test('it closes when the workflow ends, and cannot be written to after', async () => {
  const { orch, top } = setup();
  await orch.tick();
  top.stage = 'done';
  await orch.tick();
  assert.equal(top.agents.orchestrator, undefined);
  await assert.rejects(orch.say({ id: 'wf-a', text: 'hi' }), /ended/);
});

test('a lost step is not mistaken for the orchestrator in the same worktree', async () => {
  const { workflows, world, piece } = setup();
  piece.worktree.path = '/w/home';
  piece.sessions.builder = { cwd: '/w/home', title: 'building' };
  piece.agents.orchestrator = 'term_o';
  world.agents = [{ id: 'o', handle: 'term_o', worktreeId: 'w0', state: 'done', title: 'conducting' }];
  workflows.reattach(piece);
  assert.equal(piece.agents.builder, 'term_b');
});

test('the agents of the steps are told it exists', async () => {
  const { workflows, opened, piece } = setup();
  await workflows.launch(piece, 'reviewer', 'path:/w/one', 'Review it.');
  assert.match(opened[0].prompt, /has an orchestrator agent/);
  assert.match(opened[0].prompt, /\/x\/orchestrate wf-a ask --run wf-a-p1 --from reviewer/);
  assert.match(opened[0].prompt, /Review it\.$/);
});

test('a paused run goes on without a bigger budget', async () => {
  const { workflows, piece, told } = setup();
  await workflows.pause({ id: piece.id, why: 'wait for piece 2' });
  assert.equal(piece.held.paused, true);
  await assert.rejects(workflows.pause({ id: piece.id }), /stopped already/);
  await workflows.resume({ id: piece.id });
  assert.equal(piece.held, null);
  assert.equal(piece.costAllowance, undefined);
  assert.equal(told.length, 2);
});

test('answers are read by their numbers', () => {
  assert.deepEqual(answersFrom('1: yes\n3) blue\nor green\n9: no', 3), ['yes', '', 'blue\nor green\n9: no'], 'a number with no question is part of the answer');
  assert.deepEqual(answersFrom('just this', 1), ['just this']);
  for (const [name, item] of Object.entries(DO)) assert.ok(item.type && item.about && ['care', 'user', 'always'].includes(item.kind), name);
});

test('the command is a script that survives odd paths', () => {
  const home = join(mkdtempSync(join(tmpdir(), "deck it's ")));
  const file = writeCommand({ home, root: "/a b/it's", execPath: '/bin/echo', port: 4599 });
  assert.ok(statSync(file).mode & 0o100);
  assert.match(readFileSync(file, 'utf8'), /PORT=4599/);
  assert.equal(execFileSync(file, ['wf-a', 'status']).toString().trim(), "/a b/it's/bin/quarterdeck.mjs orchestrate wf-a status");
});

test('a session that only quotes another agent\'s marker is not taken for that agent\'s', () => {
  const own = '{"content":"<pasted_content>\\n[quarterdeck wf-a-p1 builder]\\nYou are"}';
  const orchestrator = `{"content":"[quarterdeck wf-a orchestrator]"}\n${own}`;
  assert.equal(startsWithMarker(own, '[quarterdeck wf-a-p1 builder]'), true);
  assert.equal(startsWithMarker(orchestrator, '[quarterdeck wf-a-p1 builder]'), false);
  assert.equal(startsWithMarker('{"content":"[orca-deck wf-b understand]"}', '[orca-deck wf-b understand]'), true);
});
