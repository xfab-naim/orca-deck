import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanPlan, MAX_NITS, MAX_ROUNDS, needsReapproval, normalizeQuestion, parseNumstat, planText, PROMPTS, questionText, riskTier, sensitiveMatchers, sortFindings, weakenedFiles, Workflows } from '../lib/workflow.mjs';

/** An engine with no Orca, GitHub or git behind it: agents and messages are only recorded, git answers what the test says. */
function engine({ git = {}, statuses = [], settings = {} } = {}) {
  const runs = new Workflows(join(mkdtempSync(join(tmpdir(), 'deck-')), 'runs.json'), () => ({ agents: [], worktrees: [] }), async () => {}, {
    prStatus: async () => statuses.shift() ?? null,
    git: async (_cwd, args) => {
      const answer = git[args[0]];
      return typeof answer === 'function' ? answer(args) : answer ?? { ok: false, stdout: '' };
    },
    projects: { get: () => settings, defaultRemote: () => null },
  });
  runs.launched = [];
  runs.told = [];
  runs.launch = async (run, role, _selector, prompt) => {
    runs.launched.push({ role, prompt });
    run.agents[role] = `term_${runs.launched.length}`;
  };
  runs.tell = async (run, role, text) => runs.told.push({ role, text });
  runs.close = async (run, role) => delete run.agents[role];
  return runs;
}

const baseRun = (more = {}) => ({ id: 'wf-s', title: 'task', task: 't', spec: 'the spec', stage: 'understand', options: {}, agents: { understand: 'term_u' }, sessions: {}, rounds: [], log: [], round: 0, bugs: [], checklist: [], ...more });
const built = (more = {}) => baseRun({ stage: 'build', agents: { builder: 'term_b' }, worktree: { path: '/w', selector: 'path:/w', branch: 'fix/x' }, ...more });
const inReview = (more = {}) => baseRun({ stage: 'review', round: 1, agents: { reviewer: 'term_r' }, worktree: { path: '/w', selector: 'path:/w', branch: 'feat/x' }, pr: { url: 'https://github.com/acme/shop/pull/7' }, ...more });

test('cleanPlan keeps the four lists, trims them, and is null when the agent wrote nothing', () => {
  assert.equal(cleanPlan(null), null);
  assert.equal(cleanPlan({ files: [], steps: ['  '] }), null);
  const plan = cleanPlan({ files: ['lib/a.js: adds b', ''], steps: 'one step', risks: [], proof: ['npm test passes'] });
  assert.deepEqual(plan, { files: ['lib/a.js: adds b'], steps: ['one step'], risks: [], proof: ['npm test passes'] });
  assert.match(planText(plan), /Files:\n- lib\/a\.js: adds b\n\nSteps:\n- one step\n\nHow it will be proven:\n- npm test passes/);
  assert.equal(planText(null), '(no plan)');
});

test('sortFindings: no severity counts as important, nits are capped, pre-existing ones are kept apart', () => {
  const nits = Array.from({ length: MAX_NITS + 3 }, (_, index) => ({ title: `nit ${index}`, severity: 'nit' }));
  const sorted = sortFindings([{ title: 'crash', detail: 'x' }, { title: 'old bug', severity: 'pre-existing' }, { title: 'older', severity: 'Pre_Existing' }, ...nits, null, { severity: 'nit' }]);
  assert.deepEqual(sorted.important.map((item) => item.title), ['crash']);
  assert.equal(sorted.nits.length, MAX_NITS);
  assert.deepEqual(sorted.preExisting.map((item) => item.title), ['old bug', 'older']);
  assert.deepEqual(sortFindings('nonsense'), { important: [], nits: [], preExisting: [] });
});

test('riskTier: sensitive paths are high, size makes medium or high, small is low', () => {
  assert.equal(riskTier([{ path: 'lib/a.js', added: 10, deleted: 2 }]).tier, 'low');
  assert.equal(riskTier([{ path: 'lib/a.js', added: 250, deleted: 0 }]).tier, 'medium');
  assert.equal(riskTier([{ path: 'lib/a.js', added: 900, deleted: 0 }]).tier, 'high');
  assert.equal(riskTier(Array.from({ length: 9 }, (_, index) => ({ path: `f${index}.js`, added: 1, deleted: 0 }))).tier, 'medium');
  const ci = riskTier([{ path: '.github/workflows/ci.yml', added: 1, deleted: 0 }]);
  assert.equal(ci.tier, 'high');
  assert.match(ci.reasons[0], /touches \.github\/workflows\/ci\.yml/);
  assert.equal(riskTier([{ path: 'src/auth/login.ts', added: 1, deleted: 0 }]).tier, 'high');
  assert.equal(riskTier([{ path: 'src/author.ts', added: 1, deleted: 0 }]).tier, 'low', 'a word inside a name is not a sensitive folder');
  assert.equal(riskTier([{ path: 'infra/main.tf', added: 1, deleted: 0 }], 'infra/').tier, 'high', "the project's own paths count");
});

test('sensitiveMatchers: folders, * within a folder, ** across folders', () => {
  const [folder, deep, one] = sensitiveMatchers('infra/\n**/*.sql\nconfig/*.yml\n# a comment\n');
  assert.ok(folder.test('infra/a/b.tf') && !folder.test('lib/infra.js'));
  assert.ok(deep.test('a.sql') && deep.test('db/x/y.sql') && !deep.test('a.sqlite'));
  assert.ok(one.test('config/app.yml') && !one.test('config/deep/app.yml'));
  assert.equal(sensitiveMatchers('# only a comment').length, 0);
});

test('parseNumstat reads plain, binary and renamed files; weakenedFiles names test files with lines taken away', () => {
  assert.deepEqual(parseNumstat('3\t1\tlib/a.js\n-\t-\timg.png\n2\t0\tsrc/{old => new}/b.js\n'), [
    { path: 'lib/a.js', added: 3, deleted: 1 },
    { path: 'img.png', added: 1, deleted: 1 },
    { path: 'src/new/b.js', added: 2, deleted: 0 },
  ]);
  assert.deepEqual(weakenedFiles('5\t0\ttest/a.test.js\n1\t1\ttest/b.test.js'), ['test/b.test.js']);
  assert.deepEqual(weakenedFiles(''), []);
});

test('needsReapproval: only an approval older than an agent push', () => {
  assert.equal(needsReapproval({ approvedAt: 100 }, 200), true);
  assert.equal(needsReapproval({ approvedAt: 300 }, 200), false, 'approved again after the push');
  assert.equal(needsReapproval({ approvedAt: 0 }, 200), false, 'never approved');
  assert.equal(needsReapproval({ approvedAt: 100 }, undefined), false, 'no agent pushed after ready');
});

test('with the plan gate on, the run waits at the plan; a change goes back to the first agent; approving builds', async () => {
  const runs = engine();
  const run = baseRun({ options: { approvePlan: true } });
  runs.runs = [run];
  let setUp = 0;
  runs.setUp = async (each) => {
    setUp += 1;
    each.stage = 'build';
  };
  await runs.handle(run, { event: 'understood', title: 'Fix it', branch: 'fix/it', kind: 'bug', spec: 'spec', plan: { files: ['a.js: guard'], steps: ['test first'], proof: ['the new test fails, then passes'] } });
  assert.equal(run.stage, 'plan');
  assert.equal(run.kind, 'bug');
  assert.deepEqual(run.plan.files, ['a.js: guard']);
  assert.equal(setUp, 0, 'nothing is built before approval');

  await assert.rejects(runs.planChange({ id: run.id, change: '  ' }), /Say what to change/);
  await runs.planChange({ id: run.id, change: 'Also cover the empty list' });
  assert.equal(run.stage, 'understand');
  assert.match(runs.told.at(-1).text, /Also cover the empty list/);
  assert.equal(runs.told.at(-1).role, 'understand');

  await runs.handle(run, { event: 'understood', title: 'Fix it', kind: 'bug', spec: 'spec 2', plan: { steps: ['test first', 'empty list too'] } });
  assert.equal(run.stage, 'plan');
  await runs.planApprove({ id: run.id });
  assert.equal(setUp, 1);
  assert.ok(run.planApprovedAt);
  await assert.rejects(runs.planApprove({ id: run.id }), /no plan waiting/);
});

test('without the plan gate the run goes straight on to set up', async () => {
  const runs = engine({ settings: { approvePlan: true } });
  const run = baseRun();
  runs.runs = [run];
  runs.setUp = async (each) => (each.stage = 'build');
  await runs.handle(run, { event: 'understood', title: 'Add it', spec: 'spec', kind: 'weird' });
  assert.equal(run.stage, 'build');
  assert.equal(run.kind, 'other');
  assert.equal(run.plan, null);
});

test('a bug fix keeps its failing-test commit, and a later change to that test goes back to the builder', async () => {
  let numstat = '1\t1\ttest/a.test.js\n';
  const runs = engine({ git: { diff: () => ({ ok: true, stdout: numstat }) } });
  const run = built({ kind: 'bug' });
  runs.runs = [run];
  await runs.handle(run, { event: 'built', summary: 'fixed', failingTest: { commit: 'abc1234def', files: ['test/a.test.js', '--evil'] } });
  assert.deepEqual(run.failingTest, { commit: 'abc1234def', files: ['test/a.test.js'] });
  assert.equal(run.stage, 'build', 'sent back, not on to the self-test');
  assert.match(runs.told.at(-1).text, /test\/a\.test\.js has lines that differ/);
  assert.match(runs.told.at(-1).text, /"event":"built"/);

  numstat = '4\t0\ttest/a.test.js\n'; // only added tests
  await runs.handle(run, { event: 'built', summary: 'put the test back' });
  assert.equal(run.stage, 'selftest');
});

test('the failing-test check gives up after two requests, and a bug with no test says why', async () => {
  const runs = engine({ git: { diff: { ok: true, stdout: '0\t3\tt.test.js\n' } } });
  const run = built({ kind: 'bug', failingTest: { commit: 'abc1234', files: ['t.test.js'] } });
  runs.runs = [run];
  for (let attempt = 0; attempt < 2; attempt++) {
    await runs.handle(run, { event: 'built', summary: 'x' });
    assert.equal(run.stage, 'build');
  }
  await runs.handle(run, { event: 'built', summary: 'x' });
  assert.equal(run.stage, 'selftest');
  assert.ok(run.testGuardGaveUp);

  const other = built({ id: 'wf-t', kind: 'bug' });
  runs.runs.push(other);
  await runs.handle(other, { event: 'built', summary: 'x', failingTest: { commit: '', why: 'a race between two windows' } });
  assert.equal(other.noFailingTest, 'a race between two windows');
  assert.equal(other.stage, 'selftest');
});

test('a review with only nits finishes, handing the nits to the finisher; pre-existing bugs are listed for the description', async () => {
  const runs = engine({ git: { diff: { ok: true, stdout: '3\t1\tlib/a.js\n' } } });
  const run = inReview();
  runs.runs = [run];
  await runs.handle(run, { event: 'review', bugs: [{ title: 'rename x', severity: 'nit' }, { title: 'old crash', severity: 'pre_existing', where: 'lib/b.js:3', detail: 'from before' }] });
  assert.equal(run.stage, 'finish');
  assert.equal(run.cleanExit, true);
  assert.deepEqual(run.risk.tier, 'low');
  const prompt = runs.launched.at(-1).prompt;
  assert.match(prompt, /rename x/);
  assert.match(prompt, /Found but not fixed here/);
  assert.match(prompt, /old crash \(lib\/b\.js:3\)/);
  assert.match(prompt, /low risk/);
});

test('important findings go to a fixer with the nits; after the last round the run stops to reconsider', async () => {
  const runs = engine({ git: { 'rev-parse': { ok: true, stdout: 'head2\n' } } });
  const run = inReview({ reviewingHead: 'head1' });
  runs.runs = [run];
  await runs.handle(run, { event: 'review', bugs: [{ title: 'crash', severity: 'important' }, { title: 'name', severity: 'nit' }, { title: 'old', severity: 'pre_existing' }] });
  assert.equal(run.stage, 'fix');
  assert.equal(run.reviewedHead, 'head1');
  const fixer = runs.launched.at(-1);
  assert.equal(fixer.role, 'fixer');
  assert.match(fixer.prompt, /"crash"/);
  assert.match(fixer.prompt, /"name"/);
  assert.doesNotMatch(fixer.prompt, /"old"/);

  await runs.handle(run, { event: 'fixed', summary: 'fixed the crash' });
  assert.equal(run.stage, 'review');
  assert.equal(run.round, 2);
  const again = runs.told.at(-1).text;
  assert.match(again, /git diff head1\.\.HEAD/);
  assert.match(again, /- crash/);
  assert.match(again, /- old \(pre-existing\)/);

  run.round = MAX_ROUNDS;
  run.stage = 'fix';
  await runs.handle(run, { event: 'fixed', summary: 'fixed again' });
  assert.equal(run.stage, 'reconsider');

  await runs.reconsider({ id: run.id, choice: 'review' });
  assert.equal(run.stage, 'review');
  assert.equal(run.round, MAX_ROUNDS + 1);
  assert.match(runs.told.at(-1).text, /^Extra round 4/);

  run.stage = 'reconsider';
  await runs.reconsider({ id: run.id, choice: 'finish' });
  assert.equal(run.stage, 'finish');
  assert.equal(run.cleanExit, false);
  assert.match(runs.launched.at(-1).prompt, /The user chose to finish it/);
  await assert.rejects(runs.reconsider({ id: run.id, choice: 'review' }), /not waiting/);
});

test('an agent push after the approval asks for approval again, once', async () => {
  const open = (more) => ({ state: 'OPEN', conflicts: false, checks: 'SUCCESS', threads: 0, changesRequestedAt: 0, head: 'h', approved: true, ...more });
  const runs = engine({ statuses: [open({ approvedAt: 1000 }), open({ approvedAt: 1000 })] });
  const run = inReview({ stage: 'merge', merge: { fixes: 1, lastFixAt: 2000, pushedAt: 2000, checkedAt: 0 } });
  runs.runs = [run];
  await runs.advanceMerges(10 ** 13);
  assert.equal(run.merge.reapprove, true);
  run.merge.checkedAt = 0;
  await runs.advanceMerges(2 * 10 ** 13);
  assert.equal(run.log.filter((entry) => /needs approval again/.test(entry.text)).length, 1);
});

test('prompts: the bug builder starts with a failing test, the pull request asks for evidence, the reviewer reads REVIEW.md', () => {
  const run = built({ kind: 'bug', plan: { files: ['a.js'], steps: [], risks: [], proof: [] }, planApprovedAt: 1 });
  const build = PROMPTS.build(run);
  assert.match(build, /The plan, approved by the user/);
  assert.match(build, /Commit that test alone, before any fix/);
  assert.match(build, /"failingTest"/);
  assert.doesNotMatch(PROMPTS.build(built({ kind: 'feature' })), /failingTest/);

  const pr = PROMPTS.openPr({ ...run, testSummary: 'all 4 checks pass', risk: { tier: 'medium', reasons: ['9 files'] }, failingTest: { commit: 'abc1234', files: ['t.js'] } });
  for (const part of ['"Testing"', '"Risk"', '"How to revert"', 'all 4 checks pass', 'medium risk', 'abc1234']) assert.ok(pr.includes(part), part);

  const review = PROMPTS.review(inReview({ options: { agent: 'claude' } }));
  assert.match(review, /REVIEW\.md/);
  assert.match(review, /two subagents side by side/);
  assert.match(review, /"severity"/);
  assert.match(PROMPTS.review(inReview({ options: { agent: 'codex' } })), /Do two passes yourself/);
});

test('normalizeQuestion gives every question one shape', () => {
  assert.deepEqual(normalizeQuestion({ text: 'Where?', multiple: false, options: [{ label: 'Header', recommended: true }, { label: 'Footer' }] }), { text: 'Where?', multiple: false, options: [{ label: 'Header', recommended: true }, { label: 'Footer', recommended: false }] });
  const several = normalizeQuestion({ text: 'Which?', multiple: true, options: [{ label: 'CSV', recommended: true }, { label: 'PDF', recommended: true }, { label: ' ' }, { label: 3 }, null] });
  assert.equal(several.multiple, true);
  assert.deepEqual(several.options, [{ label: 'CSV', recommended: true }, { label: 'PDF', recommended: true }, { label: '3', recommended: false }], 'empty labels are dropped');
  const free = { text: 'Why?', multiple: false, options: [] };
  assert.deepEqual(normalizeQuestion('Why?'), free, 'a plain string');
  assert.deepEqual(normalizeQuestion({ text: 'Why?' }), free, 'no options, and no "multiple"');
  const one = normalizeQuestion({ text: 'Which?', options: [{ label: 'a' }, { label: 'b', recommended: true }, { label: 'c', recommended: true }] });
  assert.deepEqual(one.options.map((option) => option.recommended), [false, true, false], 'a single choice keeps only the first recommendation');
  assert.equal(questionText('Old one?'), 'Old one?');
  assert.equal(questionText(one), 'Which?');
});

test('questions are stored in one shape, and the answers go back with the text of each question', async () => {
  const runs = engine();
  const run = baseRun();
  runs.runs = [run];
  await runs.handle(run, { event: 'questions', questions: [{ text: 'Which formats?', multiple: true, options: [{ label: 'CSV', recommended: true }, { label: 'PDF' }] }, 'Anything else?'] });
  assert.equal(run.stage, 'questions');
  assert.deepEqual(run.rounds[0].questions[1], { text: 'Anything else?', multiple: false, options: [] });
  await runs.answer({ id: run.id, answers: ['CSV; PDF', ''] });
  assert.equal(run.stage, 'understand');
  assert.match(runs.told.at(-1).text, /Q: Which formats\?\nA: CSV; PDF\n\nQ: Anything else\?\nA: \(no answer;/);

  Object.assign(run, { stage: 'questions', rounds: [{ questions: ['Saved before options?'], answers: null }] });
  await runs.answer({ id: run.id, answers: ['Yes'] });
  assert.match(runs.told.at(-1).text, /Q: Saved before options\?\nA: Yes/);
});

test('both prompts that may ask questions show the format with options', () => {
  for (const prompt of [PROMPTS.understand(baseRun()), PROMPTS.planChange('smaller')]) {
    assert.match(prompt, /"options":\[\{"label":"<answer>","recommended":true\}/);
    assert.match(prompt, /offer 2 to 4 short answers/);
  }
});
