import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duration, recordFiles, Records, stageTimes, transcriptMarkdown } from '../lib/record.mjs';
import { Workflows } from '../lib/workflow.mjs';

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 20, 9, 0);
const finished = () => ({
  id: 'wf-r1',
  title: 'Cart total rounding',
  task: 'Totals are off by a cent.',
  stage: 'done',
  kind: 'bug',
  project: { name: 'shop' },
  options: { agent: 'claude', model: 'opus', approvePlan: true },
  createdAt: T0,
  updatedAt: T0 + 5 * H,
  spec: 'Round each line first.',
  plan: { files: ['lib/cart.js: round per line'], steps: ['test first'], risks: [], proof: ['node --test passes'] },
  planApprovedAt: T0 + 0.5 * H,
  planChanges: [{ text: 'cover the empty cart', at: T0 + 0.3 * H }],
  rounds: [{ questions: ['Which currency?', { text: 'Which rounding?', multiple: false, options: [{ label: 'Half up', recommended: true }] }], answers: ['EUR only', 'Half up'] }],
  worktree: { name: 'cart', branch: 'fix/cart' },
  builds: [{ summary: 'Rounded per line', at: T0 + H }],
  failingTest: { commit: 'abc1234', files: ['test/cart.test.js'] },
  testSummary: 'All 3 checks pass',
  checklist: [{ text: 'Cart shows 0.30', done: true, reproduce: [{ do: 'Add 3 items', commands: '' }], steps: [{ do: 'Open **Cart**', commands: '' }], expect: '0.30' }],
  exchanges: [{ asked: 'Why 0.31?', text: 'Fixed the sum', changed: true, retested: true, at: T0 + 2 * H }],
  pr: { url: 'https://github.com/acme/shop/pull/93', state: 'MERGED' },
  risk: { tier: 'low', reasons: ['2 files, 30 lines changed'] },
  round: 2,
  cleanExit: true,
  reviews: [
    { round: 1, important: [{ title: 'Sum drops a cent', where: 'lib/cart.js:9', detail: 'x' }], nits: [{ title: 'Name' }], preExisting: [{ title: 'Old tax bug', where: 'lib/tax.js:3' }], head: 'aaaa1111bbbb', at: T0 + 3 * H },
    { round: 2, important: [], nits: [], preExisting: [], at: T0 + 4 * H },
  ],
  fixes: [{ round: 1, summary: 'Fixed the sum', at: T0 + 3.5 * H }],
  preExisting: [{ title: 'Old tax bug', where: 'lib/tax.js:3' }],
  nits: [],
  merge: { fixes: 1, history: [{ at: T0 + 4.8 * H, needs: ['Its CI checks fail.'], summary: 'fixed lint' }], status: { approved: true, checks: 'SUCCESS', threads: 0 }, checkedAt: T0 + 5 * H },
  sessions: { builder: { title: 'build cart', model: 'claude-opus-5-5', tokens: 120_000, lastReport: 'done ```json``` end' } },
  pastSessions: [{ role: 'fixer', title: 'fix 1', tokens: 5000 }],
  log: [{ at: T0, text: 'Started.' }],
  timeline: [
    { stage: 'understand', at: T0 },
    { stage: 'plan', at: T0 + 0.2 * H },
    { stage: 'build', at: T0 + 0.5 * H },
    { stage: 'manual', at: T0 + 1.5 * H },
    { stage: 'review', at: T0 + 2.5 * H },
    { stage: 'merge', at: T0 + 4.5 * H },
    { stage: 'done', at: T0 + 5 * H },
  ],
});

test('duration and stageTimes', () => {
  assert.equal(duration(20_000), '20s');
  assert.equal(duration(4 * 60_000), '4m');
  assert.equal(duration(65 * 60_000), '1h 05m');
  const times = stageTimes(finished());
  assert.equal(times[0].ms, 0.2 * H);
  assert.equal(times.at(-1).ms, 0, 'the end has no time of its own');
});

test('a finished run has a file per step, with its result on the first line', () => {
  const files = recordFiles(finished());
  for (const path of ['README.md', '01-understand.md', '02-plan.md', '03-build.md', '04-selftest.md', '05-manual.md', '06-pr.md', 'round-1/review.md', 'round-1/fix.md', 'round-2/review.md', '07-finish.md', '08-merge.md', 'history.md', 'sessions/builder.md', 'sessions/fixer.md']) assert.ok(files[path], path);
  assert.match(files['README.md'], /^RESULT: MERGED/);
  assert.match(files['README.md'], /\| Time \| 4h 00m working, plus 1h 00m in manual testing \|/);
  assert.match(files['01-understand.md'], /^STATUS: UNDERSTOOD/);
  assert.match(files['01-understand.md'], /\*\*Q1\.\*\* Which currency\?\n\n> EUR only\n\n\*\*Q2\.\*\* Which rounding\?\n\n> Half up/);
  assert.match(files['02-plan.md'], /^STATUS: APPROVED[\s\S]*cover the empty cart/);
  assert.match(files['03-build.md'], /Commit `abc1234`: `test\/cart.test.js`\. The test was not changed afterwards\./);
  assert.match(files['05-manual.md'], /1 of 1 tests ticked[\s\S]*\*\*You:\*\* Why 0\.31\?/);
  assert.match(files['round-1/review.md'], /^VERDICT: CHANGES[\s\S]*Sum drops a cent\*\* \(lib\/cart\.js:9\)[\s\S]*## Nits\n1\. \*\*Name\*\*[\s\S]*Old tax bug/);
  assert.match(files['round-2/review.md'], /^VERDICT: PASS/);
  assert.match(files['08-merge.md'], /^STATUS: MERGED[\s\S]*Its CI checks fail\. Fixed: fixed lint/);
  assert.match(files['sessions/builder.md'], /claude-opus-5-5[\s\S]*120k[\s\S]*done '''json''' end/);
});

test('a run still at work says which steps are done, at work, or not started', () => {
  const run = { id: 'wf-r2', title: 't', task: 't', stage: 'build', options: {}, sessions: {}, log: [], createdAt: T0, timeline: [{ stage: 'understand', at: T0 }, { stage: 'build', at: T0 + H }] };
  const files = recordFiles(run, T0 + 2 * H);
  assert.match(files['README.md'], /^RESULT: RUNNING/);
  assert.match(files['01-understand.md'], /^STATUS: UNDERSTOOD/);
  assert.match(files['03-build.md'], /^STATUS: IN PROGRESS/);
  assert.match(files['06-pr.md'], /^STATUS: NOT STARTED/);
  assert.equal(files['02-plan.md'], undefined, 'no plan file without the plan gate');
  assert.equal(Object.keys(files).some((path) => path.startsWith('round-')), false);
});

test('Records writes, lists, reads, refuses paths outside a record, and keeps transcripts', () => {
  const root = mkdtempSync(join(tmpdir(), 'deck-rec-'));
  const records = new Records(root);
  const run = finished();
  records.write(run);
  assert.ok(existsSync(join(root, 'wf-r1', 'run.json')));
  assert.equal(records.list()[0].title, 'Cart total rounding');
  assert.equal(records.list()[0].merged, true);
  const files = records.files('wf-r1');
  assert.equal(files[0].path, 'README.md');
  assert.equal(files[0].first, 'RESULT: MERGED');
  assert.ok(files.findIndex((file) => file.path === 'round-1/review.md') > files.findIndex((file) => file.path === '08-merge.md'));
  assert.match(records.read('wf-r1', 'round-1/review.md').text, /Sum drops a cent/);
  for (const bad of ['../x', '../../etc/passwd', '/etc/passwd', 'round-1/../../x']) assert.throws(() => records.read('wf-r1', bad), /Unknown file/);
  assert.throws(() => records.files('../wf-r1'), /Unknown run/);

  const transcript = join(root, 'session.jsonl');
  writeFileSync(transcript, `${JSON.stringify({ type: 'user', message: { content: 'Build it' }, timestamp: '2026-12-20T09:00:00Z' })}\n${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Done.' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } })}\n`);
  run.sessions.builder.file = transcript;
  records.keep(run, 'builder', transcript);
  const kept = records.read('wf-r1', 'sessions/builder.jsonl');
  assert.match(kept.text, /### Told[\s\S]*Build it[\s\S]*### Said[\s\S]*Done\.[\s\S]*`Bash` npm test/);

  // Unchanged runs are not written again.
  records.write(run);
  writeFileSync(join(root, 'wf-r1', 'README.md'), 'edited');
  records.write(run);
  assert.equal(readFileSync(join(root, 'wf-r1', 'README.md'), 'utf8'), 'edited');
});

test('transcriptMarkdown skips subagents and tool results, and keeps the end of a long one', () => {
  const lines = [
    { type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'inside a subagent' }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'big output' }] } },
    ...Array.from({ length: 50 }, (_, index) => ({ type: 'assistant', message: { content: [{ type: 'text', text: `step ${index}` }] } })),
  ].map((line) => JSON.stringify(line)).join('\n');
  const text = transcriptMarkdown(lines, 300);
  assert.doesNotMatch(text, /inside a subagent|big output/);
  assert.match(text, /step 49/);
  assert.match(text, /The beginning is left out/);
  assert.equal(transcriptMarkdown(''), '(empty transcript)');
});

test('the engine records each run and keeps a replaced session in the record', async () => {
  const root = mkdtempSync(join(tmpdir(), 'deck-rec-'));
  const records = new Records(join(root, 'runs'));
  const runs = new Workflows(join(root, 'runs.json'), () => ({ agents: [], worktrees: [] }), async () => {}, { record: records, git: async () => ({ ok: false }) });
  runs.tell = async () => {};
  runs.close = async (run, role) => delete run.agents[role];
  const run = { id: 'wf-e1', title: 'task', task: 't', spec: 's', stage: 'review', round: 1, options: { agent: 'codex' }, agents: { reviewer: 'r' }, sessions: {}, rounds: [], log: [], bugs: [], checklist: [], worktree: { path: '/w', selector: 'path:/w', branch: 'b' }, pr: { url: 'https://github.com/acme/shop/pull/1' } };
  runs.runs = [run];
  // launch without Orca: what the real launch records about the session it replaces.
  const launch = runs.launch;
  runs.launch = async (each, role) => {
    if (each.sessions[role]?.marker) (each.pastSessions ??= []).push({ role, ...each.sessions[role] });
    each.sessions[role] = { marker: `[m ${role} ${each.round}]`, cwd: '/w', round: each.round };
    each.agents[role] = 'term';
  };
  await runs.handle(run, { event: 'review', bugs: [{ title: 'crash', severity: 'important' }] });
  await runs.handle(run, { event: 'fixed', summary: 'fixed the crash' });
  await runs.handle(run, { event: 'review', bugs: [{ title: 'crash 2', severity: 'important' }] });
  assert.equal(run.pastSessions.length, 1, 'the first fixer is kept when the second starts');
  assert.deepEqual(run.reviews.map((review) => review.round), [1, 2]);
  assert.equal(run.fixes[0].summary, 'fixed the crash');
  const paths = records.files('wf-e1').map((file) => file.path);
  for (const path of ['round-1/review.md', 'round-1/fix.md', 'round-2/review.md', 'sessions/fixer-1.md', 'sessions/fixer-2.md']) assert.ok(paths.includes(path), path);
  assert.ok(launch, 'the real launch exists');
});

test('a classified run has a pipeline file with its lane on the first line', () => {
  const run = finished();
  assert.equal(recordFiles(run, T0 + 9 * H)['09-pipeline.md'], undefined);
  run.delivery = { result: { commit: 'a'.repeat(40), lane: 'person', reasons: ['new behaviour: a person approves it'], deciding: 'level 4 (Proof)', checks: [{ name: 'Review', status: 'pass', detail: 'no serious finding is open' }], proof: [], types: [{ type: 'code', files: 2, decision: 'auto' }], lines: 40, reported: [], ruleVersion: 'abcd1234', level: 4, undo: 'Revert the pull request on GitHub', at: T0 }, history: [], escape: { at: T0, note: 'broke the cart' } };
  const text = recordFiles(run, T0 + 9 * H)['09-pipeline.md'];
  assert.match(text, /^LANE: PERSON\n/);
  assert.match(text, /abcd1234/);
  assert.match(text, /broke the cart/);
});
