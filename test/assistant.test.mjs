import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACTIONS, ask, boardText, carryOut, cleanAnswer, promptFor } from '../lib/assistant.mjs';

const board = {
  projects: [{ id: 'p1', name: 'shop', remote: 'github.com/acme/shop', default: true }, { id: 'p2', name: 'api', remote: 'github.com/acme/api' }],
  runs: [{ id: 'wf-1', title: 'Add dark mode', stage: 'manual', project: { name: 'shop' } }, { id: 'wf-2', title: 'Old one', stage: 'done' }],
  prs: [{ key: 'acme/shop#12', title: 'Fix cart', role: 'reviewer', status: 'review', fix: { ci: true, conflicts: false, comments: 0 } }],
  tickets: [{ key: 'SHOP-7', title: 'Login is slow', status: 'To Do' }],
  agents: [{ id: 'a1', title: 'builder', state: 'working' }],
};

test('the board text names each thing by the id a suggestion must use, and what needs the user', () => {
  const text = boardText(board);
  assert.match(text, /p1: shop \(github.com\/acme\/shop\) \[default\]/);
  assert.match(text, /wf-1: Add dark mode · manual · shop · waiting for the user to test it by hand/);
  assert.match(text, /Recently finished runs: wf-2/);
  assert.match(text, /acme\/shop#12: Fix cart · reviewer · review · needs fixing: ci/);
  assert.match(text, /SHOP-7: Login is slow/);
  const prompt = promptFor({ message: 'what needs me?', history: [{ role: 'user', text: 'hi' }], board });
  assert.match(prompt, /workflow\.start\(task: text, project: project\)/);
  assert.match(prompt, /User: hi/);
  assert.match(prompt, /The user says: what needs me\?$/);
});

test('cleanAnswer keeps only suggestions the dashboard can carry out', () => {
  const answer = cleanAnswer({
    reply: 'Here you go.',
    suggestions: [
      { type: 'workflow.start', args: { task: ' Make login fast ', project: 'nope' }, label: 'Start', why: 'w' },
      { type: 'pr.review', args: { key: 'acme/shop#99' }, label: 'made-up PR' },
      { type: 'shell.run', args: { cmd: 'rm -rf /' }, label: 'not allowed' },
      { type: 'workflow.createPr', args: { id: 'wf-1', extra: 'dropped' }, label: 'Open PR' },
      { type: 'workflow.cancel', args: { id: 'wf-1' }, label: 'Cancel', now: true },
      { type: 'workflow.startFromTicket', args: { key: 'SHOP-7', project: 'p2' }, label: 'Ticket' },
      { type: 'ui.showRun', args: { id: 'wf-1' }, label: 'fifth that fits' },
    ],
  }, board);
  assert.equal(answer.reply, 'Here you go.');
  assert.deepEqual(answer.suggestions.map((item) => item.type), ['workflow.start', 'workflow.createPr', 'workflow.cancel', 'workflow.startFromTicket']);
  assert.deepEqual(answer.suggestions[0].args, { task: 'Make login fast', project: 'p1' }, 'an unknown project falls back to the default');
  assert.deepEqual(answer.suggestions[1].args, { id: 'wf-1' }, 'arguments the action does not take are dropped');
  assert.equal(answer.suggestions[2].confirm, true, 'cancelling asks first');
  assert.equal(answer.suggestions[2].now, false, 'even when the model says now');
  assert.equal(answer.suggestions[3].args.project, 'p2');
  assert.match(cleanAnswer({ suggestions: [] }, board).reply, /could not work out/);
  for (const action of Object.values(ACTIONS)) assert.ok(action.about && action.args);
});

test('ask runs Claude Code with no tools and reads its structured answer', async () => {
  let seen;
  const exec = async (cmd, args) => {
    seen = { cmd, args };
    return { ok: true, stdout: JSON.stringify({ is_error: false, result: '', structured_output: { reply: 'Review it.', suggestions: [{ type: 'pr.review', args: { key: 'acme/shop#12' }, label: 'Review #12' }] } }), stderr: '' };
  };
  const answer = await ask({ message: 'review the cart PR', board, exec });
  assert.equal(seen.cmd, 'claude');
  assert.equal(seen.args[seen.args.indexOf('--tools') + 1], '');
  assert.ok(seen.args.includes('--no-session-persistence'));
  assert.equal(answer.suggestions[0].args.key, 'acme/shop#12');
  await assert.rejects(ask({ message: '  ', board, exec }), /Say what you want/);
  await assert.rejects(ask({ message: 'x', board, exec: async () => ({ ok: true, stdout: JSON.stringify({ is_error: true, result: 'Not logged in' }) }) }), /Not logged in/);
});

test('carryOut does what was asked for now, and leaves offers, confirms and page actions alone', async () => {
  const calls = [];
  const items = [
    { type: 'pr.review', args: { key: 'acme/shop#12' }, now: true },
    { type: 'workflow.start', args: { task: 't', project: 'p1' }, now: true },
    { type: 'pr.fix', args: { key: 'acme/shop#12' }, now: false },
    { type: 'workflow.cancel', args: { id: 'wf-1' }, now: true, confirm: true },
    { type: 'ui.showRun', args: { id: 'wf-1' }, now: true, ui: true },
  ];
  await carryOut(items, async (type, args) => {
    calls.push(type);
    if (type === 'workflow.start') return { id: 'wf-9', task: 't' };
    throw new Error('A review of this pull request is already running');
  });
  assert.deepEqual(calls, ['pr.review', 'workflow.start']);
  assert.equal(items[0].error, 'A review of this pull request is already running');
  assert.equal(items[0].done, undefined);
  assert.deepEqual(items[1].result, { id: 'wf-9' });
  assert.equal(items[1].done, true);
  assert.equal(items[2].done, undefined);
});

test('the board shows the review loop, open questions, manual tests and hidden PRs, and settings changes pass the checks', () => {
  const full = {
    ...board,
    runs: [...board.runs, { id: 'wf-3', title: 'Q run', stage: 'questions', rounds: [{ questions: ['Which page?', 'Dark too?', { text: 'Which formats?', multiple: true, options: [{ label: 'CSV', recommended: true }, { label: 'PDF', recommended: false }] }] }] }],
    discarded: ['acme/shop#3'],
    loop: { settings: { enabled: false, maxSessions: 2 }, defaults: { enabled: false, maxSessions: 2 }, queue: [{ key: 'acme/shop#12', kind: 'review' }] },
  };
  const text = boardText(full);
  assert.match(text, /Review loop: off/);
  assert.match(text, /question 2: Dark too\?\n/);
  assert.match(text, /question 3: Which formats\? options: CSV \(recommended\); PDF\n/);
  assert.match(text, /Hidden \(discarded\) pull requests: acme\/shop#3/);
  const answer = cleanAnswer({ reply: 'ok', suggestions: [
    { type: 'reviewLoop.save', args: { settings: { enabled: true } }, label: 'On', now: true },
    { type: 'reviewLoop.save', args: { settings: 'on' }, label: 'bad' },
    { type: 'workflow.answer', args: { id: 'wf-3', answers: ['Home', ''] }, label: 'Answer', now: true },
    { type: 'pr.restore', args: { key: 'acme/shop#3' }, label: 'Restore', now: true },
    { type: 'project.save', args: { remote: 'github.com/acme/shop', settings: { tests: 'npm test' } }, label: 'Tests', now: true },
  ] }, full);
  assert.deepEqual(answer.suggestions.map((item) => item.label), ['On', 'Answer', 'Restore', 'Tests']);
  assert.deepEqual(answer.suggestions[1].args.answers, ['Home', '']);
});

test('agents show who started them and what they last said, and messages to them need text', () => {
  const withAgents = { ...board, agents: [
    { id: 'a1', title: 'review-pr', state: 'done', handle: 'term_1', owner: 'review of acme/shop#12, started by the review loop', lastMessage: 'Posted 3 comments.' },
    { id: 'a2', title: 'chat', state: 'working', handle: null },
  ] };
  const text = boardText(withAgents);
  assert.match(text, /a1: review-pr · done · review of acme\/shop#12, started by the review loop/);
  assert.match(text, /last said: Posted 3 comments\./);
  assert.match(text, /a2: chat · working · no terminal/);
  assert.ok(text.indexOf('a2:') < text.indexOf('a1:'), 'agents at work come first');
  const answer = cleanAnswer({ reply: 'ok', suggestions: [
    { type: 'agent.message', args: { id: 'a1', text: 'Use the caveman skill.' }, label: 'Tell', now: true },
    { type: 'agent.message', args: { id: 'a1', text: '  ' }, label: 'empty' },
    { type: 'workflow.message', args: { id: 'wf-1', text: 'Run the tests again.' }, label: 'Tell run', now: true },
  ] }, withAgents);
  assert.deepEqual(answer.suggestions.map((item) => item.label), ['Tell', 'Tell run']);
});
