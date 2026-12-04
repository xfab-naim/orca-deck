import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHOICES, FALLBACK, PATTERNS, STEPS, changeProblem, nextStage, patternOf, planProblem, resolvePattern, routerText } from '../lib/patterns.mjs';
import { Workflows } from '../lib/workflow.mjs';

const file = () => join(mkdtempSync(join(tmpdir(), 'deck-')), 'runs.json');

/** A Workflows with a stub world, and launch, tell, close and worktree creation recorded instead of run. */
function engine({ runs = [], room = { free: 6, memoryOk: true } } = {}) {
  const path = file();
  writeFileSync(path, JSON.stringify(runs));
  const flows = new Workflows(path, () => ({ agents: [], worktrees: [], repos: [] }), async () => {}, () => room);
  flows.calls = [];
  flows.launch = async (run, role, selector, prompt) => {
    flows.calls.push(['launch', role, selector, prompt]);
    run.agents[role] = `term-${role}`;
    run.sessions[role] = {};
    run.sentAt = Date.now();
  };
  flows.tell = async (run, role, text) => flows.calls.push(['tell', role, text]);
  flows.close = async (run, role) => {
    flows.calls.push(['close', role]);
    delete run.agents[role];
  };
  flows.createWorktree = async (run, name, branch) => ({ name, path: `/tmp/${name}`, selector: `sel-${name}`, branch });
  return flows;
}

const baseRun = (extra = {}) => ({ id: 'wf-1', task: 't', title: 'T', options: { agent: 'claude', askBeforePr: true }, stage: 'understand', agents: {}, sessions: {}, rounds: [], checklist: [], round: 0, bugs: [], log: [], pattern: FALLBACK, patternBy: 'user', worktree: { name: 'w', selector: 'sel-w', branch: 'feat/x' }, ...extra });

test('the pattern table has the four patterns with their names and steps', () => {
  assert.deepEqual(PATTERNS.map((pattern) => pattern.id), ['prompt-chaining', 'evaluator-optimizer', 'parallelization', 'orchestrator-workers']);
  assert.deepEqual(CHOICES.map((choice) => choice.name), ['Auto (Routing)', 'Prompt Chaining', 'Evaluator-Optimizer', 'Parallelization (best-of-N)', 'Orchestrator-Workers']);
  assert.deepEqual(patternOf('evaluator-optimizer').steps, ['understand', 'setup', 'build', 'selftest', 'manual', 'pr', 'review', 'fix', 'finish']);
  assert.ok(!patternOf('prompt-chaining').steps.includes('review'));
  assert.ok(patternOf('parallelization').steps.includes('judge'));
  assert.ok(patternOf('orchestrator-workers').steps.includes('integrate'));
  for (const pattern of PATTERNS) for (const step of pattern.steps) assert.ok(STEPS[step], `${pattern.id} step ${step} is known`);
  for (const id of ['parallelization', 'orchestrator-workers']) assert.ok(CHOICES.find((choice) => choice.id === id).cost, `${id} warns of its cost`);
});

test('stage transitions follow each pattern', () => {
  assert.equal(nextStage('prompt-chaining', { event: 'pr_opened' }), 'finish');
  assert.equal(nextStage('evaluator-optimizer', { event: 'pr_opened' }), 'review');
  assert.equal(nextStage('evaluator-optimizer', { event: 'set-up' }), 'build');
  assert.equal(nextStage('parallelization', { event: 'set-up' }), 'candidates');
  assert.equal(nextStage('parallelization', { event: 'all-built' }), 'judge');
  assert.equal(nextStage('parallelization', { event: 'judged' }), 'selftest');
  assert.equal(nextStage('orchestrator-workers', { event: 'set-up' }), 'plan');
  assert.equal(nextStage('orchestrator-workers', { event: 'planned' }), 'workers');
  assert.equal(nextStage('orchestrator-workers', { event: 'all-built' }), 'integrate');
  assert.equal(nextStage('orchestrator-workers', { event: 'integrated' }), 'selftest');
  assert.equal(nextStage('evaluator-optimizer', { event: 'fixed' }, { round: 1 }), 'review');
  assert.equal(nextStage('evaluator-optimizer', { event: 'fixed' }, { round: 3 }), 'finish');
  assert.equal(nextStage('prompt-chaining', { event: 'fixed' }, { round: 1 }), 'finish');
  assert.equal(nextStage('evaluator-optimizer', { event: 'review', bugs: [] }), 'finish');
});

test('Prompt Chaining goes from the draft PR to finishing with no bug hunt', async () => {
  const flows = engine({ runs: [baseRun({ stage: 'pr', pattern: 'prompt-chaining' })] });
  const run = flows.runs[0];
  await flows.handle(run, { event: 'pr_opened', url: 'https://x/pr/1' });
  assert.equal(run.stage, 'finish');
  assert.deepEqual(flows.calls.map((call) => call.slice(0, 2)), [['launch', 'finisher']]);
  assert.match(flows.calls[0][3], /no separate bug hunt/);
});

test('Evaluator-Optimizer opens the bug hunt after the draft PR, as before', async () => {
  const flows = engine({ runs: [baseRun({ stage: 'pr' })] });
  const run = flows.runs[0];
  await flows.handle(run, { event: 'pr_opened', url: 'https://x/pr/1' });
  assert.equal(run.stage, 'review');
  assert.equal(run.round, 1);
  assert.equal(flows.calls[0][1], 'reviewer');
});

test('Auto takes the pattern from the understood report, and falls back on an invalid one', async () => {
  const flows = engine({ runs: [baseRun({ pattern: null, patternBy: 'agent' }), baseRun({ id: 'wf-2', pattern: null, patternBy: 'agent' })] });
  flows.setUp = async () => {};
  const [picked, invalid] = flows.runs;
  await flows.handle(picked, { event: 'understood', title: 'T', branch: 'feat/x', spec: 's', pattern: 'prompt-chaining', patternReason: 'Small change.' });
  assert.equal(picked.pattern, 'prompt-chaining');
  assert.equal(picked.patternReason, 'Small change.');
  await flows.handle(invalid, { event: 'understood', title: 'T', branch: 'feat/x', spec: 's', pattern: 'tdd-loop' });
  assert.equal(invalid.pattern, 'evaluator-optimizer');
  assert.ok(invalid.log.some((entry) => /unknown pattern "tdd-loop", so the run follows Evaluator-Optimizer/.test(entry.text)));
  assert.deepEqual(resolvePattern(undefined), { id: FALLBACK, fallback: true });
});

test('the router prompt prefers Prompt Chaining, and a user-picked pattern is not asked for', async () => {
  assert.match(routerText(), /Prefer "prompt-chaining"/);
  const flows = engine();
  flows.repo = () => ({ repo: { id: 'r', name: 'r', remote: 'github.com/a/b' }, main: { selector: 'main' } });
  await flows.start({ task: 'Do it', pattern: 'evaluator-optimizer' });
  assert.doesNotMatch(flows.calls[0][3], /orchestration pattern/);
  await flows.start({ task: 'Do it' });
  assert.match(flows.calls[1][3], /orchestration pattern/);
  assert.equal(flows.runs[0].options.pattern, 'auto');
});

test('Orchestrator-Workers falls back to Evaluator-Optimizer on a single subtask or overlapping files', async () => {
  assert.equal(planProblem([{ files: ['a.js'] }]), 'the plan has a single subtask');
  assert.match(planProblem([{ files: ['lib/a.js'] }, { files: ['lib/'] }]), /both touch/);
  assert.equal(planProblem([{ files: ['lib/a.js'] }, { files: ['public/app.js'] }]), null);
  const flows = engine({ runs: [baseRun({ stage: 'plan', pattern: 'orchestrator-workers' })] });
  const run = flows.runs[0];
  await flows.handle(run, { event: 'planned', subtasks: [{ title: 'one', brief: 'b', files: ['x.js'] }] });
  assert.equal(run.pattern, 'evaluator-optimizer');
  assert.equal(run.stage, 'build');
  assert.match(run.log.at(-1).text, /continues as Evaluator-Optimizer/);
});

test('an Orchestrator-Workers fallback drops the reason the agent gave for Orchestrator-Workers', async () => {
  const flows = engine({ runs: [baseRun({ stage: 'plan', pattern: 'orchestrator-workers', patternBy: 'agent', patternReason: 'Splits cleanly.' })] });
  const run = flows.runs[0];
  await flows.handle(run, { event: 'planned', subtasks: [{ title: 'one', brief: 'b', files: ['x.js'] }] });
  assert.equal(run.pattern, 'evaluator-optimizer');
  assert.equal(run.patternReason, null);
});

test('Orchestrator-Workers runs workers in parallel, then integrates into the run branch', async () => {
  const flows = engine({ runs: [baseRun({ stage: 'plan', pattern: 'orchestrator-workers', worktreeName: 'w', branchWanted: 'feat/x' })] });
  const run = flows.runs[0];
  await flows.handle(run, { event: 'planned', subtasks: [{ title: 'api', brief: 'b', files: ['lib/a.js'] }, { title: 'ui', brief: 'b', files: ['public/app.js'] }] });
  assert.equal(run.stage, 'workers');
  assert.deepEqual(run.branches.map((branch) => [branch.role, branch.worktree.name]), [['worker-a', 'w-a'], ['worker-b', 'w-b']]);
  assert.equal(flows.atWork(run), 2);
  for (const branch of run.branches) flows.handleBranch(run, branch, { event: 'built', summary: 'done' });
  await flows.afterParallel(run);
  assert.equal(run.stage, 'integrate');
  await flows.handle(run, { event: 'integrated', summary: 'merged' });
  assert.equal(run.stage, 'selftest');
  assert.equal(run.agents.builder, 'term-integrator');
});

test('Parallelization judges candidates, the winner continues and the losers are logged', async () => {
  const flows = engine({ runs: [baseRun({ stage: 'candidates', pattern: 'parallelization', worktree: null, worktreeName: 'w', branchWanted: 'feat/x' })], room: { free: 2, memoryOk: true } });
  const run = flows.runs[0];
  await flows.startParallel(run);
  assert.equal(run.branches.length, 2);
  flows.handleBranch(run, run.branches[0], { event: 'built', summary: 'a' });
  flows.handleBranch(run, run.branches[1], { event: 'built', summary: 'b' });
  await flows.afterParallel(run);
  assert.equal(run.stage, 'judge');
  await flows.handle(run, { event: 'judged', winner: 'b', reason: 'simpler', failedTests: ['a'] });
  assert.equal(run.stage, 'selftest');
  assert.equal(run.worktree.name, 'w-b');
  assert.equal(run.agents.builder, 'term-builder-b');
  assert.ok(flows.calls.some((call) => call[0] === 'close' && call[1] === 'builder-a'));
  assert.match(run.log.at(-1).text, /Left in place: w-a/);
});

test('a judge that picks no built candidate is asked again with the valid keys, once per report', async () => {
  const flows = engine({ runs: [baseRun({ stage: 'judge', pattern: 'parallelization', branches: [{ key: 'a', role: 'builder-a', state: 'built', worktree: { name: 'w-a' } }, { key: 'b', role: 'builder-b', state: 'failed', worktree: { name: 'w-b' } }] })] });
  const run = flows.runs[0];
  await flows.handle(run, { event: 'judged', winner: 'z' });
  assert.equal(run.stage, 'judge');
  assert.equal(run.stuck, false);
  const told = flows.calls.filter((call) => call[0] === 'tell');
  assert.equal(told.length, 1);
  assert.equal(told[0][1], 'judge');
  assert.match(told[0][2], /one of: "a"\./);
  assert.equal(run.log.filter((entry) => /not a candidate/.test(entry.text)).length, 1);
});

test('a parallel step waits for free agent slots, and its agents count against the limit', async () => {
  const flows = engine({ runs: [baseRun({ stage: 'candidates', pattern: 'parallelization', worktreeName: 'w', branchWanted: 'feat/x' })], room: { free: 1, memoryOk: true } });
  const run = flows.runs[0];
  await flows.startParallel(run);
  assert.equal(run.branches, undefined);
  assert.equal(run.waiting, 'Waiting for 2 free agent slots.');
  assert.equal(flows.atWork(run), 0);
  flows.room = () => ({ free: 5, memoryOk: false });
  await flows.startParallel(run);
  assert.match(run.waiting, /memory/);
  flows.room = () => ({ free: 5, memoryOk: true });
  await flows.startParallel(run);
  assert.equal(run.branches.length, 3);
  assert.equal(flows.atWork(run), 3);
  assert.equal(flows.atWork(baseRun({ stage: 'manual' })), 0);
  assert.equal(flows.atWork(baseRun({ stage: 'judge' })), 1);
});

test('pattern changes are allowed where safe and refused elsewhere', async () => {
  assert.equal(changeProblem({ stage: 'questions', pattern: null }, 'parallelization'), null);
  assert.equal(changeProblem({ stage: 'build', pattern: 'prompt-chaining' }, 'evaluator-optimizer'), null);
  assert.match(changeProblem({ stage: 'build', pattern: 'evaluator-optimizer' }, 'parallelization'), /cannot change/);
  assert.match(changeProblem({ stage: 'selftest', pattern: 'parallelization' }, 'prompt-chaining'), /cannot change/);
  assert.match(changeProblem({ stage: 'done', pattern: 'prompt-chaining' }, 'evaluator-optimizer'), /ended/);

  const flows = engine({ runs: [baseRun({ stage: 'finish', pattern: 'prompt-chaining', pr: { url: 'u' } }), baseRun({ id: 'wf-2', stage: 'fix', round: 1, pr: { url: 'u' } })] });
  const [chained, looping] = flows.runs;
  await flows.changePattern({ id: 'wf-1', pattern: 'evaluator-optimizer' });
  assert.equal(chained.stage, 'review');
  assert.equal(chained.round, 1);
  await flows.changePattern({ id: 'wf-2', pattern: 'prompt-chaining' });
  assert.equal(looping.loopEnded, true);
  await flows.handle(looping, { event: 'fixed', summary: 's' });
  assert.equal(looping.stage, 'finish');
  assert.ok(looping.log.some((entry) => /changed to Prompt Chaining, so the bug hunt ends here/.test(entry.text)));
  assert.match(flows.calls.at(-1)[3], /ended the bug hunt early/);
  await assert.rejects(flows.changePattern({ id: 'wf-2', pattern: 'orchestrator-workers' }), /cannot change/);
});

test('Skip manual test is logged and goes on like a full tick, still asking before the PR', async () => {
  const flows = engine({ runs: [baseRun({ stage: 'manual', checklist: [{ text: 'a', done: false }], pr: null })] });
  const run = flows.runs[0];
  await flows.skipManual({ id: 'wf-1' });
  assert.equal(run.manualSkipped, true);
  assert.equal(run.stage, 'manual'); // "Ask me before the pull request is created" is on
  assert.match(run.log.at(-1).text, /skipped manual testing/);
  await flows.createPr({ id: 'wf-1' });
  assert.equal(run.stage, 'pr');
  assert.match(flows.calls.at(-1)[2], /skip manual testing/);

  const auto = engine({ runs: [baseRun({ stage: 'manual', options: { agent: 'claude', askBeforePr: false }, checklist: [{ text: 'a', done: false }] })] });
  await auto.skipManual({ id: 'wf-1' });
  assert.equal(auto.runs[0].stage, 'pr');
});

test('a skip does not carry over to the checklist that comes back after a problem is sent back', async () => {
  const flows = engine({ runs: [baseRun({ stage: 'manual', checklist: [{ text: 'a', done: false }], pr: null })] });
  const run = flows.runs[0];
  await flows.skipManual({ id: 'wf-1' });
  await flows.reportProblem({ id: 'wf-1', problem: 'broken' });
  assert.equal(run.manualSkipped, false);
  await flows.handle(run, { event: 'tested', checklist: ['new item'], answer: 'fixed', changed: true });
  assert.equal(run.stage, 'manual');
  await assert.rejects(flows.createPr({ id: 'wf-1' }), /Tick every checklist item/);
});

test('a run saved before patterns existed loads as Evaluator-Optimizer', () => {
  const old = baseRun();
  delete old.pattern;
  delete old.patternBy;
  const flows = engine({ runs: [old, baseRun({ id: 'wf-2', pattern: null, patternBy: 'agent' })] });
  assert.equal(flows.runs[0].pattern, 'evaluator-optimizer');
  assert.equal(flows.runs[1].pattern, null, 'an Auto run still being understood keeps no pattern');
  assert.deepEqual(flows.list()[0].steps.map((step) => step.id), patternOf('evaluator-optimizer').steps);
});
