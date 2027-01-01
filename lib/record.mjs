// The record of each workflow run: a folder of markdown files, one per step, written by the dashboard
// from what the agents reported, plus a copy of each agent's Claude Code transcript. The record stays
// when the run is removed from the list, so a finished run can always be read again.
//
// ~/.quarterdeck/runs/<run-id>/
//   run.json              the run as the dashboard keeps it
//   README.md             summary: result, pull request, risk, time and tokens per step and per agent
//   01-understand.md ...  one file per step; the first line is its result, like the factory's verdicts
//   round-<n>/review.md   what the bug hunter found in round n
//   round-<n>/fix.md      what the fixer did about it
//   history.md            every line of the run's history
//   sessions/<role>.md    each agent: session, model, tokens, its last report
//   sessions/<role>*.jsonl  a copy of that agent's transcript
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, normalize, sep } from 'node:path';
import { questionText } from './workflow.mjs';

const STAGE_NAMES = { acceptance: 'Hidden acceptance tests', queued: 'Queued', release: 'Release', understand: 'Understand', questions: 'Questions', plan: 'Plan approval', split: 'Split', setup: 'Set up', waiting: 'Waiting', build: 'Build', selftest: 'Self-test', manual: 'Manual test', pr: 'Draft PR', review: 'Bug hunt', fix: 'Fix', reconsider: 'Reconsider', finish: 'Ready for review', merge: 'Review & merge', prfix: 'PR fix', done: 'Done', cancelled: 'Cancelled', failed: 'Failed', parent: 'Split into pieces' };
const ROLE_NAMES = { orchestrator: 'Orchestrator', tester: 'Acceptance tester', understand: 'First agent', builder: 'Builder', reviewer: 'Bug hunter', fixer: 'Fixer', finisher: 'Finisher', prfixer: 'PR fixer' };
// The order stages run in, to say whether a step is behind, at or ahead of the run.
const ORDER = ['understand', 'questions', 'plan', 'split', 'waiting', 'acceptance', 'queued', 'setup', 'build', 'selftest', 'manual', 'pr', 'review', 'fix', 'reconsider', 'finish', 'merge', 'prfix', 'release', 'done'];

const when = (time) => (time ? new Date(time).toISOString().replace('T', ' ').slice(0, 16) : '–');
/** "1h 05m", "4m", "20s". */
export function duration(ms) {
  if (!(ms >= 0)) return '–';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}
const tokens = (count) => (count >= 1e6 ? `${(count / 1e6).toFixed(1)}M` : count >= 1e3 ? `${Math.round(count / 1e3)}k` : String(count || 0));
const cell = (text) => String(text ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim() || '–';
const quote = (text) => String(text ?? '').trim() || '(none)';
const list = (items) => (items?.length ? items.map((item) => `- ${item}`).join('\n') : '- (none)');

/** How long the run spent in each stage, from its timeline: [{ stage, at, ms }]. */
export function stageTimes(run, now = Date.now()) {
  const timeline = run.timeline || [];
  const ended = ['done', 'cancelled', 'failed'].includes(run.stage);
  return timeline.map((entry, index) => ({ ...entry, ms: (timeline[index + 1]?.at ?? (ended ? entry.at : now)) - entry.at }));
}

/** Whether the run has passed a stage, is at it, or has not reached it: 'done', 'now' or 'not yet'. */
function reached(run, stages) {
  if ((run.timeline || []).some((entry) => stages.includes(entry.stage)) && !stages.includes(run.stage)) return 'done';
  if (stages.includes(run.stage)) return 'now';
  const at = ORDER.indexOf(run.stage === 'failed' || run.stage === 'cancelled' ? run.lastStage : run.stage);
  return at > Math.max(...stages.map((stage) => ORDER.indexOf(stage))) ? 'skipped' : 'not yet';
}
const status = (word, run, stages) => {
  const state = reached(run, stages);
  return `STATUS: ${state === 'done' ? word : state === 'now' ? 'IN PROGRESS' : state === 'skipped' ? 'SKIPPED' : 'NOT STARTED'}`;
};

function checklistText(items = []) {
  if (!items.length) return '(no manual tests)';
  return items.map((item, index) => {
    const steps = (name, list) => (list?.length ? `\n  ${name}:\n${list.map((step, at) => `  ${at + 1}. ${step.do || step}${step.commands ? `\n     \`\`\`\n${step.commands.split('\n').map((line) => `     ${line}`).join('\n')}\n     \`\`\`` : ''}`).join('\n')}` : '');
    return `${index + 1}. [${item.done ? 'x' : ' '}] **${item.text}**${steps('Steps to reproduce', item.reproduce)}${steps('Steps to test', item.steps)}${item.expect ? `\n  Expected: ${item.expect}` : ''}${item.fail ? `\n  Broken if: ${item.fail}` : ''}`;
  }).join('\n');
}

function findings(items = []) {
  return items.length ? items.map((item, index) => `${index + 1}. **${item.title}**${item.where ? ` (${item.where})` : ''}${item.detail ? `\n   ${item.detail.replace(/\n/g, '\n   ')}` : ''}`).join('\n') : '(none)';
}

/** The markdown files of a run, by path. Exported for tests. */
export function recordFiles(run, now = Date.now()) {
  const files = {};
  const times = stageTimes(run, now);
  const spent = (stages) => times.filter((entry) => stages.includes(entry.stage)).reduce((sum, entry) => sum + entry.ms, 0);
  const sessions = [...(run.pastSessions || []), ...Object.entries(run.sessions || {}).map(([role, session]) => ({ role, ...session }))];
  const totalTokens = (run.spent || 0) + Object.values(run.sessions || {}).reduce((sum, session) => sum + (session.tokens || 0), 0);
  const began = times.find((entry) => entry.stage !== 'waiting')?.at ?? run.createdAt;
  const endedAt = ['done', 'cancelled', 'failed'].includes(run.stage) ? times.at(-1)?.at || run.updatedAt : now;
  const result = { done: run.pr?.state === 'MERGED' ? 'MERGED' : 'DONE', cancelled: 'CANCELLED', failed: 'FAILED' }[run.stage] || 'RUNNING';

  files['README.md'] = `RESULT: ${result}

# ${run.title}

| | |
|---|---|
| Run | \`${run.id}\` |
| Project | ${cell(run.project?.name)} |
| Ticket | ${run.ticket ? `[${run.ticket.key}](${run.ticket.url})` : '–'} |
| Stage | ${cell(STAGE_NAMES[run.stage] || run.stage)}${run.stage === 'failed' && run.error ? `: ${cell(run.error)}` : ''} |
| Pull request | ${run.pr?.url ? `[${run.pr.url.split('/').slice(-3).join('/')}](${run.pr.url})${run.pr.state ? ` (${run.pr.state.toLowerCase()})` : ''}` : '–'} |
| Risk | ${run.risk ? `${run.risk.tier}: ${cell(run.risk.reasons.join('; '))}` : '–'} |
| Kind | ${cell(run.kind)} |
| Bug hunt rounds | ${run.round || 0}${run.cleanExit === false ? ' (finished with fixes not re-checked)' : ''} |
| Branch | ${run.worktree?.branch ? `\`${run.worktree.branch}\`` : '–'} |
| Agent and model | ${cell(run.options?.agent)}${run.options?.model ? ` · ${cell(run.options.model)}` : ''} |
| Started | ${when(run.createdAt)} |
| ${['done', 'cancelled', 'failed'].includes(run.stage) ? 'Ended' : 'Last change'} | ${when(['done', 'cancelled', 'failed'].includes(run.stage) ? endedAt : run.updatedAt)} |
| Time | ${duration(endedAt - began - spent(['manual']))} working, plus ${duration(spent(['manual']))} in manual testing |
| Tokens | ${tokens(totalTokens)} |

## Steps

| Step | Started | Time |
|---|---|---|
${times.map((entry) => `| ${cell(STAGE_NAMES[entry.stage] || entry.stage)} | ${when(entry.at)} | ${['done', 'cancelled', 'failed'].includes(entry.stage) ? '–' : duration(entry.ms)} |`).join('\n') || '| – | – | – |'}

## Agents

| Agent | Session | Model | Tokens |
|---|---|---|---|
${sessions.map((session) => `| ${cell(ROLE_NAMES[session.role] || session.role)} | ${cell(session.title)} | ${cell(session.model)} | ${tokens(session.tokens)} |`).join('\n') || '| – | – | – | – |'}

## Task

${quote(run.task)}
`;

  files['01-understand.md'] = `${status('UNDERSTOOD', run, ['understand', 'questions'])}

# Understand

## The task, as given
${quote(run.task)}

## Questions and answers
${(run.rounds || []).length ? run.rounds.map((round, index) => `### Round ${index + 1}\n${round.questions.map((question, at) => `**Q${at + 1}.** ${questionText(question)}\n\n> ${String(round.answers?.[at] || (round.answers ? '(no answer; left to the agent)' : '(not answered yet)')).replace(/\n/g, '\n> ')}`).join('\n\n')}`).join('\n\n') : 'The agent asked no questions.'}

## Kind
${run.kind || '–'}

## Spec
${quote(run.spec)}

## Plan
### Files
${list(run.plan?.files)}

### Steps
${list(run.plan?.steps)}

### Risks
${list(run.plan?.risks)}

### How it will be proven
${list(run.plan?.proof)}
`;

  if (run.options?.approvePlan || run.planApprovedAt || run.planChanges?.length) {
    files['02-plan.md'] = `STATUS: ${run.planApprovedAt ? 'APPROVED' : run.stage === 'plan' ? 'WAITING FOR YOU' : (run.timeline || []).some((entry) => ['setup', 'build'].includes(entry.stage)) ? 'APPROVED' : 'NOT STARTED'}

# Plan approval

${run.planApprovedAt ? `Approved ${when(run.planApprovedAt)}.` : 'Not approved yet.'}

## Changes you asked for
${(run.planChanges || []).length ? run.planChanges.map((change) => `- ${when(change.at)}: ${change.text}`).join('\n') : '(none)'}
`;
  }

  files['03-build.md'] = `${status('BUILT', run, ['build'])}

# Build

${run.worktree ? `Worktree \`${run.worktree.name}\` on branch \`${run.worktree.branch}\`${run.stackOn ? `, stacked on piece ${run.stackOn.index} (${run.stackOn.branch})` : ''}.` : 'No worktree yet.'}

## What the builder reported
${(run.builds || []).length ? run.builds.map((build) => `- ${when(build.at)}: ${build.summary}`).join('\n') : '(not reported yet)'}

## Failing test first
${run.failingTest ? `Commit \`${run.failingTest.commit}\`: ${run.failingTest.files.map((file) => `\`${file}\``).join(', ') || 'no files named'}.${run.testGuards ? ` Sent back ${run.testGuards} time${run.testGuards === 1 ? '' : 's'} for changing the test${run.testGuardGaveUp ? '; then left to the reviewer and you' : ''}.` : ' The test was not changed afterwards.'}` : run.noFailingTest ? `No failing test: ${run.noFailingTest}` : run.kind === 'bug' ? '(not reported yet)' : 'Not a bug fix, so no failing test was needed.'}
`;

  files['04-selftest.md'] = `${status('TESTED', run, ['selftest'])}

# Self-test

## What was tested
${quote(run.testSummary)}

## How to open the app
${run.howToRun ? (typeof run.howToRun === 'object' ? `${run.howToRun.url ? `- Address: ${run.howToRun.url}\n` : ''}${run.howToRun.start ? `- Start it with:\n\n\`\`\`\n${run.howToRun.start}\n\`\`\`\n` : ''}${run.howToRun.notes ? `- ${run.howToRun.notes}` : ''}` : run.howToRun) : '(none)'}

## Manual tests written for you
${checklistText(run.checklist)}
`;

  const exchanges = run.exchanges || (run.reply ? [run.reply] : []);
  files['05-manual.md'] = `${run.manualSkipped ? 'STATUS: SKIPPED' : status('PASSED', run, ['manual'])}

# Manual test

${run.manualSkipped ? 'You skipped manual testing.' : `${(run.checklist || []).filter((item) => item.done).length} of ${(run.checklist || []).length} tests ticked.`}${run.options?.skipManual ? ' Manual testing was turned off for this run.' : ''}

## What you sent back, and the answers
${exchanges.length ? exchanges.map((item) => `### ${when(item.at)}\n**You:** ${item.asked}\n\n**Builder:** ${item.text}\n\n_${item.changed ? (item.retested ? 'Code changed and tested again.' : 'Code changed, no new test needed.') : 'No code change.'}_`).join('\n\n') : '(nothing)'}
`;

  files['06-pr.md'] = `${status('OPENED', run, ['pr'])}

# Draft pull request

${run.pr?.url ? `Opened: ${run.pr.url}` : 'Not opened yet.'}

## Risk
${run.risk ? `**${run.risk.tier}**: ${run.risk.reasons.join('; ')}.${run.risk.tier === 'high' ? ' It should get two approvals.' : ''}` : '(not rated yet)'}

## Asked for in the description
Testing with the real results, Risk, How to revert, and what to verify when reviewing.
`;

  const reviews = run.reviews?.length ? run.reviews : (run.bugs || []).map((bugs, index) => ({ round: index + 1, important: bugs, nits: [], preExisting: [] }));
  for (const review of reviews) {
    files[`round-${review.round}/review.md`] = `VERDICT: ${review.important.length ? 'CHANGES' : 'PASS'}

# Bug hunt, round ${review.round}

${review.at ? `Reported ${when(review.at)}${review.head ? ` on commit \`${review.head.slice(0, 9)}\`` : ''}.` : ''}

## Important
${findings(review.important)}

## Nits
${findings(review.nits)}

## Pre-existing (listed in the pull request, not fixed)
${findings(review.preExisting)}
`;
  }
  for (const fix of run.fixes || []) {
    files[`round-${fix.round}/fix.md`] = `STATUS: FIXED

# Fixes after round ${fix.round}

Reported ${when(fix.at)}.

${quote(fix.summary)}
`;
  }
  if (run.stage === 'reconsider' || (run.timeline || []).some((entry) => entry.stage === 'reconsider')) {
    files['round-reconsider.md'] = `STATUS: ${run.stage === 'reconsider' ? 'WAITING FOR YOU' : 'DECIDED'}

# Reconsider the approach

The bug hunt used all its rounds and the last one still found important bugs. ${run.stage === 'reconsider' ? 'Waiting for you: review once more, or finish as it is.' : run.cleanExit === false ? 'You chose to finish it as it is.' : 'You asked for another round.'}
`;
  }

  files['07-finish.md'] = `${status('READY', run, ['finish'])}

# Ready for review

${run.cleanExit === true ? 'The last bug hunt found nothing important.' : run.cleanExit === false ? 'Finished with the last fixes not re-checked by the bug hunter.' : ''}

## Small things handed to the finisher
${findings(run.nits)}

## Found but not fixed here (pre-existing)
${findings(run.preExisting)}
`;

  const merge = run.merge || {};
  files['08-merge.md'] = `${run.pr?.state === 'MERGED' ? 'STATUS: MERGED' : run.pr?.state === 'CLOSED' ? 'STATUS: CLOSED' : status('MERGED', run, ['merge', 'prfix'])}

# Review & merge

${merge.status ? `Last look at GitHub ${when(merge.checkedAt)}: ${[merge.status.approved ? 'approved' : 'not approved', merge.status.checks ? `checks ${merge.status.checks.toLowerCase()}` : null, merge.status.conflicts ? 'merge conflicts' : null, `${merge.status.threads || 0} open review threads`].filter(Boolean).join(', ')}.` : 'Not looked at yet.'}
${merge.reapprove ? '\n**Needs approval again:** an agent pushed after the pull request was approved.\n' : ''}${merge.gaveUp ? `\nLeft to you after ${merge.fixes} fixing rounds: ${(merge.needs || []).join(' ')}\n` : ''}
## Fixing rounds
${(merge.history || []).length ? merge.history.map((item, index) => `${index + 1}. ${when(item.at)}: ${item.needs?.length ? `${item.needs.join(' ')} ` : ''}${item.summary ? `Fixed: ${item.summary}` : ''}`).join('\n') : `${merge.fixes || 0}`}
`;

  // The delivery pipeline's classifier, report only: the lane the change would take if merging were automatic.
  const lane = run.delivery?.result;
  if (lane) {
    files['09-pipeline.md'] = `LANE: ${lane.lane.toUpperCase()}

# Delivery pipeline (report only)

${{ auto: 'Would merge by itself: an ordinary change that can be reversed.', proof: 'Would merge by itself, with proof: a sensitive change whose proof passed.', person: 'Needs a person.', back: 'Would go back to the builder: a check failed.', waiting: 'Waits for its checks.' }[lane.lane] || lane.lane} Nothing merged by itself; people merge.

| | |
|---|---|
| Commit | ${cell(lane.commit)} |
| Rules version | ${cell(lane.ruleVersion)} |
| Autonomy level | ${cell(lane.level)} |
| Deciding rule | ${cell(lane.deciding)} |
| Counted lines | ${cell(lane.lines)} |
| Classified | ${when(lane.at)} |

## Reasons
${list(lane.reasons)}

## Checks
| Check | Result | Detail |
|---|---|---|
${lane.checks.map((check) => `| ${cell(check.name)} | ${cell(check.status)} | ${cell(check.detail)} |`).join('\n')}
${lane.proof?.length ? `\n## Proof\n| Type | Needs | Passed |\n|---|---|---|\n${lane.proof.map((item) => `| ${cell(item.type)} | ${cell(item.needs)} | ${item.passed ? 'yes' : cell(`no: ${item.missing}`)} |`).join('\n')}\n` : ''}
## Types of change
${list((lane.types || []).map((item) => `${item.type}: ${item.files} file${item.files === 1 ? '' : 's'}, ${item.decision}`))}
${lane.reported?.length ? `\n## Rules tried in report-only mode\n${list(lane.reported)}\n` : ''}
## How to undo
${lane.undo}
${run.delivery.escape ? `\n## Escape\nMarked ${when(run.delivery.escape.at)}: ${quote(run.delivery.escape.note)}\n` : ''}${run.delivery.spotCheck ? `\n## Spot check\n${run.delivery.spotChecked ? 'Looked at by a person.' : 'Waiting for a person to look at it.'}\n` : ''}
${run.acceptance?.length ? `\n## Acceptance criteria\n${list(run.acceptance)}\n` : ''}${run.acceptanceTests ? `\n## Hidden acceptance tests\nWritten by a separate agent ${when(run.acceptanceTests.at)}, kept from the builder: ${run.acceptanceTests.files.join(', ') || '(none found)'}\n` : ''}${run.delivery.merge ? `\n## Merge record\n| | |\n|---|---|\n| Commit | ${cell(run.delivery.merge.commit)} |\n| Outcome | ${cell(run.delivery.merge.outcome)}${run.delivery.merge.error ? `: ${cell(run.delivery.merge.error)}` : ''} |\n| Method | ${cell(run.delivery.merge.method)} |\n| Lane | ${cell(run.delivery.merge.lane)} |\n| Rules version | ${cell(run.delivery.merge.ruleVersion)} |\n| Agents | ${cell(Object.entries(run.delivery.merge.agents || {}).map(([role, model]) => `${role}: ${model || '–'}`).join(', '))} |\n| Approver | ${run.merge?.status?.approved ? 'approved on GitHub' : 'none: merged by the pipeline'} |\n| Release | ${cell(run.release?.state || 'none')} |\n` : ''}${run.delivery.handoff ? `\n## Hand-off\nHanded to ${run.delivery.handoff.owner} ${when(run.delivery.handoff.at)}${run.delivery.handoff.backupAt ? `; backup owner asked ${when(run.delivery.handoff.backupAt)}` : ''}.\n` : ''}${run.release ? `\n## Release\nState: ${run.release.state}${run.release.commit ? `, commit ${run.release.commit.slice(0, 9)}` : ''}${run.release.startedAt ? `, released to a small group ${when(run.release.startedAt)}` : ''}${run.release.doneAt ? `, to everyone ${when(run.release.doneAt)}` : ''}.${run.release.why ? ` Regression: ${run.release.why}.` : ''}${run.release.revert ? ` Reverted with ${run.release.revert.pr}: ${run.release.revert.why}.` : ''}\n` : ''}${run.delivery.decisions?.length ? `\n## Decisions\n| When | Action | Why | Commit | Rules |\n|---|---|---|---|---|\n${run.delivery.decisions.map((item) => `| ${when(item.at)} | ${cell(item.action)} | ${cell(item.why)} | ${cell(String(item.commit || '').slice(0, 9))} | ${cell(item.ruleVersion)} |`).join('\n')}\n` : ''}
## Earlier results
${list((run.delivery.history || []).map((item) => `${when(item.at)}: ${item.lane} at ${String(item.commit || '').slice(0, 9) || '–'} (${item.deciding}, rules ${item.ruleVersion})`))}
`;
  }

  files['history.md'] = `# History

${(run.log || []).map((entry) => `- ${when(entry.at)}: ${entry.text}`).join('\n') || '(empty)'}
`;

  for (const session of sessions) {
    const name = sessionName(session, sessions);
    files[`sessions/${name}.md`] = `# ${ROLE_NAMES[session.role] || session.role}${session.round ? `, round ${session.round}` : ''}

| | |
|---|---|
| Session | ${cell(session.title)} |
| Workspace | ${cell(session.workspace)} |
| Model | ${cell(session.model)} |
| Tokens | ${tokens(session.tokens)} |
| Started | ${when(session.startedAt)} |
| Transcript | ${session.file ? `\`${name}.jsonl\` in this folder (copied from ${session.file.split(sep).slice(-2).join('/')})` : '–'} |

## Its last report
${session.lastReport ? `\`\`\`\n${session.lastReport.replace(/```/g, "'''")}\n\`\`\`` : '(none yet)'}
`;
  }
  return files;
}

/** A session's file name: its role, and its number when the role had several sessions ("fixer-2"). */
function sessionName(session, all) {
  const same = all.filter((other) => other.role === session.role);
  return same.length > 1 ? `${session.role}-${same.indexOf(session) + 1}` : session.role;
}

/**
 * A Claude Code transcript as readable markdown: what the agent was told, what it said, and the
 * tools it called, without tool output. The newest part is kept when it is long. Exported for tests.
 */
export function transcriptMarkdown(jsonl, most = 150_000) {
  const parts = [];
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.isSidechain || !['user', 'assistant'].includes(entry.type)) continue;
    const content = entry.message?.content;
    const at = entry.timestamp ? entry.timestamp.replace('T', ' ').slice(0, 19) : '';
    if (entry.type === 'user') {
      const text = typeof content === 'string' ? content : (Array.isArray(content) ? content.filter((part) => part.type === 'text').map((part) => part.text).join('\n') : '');
      if (text.trim()) parts.push(`### Told · ${at}\n\n\`\`\`\n${text.trim().slice(0, 6000).replace(/\`\`\`/g, "'''")}\n\`\`\``);
      continue;
    }
    for (const part of Array.isArray(content) ? content : []) {
      if (part.type === 'text' && part.text.trim()) parts.push(`### Said · ${at}\n\n${part.text.trim()}`);
      if (part.type === 'tool_use') {
        const input = part.input || {};
        const what = input.command || input.file_path || input.pattern || input.description || input.url || input.prompt || '';
        parts.push(`- \`${part.name}\` ${String(what).replace(/\s+/g, ' ').slice(0, 200).replace(/\`/g, "'")}`);
      }
    }
  }
  let text = parts.join('\n\n');
  if (text.length > most) text = `_The beginning is left out; the full transcript is the .jsonl file in this folder._\n\n${text.slice(-most)}`;
  return text || '(empty transcript)';
}

export class Records {
  constructor(root) {
    this.root = root;
    this.written = new Map(); // run id -> what was last written, so an unchanged run is not written again
    mkdirSync(root, { recursive: true });
  }

  folder(id) {
    if (!/^[\w-]+$/.test(String(id))) throw Object.assign(new Error('Unknown run'), { status: 400 });
    return join(this.root, id);
  }

  /** Writes a run's files when anything in it changed. Never throws: a record must not stop a run. */
  write(run) {
    try {
      const state = JSON.stringify(run);
      if (this.written.get(run.id) === state) return;
      const folder = this.folder(run.id);
      for (const [path, text] of Object.entries({ ...recordFiles(run), 'run.json': `${JSON.stringify(run, null, 2)}\n` })) {
        const file = join(folder, path);
        mkdirSync(join(file, '..'), { recursive: true });
        writeFileSync(file, text);
      }
      this.written.set(run.id, state);
    } catch (error) {
      console.error(`record ${run.id}: ${error.message}`);
    }
  }

  /** Copies an agent's transcript into the run's folder. The session file keeps growing, so a later copy replaces it. */
  keep(run, role, file) {
    try {
      if (!file || !existsSync(file)) return;
      const sessions = [...(run.pastSessions || []), ...Object.entries(run.sessions || {}).map(([name, session]) => ({ role: name, ...session }))];
      const session = sessions.find((item) => item.file === file) || { role, file };
      const name = sessionName(sessions.includes(session) ? session : { role }, sessions.includes(session) ? sessions : [...sessions, session]);
      const target = join(this.folder(run.id), 'sessions', `${name}.jsonl`);
      mkdirSync(join(target, '..'), { recursive: true });
      copyFileSync(file, target);
    } catch (error) {
      console.error(`record ${run.id}: transcript of ${role}: ${error.message}`);
    }
  }

  /** Every record, newest first, also of runs removed from the list. */
  list() {
    return readdirSync(this.root)
      .map((id) => {
        try {
          const run = JSON.parse(readFileSync(join(this.root, id, 'run.json'), 'utf8'));
          return { id: run.id, title: run.title, stage: run.stage, project: run.project?.name || null, pr: run.pr?.url || null, merged: run.pr?.state === 'MERGED', createdAt: run.createdAt, updatedAt: run.updatedAt, parent: run.parent?.id || null };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  /** The files of one record with their first line (the step's result), in reading order. */
  files(id) {
    const folder = this.folder(id);
    if (!existsSync(folder)) throw Object.assign(new Error('This run has no record'), { status: 400 });
    const found = [];
    const walk = (dir, prefix = '') => {
      for (const name of readdirSync(dir).sort()) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path, `${prefix}${name}/`);
        else found.push({ path: `${prefix}${name}`, size: statSync(path).size, first: name.endsWith('.md') ? readFileSync(path, 'utf8').split('\n')[0].trim() : '' });
      }
    };
    walk(folder);
    const rank = (path) => (path === 'README.md' ? 0 : /^\d/.test(path) ? 1 : path.startsWith('round-') ? 2 : path === 'history.md' ? 4 : path.startsWith('sessions/') ? 5 : 6);
    const roundOf = (path) => Number(path.match(/^round-(\d+)/)?.[1] || 99);
    return found.sort((a, b) => rank(a.path) - rank(b.path) || roundOf(a.path) - roundOf(b.path) || a.path.localeCompare(b.path));
  }

  /** One file of a record. Markdown and run.json are read whole; a transcript only by its size and place. */
  read(id, path) {
    const folder = this.folder(id);
    const clean = normalize(String(path || '')).replace(/^[/\\]+/, '');
    if (!clean || clean.startsWith('..') || clean.includes(`${sep}..`)) throw Object.assign(new Error('Unknown file'), { status: 400 });
    const file = join(folder, clean);
    if (!file.startsWith(folder + sep) || !existsSync(file)) throw Object.assign(new Error('Unknown file'), { status: 400 });
    if (file.endsWith('.jsonl')) return { path: clean, file, size: statSync(file).size, text: transcriptMarkdown(readFileSync(file, 'utf8')) };
    return { path: clean, file, text: readFileSync(file, 'utf8') };
  }
}
