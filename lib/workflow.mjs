// The task workflow: understand, set up, build, self-test, manual test, draft PR,
// bug hunt, ready. One run moves through these stages; this module decides what
// happens at each step and what each agent is told.
//
// Agents talk back by ending a turn with a JSON block holding an "event". The
// server reads the agent's last message once the agent stops, and acts on it.
// The server talks to agents by typing into their terminal.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { run as exec } from './exec.mjs';
import { shipped } from './home.mjs';
import { closeSession, isClaude, lastMessageOf, launchArgs, orca } from './orca.mjs';
import { CHOICES, FALLBACK, MAX_PARALLEL, MAX_ROUNDS, MIN_PARALLEL, STEPS, changeProblem, isPattern, nextStage, patternOf, planProblem, resolvePattern, routerText } from './patterns.mjs';

export { MAX_ROUNDS };
// The project a run uses when it names none (runs from before projects could be chosen, and the page's first choice).
const DEFAULT_REMOTE = process.env.WORKFLOW_REPO || 'github.com/xfabric-sec/olyvr';
// Stages where the run waits for a person, not for an agent.
const USER_STAGES = new Set(['questions', 'manual', 'done', 'cancelled', 'failed']);
// Stages where an agent of the run is at work (counted against the agent limit).
export const AGENT_AT_WORK = ['setup', 'understand', 'build', 'selftest', 'pr', 'review', 'fix', 'finish', 'plan', 'judge', 'integrate'];
// Stages where several agents work at once, one per branch.
const PARALLEL_STAGES = new Set(['candidates', 'workers']);

// ---- what agents are told ---------------------------------------------------

const REPLY_RULE = (events) => `How you report back: this run is driven by a dashboard that reads only the LAST message of your turn.
End every turn with one fenced json block, and nothing after it, holding exactly one of:
${events.map((event) => `  ${event}`).join('\n')}
  {"event":"blocked","reason":"<what stops you and what you need>"}
Never end a turn without that block. Keep working until you can send one of them.`;

// Told to every agent the workflow starts, ahead of its own instructions.
// Each rule answers something that went wrong in a real run: a builder spent 2 minutes
// on the fix and over an hour on a flaky test, the full suite and a hung command.
// The coding guidelines every agent gets, word for word from this repository's
// skills/karpathy-guidelines/SKILL.md (without its header). They travel inside the
// prompt, so they reach any harness and need no skill, plugin or network.
export const GUIDELINES = shipped('skills/karpathy-guidelines/SKILL.md')
  .toString()
  .replace(/^---\n[\s\S]*?\n---\n/, '')
  .trim();

const WORK_RULES = `How to work, for every step of this workflow:

1. Follow the coding guidelines at the end of these rules, throughout. They are part of your instructions; there is no skill to load for them.
2. This machine is shared with other agents. Run only the tests that cover what you changed. Never run the whole suite locally: no full "make check", no full pytest run, no full UI or end-to-end suite, no parallel shards. The complete run is CI's job. Quick static checks (types, lint, format) are fine.
3. One test run at a time. Never start a second run while one is still going.
4. If a test fails now and then, do not rerun it in loops. After two attempts at fixing it, make the test simpler or report blocked with what you saw.
5. Every command must finish by itself: nothing that waits for keyboard input, no pagers, no editors. If a command or background job shows no output for 5 minutes, stop it and decide again; do not keep waiting.
6. Keep to the time budget for your step, given below. When you pass it, stop and report blocked with where you are and what is left, instead of pushing on.

The coding guidelines:
"""
${GUIDELINES}
"""`;

// With the model "auto" each step gets the model that fits it. The strong model goes where a
// mistake is expensive (a wrong spec, wrong code, a missed bug); the cheaper one where the
// work is mostly running things and writing up. Claude only: the names are Claude Code's.
const STEP_MODELS = { understand: 'opus', builder: 'opus', reviewer: 'opus', fixer: 'opus', finisher: 'sonnet', planner: 'opus', worker: 'opus', integrator: 'opus', judge: 'opus' };
const TEST_MODEL = 'sonnet'; // the self-test subagent
const autoModels = (run) => run?.options?.model === 'auto' && isClaude(run.options.agent);
/** The model a role of this run is launched with. */
// A role of a parallel branch ("builder-a", "worker-b") gets the model of its kind.
export const modelFor = (run, role) => (run.options.model === 'auto' ? (isClaude(run.options.agent) ? STEP_MODELS[role.replace(/-[a-c]$/, '')] || null : null) : run.options.model || null);

const BUDGET_MINUTES = { understand: 15, build: 30, selftest: 30, pr: 10, review: 30, fix: 30, finish: 10, plan: 10, worker: 30, integrate: 30, judge: 15 };
const budget = (stage) => `Time budget for this step: ${BUDGET_MINUTES[stage]} minutes.`;

const STATUS_ASK = `The dashboard has seen no activity from you for a while. If a command or a background job is hanging, stop it now. Do not start or wait for a full test suite; the tests that cover your change are enough, CI runs the rest. Finish the step and end your turn with the json block you were asked for, or report blocked.`;

const PROMPTS = {
  understand: (task, route) => `You are the first step of a development workflow in this repository. Your only job now is to understand a task well enough that another agent can build it without guessing. Do not change any file.

${WORK_RULES}
${budget('understand')}

The task, in the user's words:
"""
${task}
"""

Read the code, AGENTS.md / CLAUDE.md and anything else you need. Then ask the user every question whose answer would change what gets built: scope, behaviour in edge cases, UI wording, where it lives, what is out of scope, how it should be tested. Ask as many as you need, but only real questions; do not ask what the code already answers. You may ask several rounds.

When nothing is left to ask, write the spec: what to build, where, acceptance criteria, what is out of scope, and how to test it.
${route ? `\n${routerText()}\n` : ''}
${REPLY_RULE([
    '{"event":"questions","questions":["<question>", "..."]}',
    `{"event":"understood","title":"<short title>","branch":"<kebab-case branch name, like feat/short-name or fix/short-name>","spec":"<the full spec, markdown>"${route ? ',"pattern":"<pattern id>","patternReason":"<one sentence>"' : ''}}`,
  ])}`,

  build: (run) => `You are the builder in a development workflow. You are in a fresh worktree on a new branch "${run.worktree.branch}" cut from the latest main. Implement the task below completely: the feature or the bug fix, with tests where the repository expects them. Follow AGENTS.md / CLAUDE.md.

${WORK_RULES}
${budget('build')}

Task: ${run.title}

Spec, agreed with the user:
"""
${run.spec}
"""

Rules for this whole workflow:
- Commit locally as you go. Do NOT push and do NOT open a pull request until you are told to.
- You will get further instructions in this same session after each step: self-test, pull request, then bug fixes.

For now: implement it, run the tests that cover your change (not the whole suite), commit, and stop when the implementation is complete.

${REPLY_RULE(['{"event":"built","summary":"<what you built and which files>"}'])}`,

  selftest: (run) => `Next step: have your work tested end to end, as a user would use it. ${budget('selftest')} The earlier rules still hold: this means using the app, not running the automated end-to-end suite.

Do not do the testing in this session. Your context is full of the build, and test output would fill it further. Hand the testing to a subagent (your harness's subagent or task tool${autoModels(run) ? `; run it on the model "${TEST_MODEL}"` : ''}). Only if your harness has no subagents, do the testing yourself.

Give the subagent a brief that stands on its own and is as short as it can be. It knows nothing of this conversation, so the brief holds all of this and nothing else:
- What changed, in two or three sentences, and where to look in the app.
- How to start the app: the UI with the beta build dev profile, and the exact command you worked out from the repository. Never the user's everyday profile.
- What to check: a numbered list covering the main path, the edge cases in the spec and anything nearby you might have broken, each with its expected result.
- Browser rule: if a browser is needed, use Brave; open a NEW Brave window in debug mode (its own remote debugging port and its own temporary user data directory) and drive that; never touch the user's existing Brave windows or profile.
- The limits: change no code, one test run at a time, no command that waits for input, stop after ${BUDGET_MINUTES.selftest} minutes.
- What to send back, briefly: for each numbered check, pass or fail with what it saw; paths of screenshots of the working result (light and dark if the repository asks for both); and how to reach the app, which it leaves running if the user can use it for manual testing.

Then:
1. Fix what the subagent found, and have the failed checks tested again (a new subagent, same kind of short brief) until they pass.
2. Keep the screenshot paths; they go into the pull request later.
3. Write a manual test checklist for the user: concrete steps with the expected result of each, covering what a person should verify by hand.

${REPLY_RULE(['{"event":"tested","summary":"<what was tested and the result>","howToRun":"<how the user opens the app to test by hand>","checklist":["<step and expected result>", "..."]}'])}`,

  manualProblem: (problem) => `The user is testing by hand and sent this back to you. It may be a problem to fix, or only a question:
"""
${problem}
"""
You decide what it needs. ${budget('selftest')}
- If it is a question, or needs no change to the code: answer it, change nothing, and do not test again. Leave "checklist" out of your report, so the user keeps the checklist and the ticks they have.
- If it needs a change: make it and commit. Then decide whether it needs testing end to end again. A change to how the app behaves does: have it tested the same way as before (a subagent with a short brief). A change that cannot alter behaviour, such as wording or a comment, does not.
- After a change, send the whole manual checklist again, updated for what changed.

${REPLY_RULE(['{"event":"tested","answer":"<your answer to the user, in plain words: what was wrong and what you did, or the answer to their question>","changed":<true if you changed code, else false>,"retested":<true if you had it tested end to end again, else false>,"summary":"<what was tested and the result; leave out when nothing changed>","howToRun":"<how the user opens the app>","checklist":["<step and expected result>", "..."]}'])}`,

  openPr: (run) => `${run?.manualSkipped ? 'The user chose to skip manual testing.' : 'The user finished manual testing and everything passed.'} Now open the pull request. ${budget('pr')}

1. Push the branch.
2. Open a DRAFT pull request against the branch this one was created from (the repository's default branch) with a proper description:
   - what changed and why;
   - how it was tested (automated, your end-to-end run, and ${run?.manualSkipped ? 'that the user skipped testing by hand' : 'that the user tested by hand'});
   - screenshots, attached the way this repository does it;
   - a section "What to verify when reviewing": the specific things a reviewer should check.
3. Follow the repository's own rules for pull requests (title format, no extra attribution lines, and so on).

${REPLY_RULE(['{"event":"pr_opened","url":"<pull request URL>"}'])}`,

  review: (run) => `You are the bug hunter in a development workflow. Your sole purpose is to review and test one pull request and find bugs in it. You are in the worktree that has its branch checked out.

${WORK_RULES}
${budget('review')}

Pull request: ${run.pr.url}
Task it implements: ${run.title}

Spec:
"""
${run.spec}
"""

Do all of this:
- Read the full diff and enough surrounding code to judge it. Look for logic errors, missed edge cases, broken callers, regressions, security problems, and gaps against the spec.
- Run it: start the app with the beta build dev profile and test the change end to end. If you need a browser, open a NEW Brave window in debug mode with its own temporary user data directory; never touch the user's existing windows.
- Check the "What to verify when reviewing" list in the pull request description.
- Verify each bug before you report it. Report real bugs only, not style preferences.

Do NOT change code, do NOT push, and do NOT post anything on GitHub. Your findings go only into your reply; another agent will fix them and you will be asked to check again.

${REPLY_RULE(['{"event":"review","bugs":[{"title":"<short>","where":"<file:line or screen>","detail":"<what is wrong, how to reproduce, what is expected>"}]}   (an empty "bugs" list means you found nothing)'])}`,

  // A new session for each round of fixes: it starts from the spec, the diff and the bugs, not from the whole history of the build.
  fixer: (run, bugs) => `You are the bug fixer in a development workflow. You are in the worktree on branch "${run.worktree.branch}", whose pull request is ${run.pr.url}. Another agent built it; you were not there. Read the pull request's diff against its base branch first to see what was built.

${WORK_RULES}

Task: ${run.title}

Spec, agreed with the user:
"""
${run.spec}
"""

${PROMPTS.fix(run, bugs)}`,

  fix: (run, bugs) => `The bug hunter reviewed and tested the pull request (round ${run.round} of ${MAX_ROUNDS}) and found these bugs:

${JSON.stringify(bugs, null, 2)}

Fix every one of them. If you are sure one is not a bug, say why in your summary instead. ${budget('fix')} The time spent waiting for CI does not count. Then:
1. Test the fixes end to end, with the tests that cover them; CI runs the full suite.
2. Commit and push.
3. Make CI green: watch the checks on the pull request and fix whatever fails, until they pass.
4. Update the pull request description if the change or the screenshots are no longer accurate.

${REPLY_RULE(['{"event":"fixed","summary":"<what you fixed, per bug>","ciGreen":true}'])}`,

  rereview: (run, summary) => `Round ${run.round} of ${MAX_ROUNDS}. The fixer says the bugs are fixed and pushed:
"""
${summary}
"""
Pull the latest branch state, then check each earlier bug is really fixed, and look for new bugs the fixes introduced. Same rules as before: test it for real, change nothing, post nothing. ${budget('review')}

${REPLY_RULE(['{"event":"review","bugs":[{"title":"<short>","where":"<file:line or screen>","detail":"<what is wrong, how to reproduce, what is expected>"}]}   (an empty "bugs" list means you found nothing)'])}`,

  finish: (run) => `You are the last step of a development workflow. Make this pull request ready for review: ${run.pr.url}

${WORK_RULES}
${budget('finish')} The time spent waiting for CI does not count.

It was built, tested end to end, ${run.manualSkipped ? 'not tested by hand (the user skipped manual testing)' : 'tested by hand by the user'}, ${finishHistory(run)}

1. Confirm CI is green on the latest commit. If something fails, fix it and push.
2. Make sure the description is accurate for the final state: what changed, how it was tested, screenshots, and "What to verify when reviewing".
3. Mark the pull request ready for review (it is a draft now).

Do not merge it.

${REPLY_RULE(['{"event":"ready","url":"<pull request URL>"}'])}`,

  plan: (run) => `You are the orchestrator in a development workflow. You are in the worktree on branch "${run.worktree.branch}", cut from the latest main. Do not change any file: your only job is a plan.

${WORK_RULES}
${budget('plan')}

Task: ${run.title}

Spec, agreed with the user:
"""
${run.spec}
"""

Split the work into ${MIN_PARALLEL} or ${MAX_PARALLEL} subtasks that separate workers can build at the same time, each in its own worktree and branch, without seeing each other's work. Each subtask owns a list of files or folders that no other subtask touches; shared files (a common module, a changelog) belong to exactly one subtask. Each brief must stand on its own: what to build, where, and how to test it. If the work cannot be split that way, return a single subtask; the run then continues with one builder.

${REPLY_RULE(['{"event":"planned","subtasks":[{"title":"<short>","brief":"<what to build and how to test it>","files":["<path>", "..."]}]}'])}`,

  worker: (run, branch) => `You are worker ${branch.key} in a development workflow. You are in a fresh worktree on a new branch "${branch.worktree.branch}" cut from the latest main. Other workers build the other parts of the task at the same time, in their own worktrees; an integrator merges every branch afterwards. Build only your subtask, and change only the files it owns. Follow AGENTS.md / CLAUDE.md.

${WORK_RULES}
${budget('worker')}

Your subtask: ${branch.title}
"""
${branch.brief}
"""
Files it owns: ${(branch.files || []).join(', ')}

The whole spec, for context only:
"""
${run.spec}
"""

Commit locally. Do NOT push and do NOT open a pull request. Run the tests that cover your change (not the whole suite), commit, and stop when your subtask is complete.

${REPLY_RULE(['{"event":"built","summary":"<what you built and which files>"}'])}`,

  integrate: (run) => `You are the integrator in a development workflow. You are in the worktree on branch "${run.worktree.branch}". Workers built parts of the task in parallel, each on its own local branch of this repository:
${(run.branches || []).map((branch) => `- ${branch.worktree.branch}: ${branch.title}. ${branch.summary || ''}`).join('\n')}

${WORK_RULES}
${budget('integrate')}

Task: ${run.title}

Spec, agreed with the user:
"""
${run.spec}
"""

1. Merge every worker branch into "${run.worktree.branch}". Resolve merge conflicts yourself; report blocked only if you cannot.
2. Check the parts fit together and the spec is met as a whole; fix what the merge broke, and fill any gap between the parts.
3. Run the tests that cover the change (not the whole suite) and commit.

Do NOT push and do NOT open a pull request until you are told to. You will get further instructions in this same session after each step: self-test, pull request, then bug fixes.

${REPLY_RULE(['{"event":"integrated","summary":"<what was merged, conflicts resolved and anything you fixed>"}'])}`,

  judge: (run, built) => `You are the judge in a development workflow. ${built.length} builders built the same spec, each in its own worktree and branch. Pick the best one. Do not change any file.

${WORK_RULES}
${budget('judge')}

Task: ${run.title}

Spec, agreed with the user:
"""
${run.spec}
"""

Candidates:
${built.map((branch) => `- "${branch.key}": branch ${branch.worktree.branch}, worktree ${branch.worktree.path}. The builder says: ${branch.summary || '(no summary)'}`).join('\n')}

1. In each candidate's worktree, run the tests that cover its change. Drop every candidate whose tests fail.
2. Compare the diffs of the rest against their base branch: correctness against the spec, edge cases, simplicity, and fit with the code around it.
3. Pick one, with a reason. If every candidate fails its tests, report blocked.

${REPLY_RULE(['{"event":"judged","winner":"<candidate key>","reason":"<why it is the best>","failedTests":["<keys of candidates whose tests failed>"]}'])}`,
};

/** The finishing agent's account of the bug hunt. Unchanged for a run that hunted to the end. */
function finishHistory(run) {
  if (!run.round) return 'and has no separate bug hunt in its pattern (Prompt Chaining).';
  const hunted = `and went through ${run.round} round${run.round === 1 ? '' : 's'} of bug hunting.`;
  if (run.cleanExit) return `${hunted} The bug hunter found nothing in its last pass.`;
  if (run.loopEnded) return `${hunted} The run changed to Prompt Chaining, which ended the bug hunt early, so the last fixes were not re-checked by the bug hunter; say so in the description.`;
  return `${hunted} It reached the limit of ${MAX_ROUNDS} rounds, so the last fixes were not re-checked by the bug hunter; say so in the description.`;
}

const NUDGE = `The dashboard could not read a result from your last message. End your turn with the fenced json block you were asked for, and nothing after it.`;

// ---- reading what an agent said --------------------------------------------

/** Pulls the event out of an agent's final message. Exported for tests. */
export function parseEvent(text) {
  if (!text) return null;
  const candidates = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((match) => match[1]);
  // Agents sometimes forget the fence; take the last object that mentions an event.
  const bare = text.lastIndexOf('{"event"');
  if (bare !== -1) candidates.push(text.slice(bare));
  for (const candidate of candidates.reverse()) {
    try {
      const value = JSON.parse(candidate.trim());
      if (value && typeof value.event === 'string') return value;
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

// How long a finished turn must stay quiet before it is trusted over Orca's "working".
const TURN_SETTLE_MS = 30_000;

/**
 * The full text of an agent's last message, read from Claude Code's own session
 * file. Orca's `agent read` shortens long messages, which would cut a spec or a
 * bug list in half. The session file is found by a marker placed in the prompt.
 */
export function lastMessageFromTranscript(cwd, marker, knownFile, since) {
  let file = knownFile && existsSync(knownFile) ? knownFile : null;
  if (!file) {
    const root = join(homedir(), '.claude', 'projects');
    // Claude Code names a project folder after its path, with every other character turned into "-".
    const own = join(root, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    let newest = 0;
    const folders = existsSync(own) ? [own] : existsSync(root) ? readdirSync(root).map((name) => join(root, name)) : [];
    for (const folder of folders) {
      for (const name of readdirSync(folder).filter((entry) => entry.endsWith('.jsonl'))) {
        const candidate = join(folder, name);
        // A session resumed after a restart continues in a new file, so the newest match wins.
        const changed = statSync(candidate).mtimeMs;
        if (changed >= since - 60_000 && changed > newest && readFileSync(candidate, 'utf8').includes(marker)) [file, newest] = [candidate, changed];
      }
      if (file) break;
    }
  }
  if (!file) return { file: null, text: null };
  let text = null;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.includes('"assistant"')) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.type !== 'assistant' || entry.isSidechain) continue;
      const said = (entry.message?.content || []).filter((part) => part.type === 'text').map((part) => part.text).join('');
      if (said.trim()) text = said;
    } catch {
      /* a line still being written */
    }
  }
  return { file, text };
}

/**
 * When the agent's last turn ended, read from the session file, or null while a
 * turn is still running. Orca sometimes misses the end of a turn and keeps
 * reporting "working"; Claude Code's own record of the turn is the second opinion.
 */
export function turnEndedAt(file) {
  if (!file || !existsSync(file)) return null;
  const lines = readFileSync(file, 'utf8').split('\n');
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    if (!line.includes('"timestamp"')) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.isSidechain) continue;
      if (entry.type === 'system' && entry.subtype === 'turn_duration') return Date.parse(entry.timestamp) || null;
      // Anything the agent or its tools wrote after the last finished turn means a turn is running.
      if (entry.type === 'assistant' || entry.type === 'user') return null;
    } catch {
      /* a line still being written */
    }
  }
  return null;
}

const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'task';
const cleanBranch = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9/._-]+/g, '-').replace(/^[-/]+|[-/.]+$/g, '').slice(0, 60);

/**
 * Runs started before the agent and model could be chosen have neither on
 * record. They all ran on Claude; the model is the one their sessions report.
 * "claude-opus-5-5" is kept as "opus", the name the picker uses for that family.
 */
export function describeOldRun(run) {
  run.options ??= {};
  // Runs from before patterns existed followed what is now Evaluator-Optimizer. (An Auto run still being understood has null.)
  if (run.pattern === undefined) run.pattern = FALLBACK;
  if (run.options.agent) return run;
  run.options.agent = 'claude';
  const used = ['builder', 'understand', 'reviewer', 'finisher'].map((role) => run.sessions?.[role]?.model).find(Boolean);
  run.options.model ??= used ? used.match(/^claude-(fable|opus|sonnet|haiku)-/)?.[1] || used : null; // a model already on record stays
  return run;
}

// ---- the engine -------------------------------------------------------------

export class Workflows {
  /**
   * @param {string} file where runs are saved
   * @param {() => {agents: object[], worktrees: object[], repos: object[]}} world the latest Orca snapshot
   * @param {() => Promise<void>} refreshWorld reads Orca again
   * @param {() => {free: number, memoryOk: boolean}} [room] free agent slots and whether memory allows more agents
   */
  constructor(file, world, refreshWorld, room = () => ({ free: MAX_PARALLEL, memoryOk: true })) {
    this.file = file;
    this.world = world;
    this.refreshWorld = refreshWorld;
    this.room = room;
    this.busy = new Set(); // run ids with a step in progress
    mkdirSync(dirname(file), { recursive: true });
    this.runs = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
    for (const run of this.runs) describeOldRun(run);
  }

  save() {
    // When each stage began, for the durations in the page's graph.
    for (const run of this.runs) {
      run.timeline ??= [];
      if (run.timeline.at(-1)?.stage !== run.stage) run.timeline.push({ stage: run.stage, at: Date.now() });
    }
    writeFileSync(this.file, JSON.stringify(this.runs, null, 2));
  }

  get(id) {
    const run = this.runs.find((item) => item.id === id);
    if (!run) throw Object.assign(new Error('Unknown workflow run'), { status: 400 });
    return run;
  }

  /** Runs as the page shows them, with what the current agent is doing. */
  list() {
    return this.runs.map((run) => {
      // Remember each agent's session title and workspace, so a step still shows them after its session closes.
      for (const [role, handle] of Object.entries(run.agents)) {
        const seen = this.world().agents.find((item) => item.handle === handle);
        if (!seen) continue;
        run.sessions[role] ??= {};
        run.sessions[role].title = seen.title;
        const used = this.world().stats?.agents[seen.id];
        run.sessions[role].model = used?.model || run.sessions[role].model || modelFor(run, role);
        // Kept per session so the total survives the session closing. Includes the subagents it started.
        if (used?.tokens != null) run.sessions[role].tokens = used.tokens;
        run.sessions[role].workspace = this.world().worktrees.find((worktree) => worktree.id === seen.worktreeId)?.name || run.sessions[role].workspace || null;
      }
      // Runs from before a project could be chosen ran in the default one.
      if (!run.project) {
        const repo = this.world().repos?.find((item) => item.remote === DEFAULT_REMOTE);
        if (repo) run.project = { id: repo.id, name: repo.name, remote: repo.remote };
      }
      const agent = this.agentOf(run);
      const pattern = run.pattern ? patternOf(run.pattern) : null;
      return {
        ...run,
        atWork: this.atWork(run),
        // An Auto run shows today's flow until its first agent has chosen.
        steps: (pattern || patternOf(FALLBACK)).steps.map((id) => ({ id, ...STEPS[id] })),
        patternInfo: pattern ? { id: pattern.id, name: pattern.name, bugHunt: pattern.bugHunt } : null,
        patternChoices: CHOICES.filter((choice) => choice.id !== 'auto').map((choice) => ({ id: choice.id, name: choice.name, refused: changeProblem(run, choice.id) })),
        branches: (run.branches || []).map((branch) => {
          const seen = this.world().agents.find((item) => item.handle === run.agents[branch.role]);
          return { ...branch, live: seen ? { state: seen.state, agentId: seen.id, title: seen.title, updatedAt: seen.updatedAt } : null };
        }),
        budgets: BUDGET_MINUTES,
        tokens: (run.spent || 0) + Object.values(run.sessions).reduce((sum, session) => sum + (session.tokens || 0), 0),
        live: agent
          ? { title: agent.title, workspace: this.world().worktrees.find((worktree) => worktree.id === agent.worktreeId)?.name || null, toolInput: agent.toolInput, since: agent.stateStartedAt, updatedAt: agent.updatedAt, agentId: agent.id, state: agent.state, needsYou: agent.state === 'blocked' || agent.state === 'waiting' || !!agent.wait, tool: agent.state === 'working' ? agent.tool : null, message: agent.lastMessage?.replace(/\s+/g, ' ').slice(0, 240) || null, children: agent.children }
          : null,
      };
    });
  }

  /** The agent the run is waiting on right now. */
  roleOf(run) {
    return { understand: 'understand', build: 'builder', selftest: 'builder', pr: 'builder', fix: 'fixer', review: 'reviewer', finish: 'finisher', plan: 'planner', judge: 'judge', integrate: 'integrator' }[run.stage] || null;
  }
  /** How many of the run's agents are at work: one per working branch in a parallel step, else one or none. */
  atWork(run) {
    if (PARALLEL_STAGES.has(run.stage)) return (run.branches || []).filter((branch) => branch.state === 'working').length;
    return AGENT_AT_WORK.includes(run.stage) ? 1 : 0;
  }
  /** The roles that are expected to report now: the branches of a parallel step, or the step's one role. */
  rolesNow(run) {
    if (PARALLEL_STAGES.has(run.stage)) return (run.branches || []).filter((branch) => branch.state === 'working').map((branch) => branch.role);
    return [this.roleOf(run)].filter(Boolean);
  }
  branchOf(run, role) {
    return (run.branches || []).find((branch) => branch.role === role) || null;
  }
  agentOf(run) {
    const handle = run.agents[this.roleOf(run)];
    return handle ? this.world().agents.find((agent) => agent.handle === handle) : null;
  }

  note(run, text) {
    run.log.push({ at: Date.now(), text });
    run.updatedAt = Date.now();
    this.save();
  }

  async launch(run, role, selector, prompt) {
    // The marker lets the server find this session's file later; see lastMessageFromTranscript.
    const marker = `[orca-deck ${run.id} ${role}]`;
    const cwd = this.world().worktrees.find((worktree) => worktree.selector === selector)?.path;
    // Every step of a run uses the harness the run was started with, and its model (or, with "auto", the step's own).
    const result = await orca(launchArgs({ agent: run.options.agent, model: modelFor(run, role) }, selector, `${marker}\n${prompt}`));
    // Tokens of a session this one replaces (a fixer of an earlier round) stay in the run's total.
    run.spent = (run.spent || 0) + (run.sessions[role]?.tokens || 0);
    run.sessions[role] = { marker, cwd, file: null };
    if (!result.outcome?.handle) throw new Error('Orca started the agent without a terminal, so it cannot be followed');
    run.agents[role] = result.outcome.handle;
    run.sentAt = Date.now();
    run.missedStop = false;
    run.stuck = false;
  }

  // `mark` holds when the message was sent: the run, or for a branch of a parallel step the branch.
  async tell(run, role, text, mark = run) {
    // Marked as sent before the send is awaited: while it is on its way, a poll would otherwise
    // read the agent's previous answer as the reply to this message (it once showed the same
    // questions twice, and the empty second form sent "no answer" for every question).
    mark.sentAt = Date.now();
    await orca(['terminal', 'send', '--terminal', run.agents[role], '--text', text, '--enter']);
    mark.sentAt = Date.now();
    mark.missedStop = false;
    mark.stuck = false;
  }

  /** Hands one role's session to another, so the next step continues in it (the judge's winner, the integrator). */
  promote(run, from, to) {
    run.agents[to] = run.agents[from];
    run.sessions[to] = run.sessions[from];
    delete run.agents[from];
    delete run.sessions[from];
  }

  async close(run, role) {
    if (!run.agents[role]) return;
    await closeSession(run.agents[role]).catch(() => {});
    delete run.agents[role];
  }

  /**
   * The Orca projects a workflow can run in: git repositories with a GitHub
   * remote (the workflow ends in a pull request) and a main checkout to start from.
   */
  projects(world = this.world()) {
    const { repos, worktrees } = world;
    return repos
      .filter((repo) => repo.remote && worktrees.some((worktree) => worktree.repoId === repo.id && worktree.isMain))
      .map((repo) => ({ id: repo.id, name: repo.name, remote: repo.remote, default: repo.remote === DEFAULT_REMOTE }));
  }

  /** The repository and main checkout of a project, by id; without an id, the default project. */
  repo(projectId) {
    const { repos, worktrees } = this.world();
    const repo = projectId ? repos.find((item) => item.id === projectId) : repos.find((item) => item.remote === DEFAULT_REMOTE);
    const main = repo && worktrees.find((worktree) => worktree.repoId === repo.id && worktree.isMain);
    if (!repo) throw Object.assign(new Error(projectId ? 'Orca no longer has that project' : `Orca has no project for ${DEFAULT_REMOTE}; choose a project`), { status: 400 });
    if (!main) throw Object.assign(new Error(`Orca has no main checkout of ${repo.name}`), { status: 400 });
    if (!repo.remote) throw Object.assign(new Error(`${repo.name} has no GitHub remote, so a workflow could not open its pull request`), { status: 400 });
    return { repo, main };
  }

  // ---- things the user does ----

  async start({ task, skipPermissions, askBeforePr, title, ticket, runner, project, pattern }) {
    if (typeof task !== 'string' || !task.trim()) throw Object.assign(new Error('Describe the task first'), { status: 400 });
    const { repo, main } = this.repo(project);
    const run = {
      id: `wf-${Date.now().toString(36)}`,
      task: task.trim(),
      title: (title || task.trim().split('\n')[0]).slice(0, 80),
      ticket: ticket || null, // the Jira ticket this run was started from
      project: { id: repo.id, name: repo.name, remote: repo.remote }, // the Orca project every step works in

      options: { skipPermissions: !!skipPermissions, askBeforePr: askBeforePr !== false, agent: runner?.agent || 'claude', model: runner?.model || null, pattern: isPattern(pattern) ? pattern : 'auto' },
      // With Auto the first agent picks the pattern ("agent"); otherwise it is the user's choice.
      pattern: isPattern(pattern) ? pattern : null,
      patternBy: isPattern(pattern) ? 'user' : 'agent',
      stage: 'understand',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      agents: {},
      sessions: {}, // per role: where Claude Code keeps that session's transcript
      rounds: [], // one entry of questions and answers per round of stage 1
      checklist: [],
      round: 0,
      bugs: [], // one list of bugs per review pass
      log: [],
    };
    await this.launch(run, 'understand', main.selector, PROMPTS.understand(run.task, run.patternBy === 'agent'));
    this.runs.unshift(run);
    this.note(run, `Started${run.pattern ? ` with ${patternOf(run.pattern).name}` : ' on Auto: the first agent picks the pattern'}. An agent is reading the code to understand the task.`);
    return run;
  }

  async answer({ id, answers }) {
    const run = this.get(id);
    const round = run.rounds.at(-1);
    if (run.stage !== 'questions' || !round) throw Object.assign(new Error('There are no open questions'), { status: 400 });
    round.answers = round.questions.map((_, index) => String(answers?.[index] ?? '').trim());
    const text = `The user answered:\n\n${round.questions.map((question, index) => `Q: ${question}\nA: ${round.answers[index] || '(no answer; use your judgement and state the assumption in the spec)'}`).join('\n\n')}\n\nAsk more if you still need to, otherwise write the spec. End with the json block as before.`;
    run.stage = 'understand';
    await this.tell(run, 'understand', text);
    this.note(run, 'Answers sent to the agent.');
  }

  check({ id, index, done }) {
    const run = this.get(id);
    if (!run.checklist[index]) throw Object.assign(new Error('Unknown checklist item'), { status: 400 });
    run.checklist[index].done = !!done;
    run.updatedAt = Date.now();
    this.save();
    // Without the "ask me" option, the last tick is the go-ahead.
    if (!run.options.askBeforePr && run.stage === 'manual' && run.checklist.every((item) => item.done)) return this.createPr({ id });
  }

  async createPr({ id }) {
    const run = this.get(id);
    if (run.stage !== 'manual') throw Object.assign(new Error('This run is not at manual testing'), { status: 400 });
    if (!run.manualSkipped && !run.checklist.every((item) => item.done)) throw Object.assign(new Error('Tick every checklist item first'), { status: 400 });
    run.stage = nextStage(run.pattern, { event: 'manual-passed' });
    await this.tell(run, 'builder', PROMPTS.openPr(run));
    this.note(run, run.manualSkipped ? 'Manual testing skipped. The builder is opening the draft pull request.' : 'Manual testing passed. The builder is opening the draft pull request.');
  }

  /** The user skips manual testing: the run goes on as if every item were ticked. Only ever done by the user's button. */
  async skipManual({ id }) {
    const run = this.get(id);
    if (run.stage !== 'manual') throw Object.assign(new Error('This run is not at manual testing'), { status: 400 });
    run.manualSkipped = true;
    this.note(run, 'You skipped manual testing.');
    if (!run.options.askBeforePr) return this.createPr({ id });
  }

  /** Changes the run's pattern, where that is safe. See changeProblem in patterns.mjs for the rules. */
  async changePattern({ id, pattern }) {
    const run = this.get(id);
    const problem = changeProblem(run, pattern);
    if (problem) throw Object.assign(new Error(problem), { status: 400 });
    const from = run.pattern ? patternOf(run.pattern).name : 'Auto';
    run.pattern = pattern;
    run.patternBy = 'user';
    run.patternReason = null;
    let then = '';
    if (patternOf(pattern).bugHunt && run.stage === 'finish' && run.round < MAX_ROUNDS) {
      // The pull request is open and the finisher was about to mark it ready: hunt for bugs first.
      await this.close(run, 'finisher');
      run.round += 1;
      run.loopEnded = false;
      run.stage = 'review';
      await this.close(run, 'reviewer');
      await this.launch(run, 'reviewer', run.worktree.selector, PROMPTS.review(run));
      then = ' The finishing session was closed and a separate agent is hunting for bugs.';
    } else if (!patternOf(pattern).bugHunt && ['review', 'fix'].includes(run.stage)) {
      run.loopEnded = true;
      then = ' The bug hunt ends after this round.';
    } else if (patternOf(pattern).bugHunt) run.loopEnded = false;
    this.note(run, `Pattern changed from ${from} to ${patternOf(pattern).name}.${then}`);
  }

  async reportProblem({ id, problem }) {
    const run = this.get(id);
    if (run.stage !== 'manual' || !String(problem || '').trim()) throw Object.assign(new Error('Describe the problem you found'), { status: 400 });
    await this.tell(run, 'builder', PROMPTS.manualProblem(problem.trim()));
    // Back to the builder, which decides whether its answer needs a change and another test.
    run.stage = 'build';
    run.reply = null;
    // A skip covered the checklist the user had; the builder's answer needs fresh ticks or a fresh skip.
    run.manualSkipped = false;
    // Kept so the page can show what was sent back while the builder works on it.
    run.problem = { text: problem.trim(), at: Date.now() };
    run.problems = (run.problems || 0) + 1;
    this.note(run, `You reported a problem: ${problem.trim().slice(0, 200)}`);
  }

  /** Asks an agent that has gone quiet to stop whatever hangs and report. */
  async askStatus({ id }) {
    const run = this.get(id);
    const roles = this.rolesNow(run).filter((role) => this.isOpen(run, role));
    if (!roles.length) throw Object.assign(new Error('No agent is working on this run'), { status: 400 });
    for (const role of roles) await orca(['terminal', 'send', '--terminal', run.agents[role], '--text', STATUS_ASK, '--enter']);
    this.note(run, roles.length > 1 ? `Asked ${roles.length} agents to stop what hangs and report.` : 'Asked the quiet agent to stop what hangs and report.');
  }

  isOpen(run, role) {
    return !!run.agents[role] && this.world().agents.some((agent) => agent.handle === run.agents[role]);
  }

  /** What a branch of a parallel step was told to do. */
  branchPrompt(run, branch) {
    return branch.role.startsWith('worker') ? PROMPTS.worker(run, branch) : PROMPTS.build({ ...run, worktree: branch.worktree });
  }

  /** Sends the current step's instructions to its agent again, for when it stopped without doing the step. */
  async resend({ id }) {
    const run = this.get(id);
    if (PARALLEL_STAGES.has(run.stage)) {
      const stuck = (run.branches || []).filter((branch) => branch.mismatch && this.isOpen(run, branch.role));
      if (!stuck.length) throw Object.assign(new Error('No agent is open for this step'), { status: 400 });
      for (const branch of stuck) {
        branch.mismatch = false;
        branch.state = 'working';
        await this.tell(run, branch.role, `Your last report did not belong to the step this workflow is on. Do this step now, and report with the json block it asks for.\n\n${this.branchPrompt(run, branch)}`, branch);
      }
      run.mismatch = false;
      run.stuck = false;
      return this.note(run, "Sent the step's instructions to the agents again.");
    }
    const role = this.roleOf(run);
    if (!role || !this.agentOf(run)) throw Object.assign(new Error('No agent is open for this step'), { status: 400 });
    const text = {
      build: () => (run.problem ? PROMPTS.manualProblem(run.problem.text) : PROMPTS.build(run)),
      selftest: () => PROMPTS.selftest(run),
      pr: () => PROMPTS.openPr(run),
      plan: () => PROMPTS.plan(run),
      judge: () => PROMPTS.judge(run, (run.branches || []).filter((branch) => branch.state === 'built')),
      integrate: () => PROMPTS.integrate(run),
      fix: () => PROMPTS.fix(run, run.bugs.at(-1) || []),
      review: () => (run.round > 1 ? PROMPTS.rereview(run, run.fixSummary) : PROMPTS.review(run)),
      finish: () => PROMPTS.finish(run),
    }[run.stage];
    if (!text) throw Object.assign(new Error('This step has no instructions to send again'), { status: 400 });
    run.mismatch = false;
    await this.tell(run, role, `Your last report did not belong to the step this workflow is on. Do this step now, and report with the json block it asks for.\n\n${text()}`);
    this.note(run, "Sent the step's instructions to the agent again.");
  }

  async nudge({ id }) {
    const run = this.get(id);
    if (PARALLEL_STAGES.has(run.stage)) {
      const stuck = (run.branches || []).filter((branch) => branch.stuck && this.isOpen(run, branch.role));
      if (!stuck.length) throw Object.assign(new Error('No agent is working on this run'), { status: 400 });
      for (const branch of stuck) {
        branch.state = 'working';
        await this.tell(run, branch.role, NUDGE, branch);
      }
      run.stuck = false;
      return this.note(run, 'Asked the agents again to send their result.');
    }
    const role = this.roleOf(run);
    if (!role) throw Object.assign(new Error('No agent is working on this run'), { status: 400 });
    await this.tell(run, role, NUDGE);
    this.note(run, 'Asked the agent to send its result again.');
  }

  async cancel({ id }) {
    const run = this.get(id);
    run.lastStage = run.stage;
    run.stage = 'cancelled';
    for (const role of Object.keys(run.agents)) await this.close(run, role);
    this.note(run, 'Cancelled. Agent sessions were closed; the worktree was left as it is.');
  }

  async remove({ id }) {
    // A failed run still has its agent sessions open; removing it must not leave them behind.
    const gone = this.get(id);
    for (const role of Object.keys(gone.agents)) await this.close(gone, role);
    this.runs = this.runs.filter((run) => run.id !== id);
    this.save();
  }

  // ---- things that happen when an agent finishes a turn ----

  /** Called after every Orca read. Advances each run whose agent has stopped with a result. */
  /**
   * Orca gives a session a new terminal when it reopens it, for example after
   * Orca itself was restarted. Finds the run's agent again in its workspace, by
   * its session title, and follows the new terminal.
   */
  reattach(run) {
    const role = this.roleOf(run);
    const session = run.sessions[role];
    if (!role || !session?.cwd) return;
    const { agents, worktrees } = this.world();
    if (!agents.length || agents.some((agent) => agent.handle === run.agents[role])) return;
    const worktree = worktrees.find((item) => item.path === session.cwd);
    const there = agents.filter((agent) => agent.handle && agent.worktreeId === worktree?.id);
    const again = there.find((agent) => session.title && agent.title === session.title) || (there.length === 1 ? there[0] : null);
    if (!again) return;
    run.agents[role] = again.handle;
    session.file = null; // the reopened session may write to a new file
    run.sentAt = Math.min(run.sentAt, again.stateStartedAt - 1); // its next stop counts as the answer
    run.stuck = false;
    this.note(run, `The ${role} session was reopened in Orca ("${again.title}"). Following it again.`);
  }

  /** Starts a new agent for the step a run is on, when its session is gone for good. It continues from what is in the worktree. */
  async restart({ id }) {
    const run = this.get(id);
    if (PARALLEL_STAGES.has(run.stage)) {
      if (!run.branches?.length) throw Object.assign(new Error(run.waiting || 'This step is waiting for free agent slots'), { status: 400 });
      // Every branch whose session is gone, or that reported blocked, starts again in its own worktree.
      const lost = run.branches.filter((branch) => branch.state !== 'built' && (branch.state === 'blocked' || !this.isOpen(run, branch.role)));
      if (!lost.length) throw Object.assign(new Error('The agents for this step are still open in Orca'), { status: 400 });
      for (const branch of lost) {
        await this.close(run, branch.role);
        await this.launch(run, branch.role, branch.worktree.selector, `An earlier agent session doing this work was lost part-way. Its work may be partly or fully done already: look at git status, git log and the diff against the base branch first, and continue from there instead of starting over.\n\n${this.branchPrompt(run, branch)}`);
        Object.assign(branch, { state: 'working', sentAt: Date.now(), stuck: false, mismatch: false, missedStop: false });
      }
      run.stuck = false;
      return this.note(run, `New session${lost.length > 1 ? 's' : ''} started for ${lost.map((branch) => branch.key).join(', ')}. They continue from what is in their worktrees.`);
    }
    const role = this.roleOf(run);
    if (!role) throw Object.assign(new Error('This step has no agent to restart'), { status: 400 });
    if (this.agentOf(run)) throw Object.assign(new Error('The agent for this step is still open in Orca'), { status: 400 });
    const step = { understand: () => PROMPTS.understand(run.task, run.patternBy === 'agent'), build: () => (run.problem ? `${PROMPTS.build(run)}\n\n${PROMPTS.manualProblem(run.problem.text)}` : PROMPTS.build(run)), selftest: () => `${PROMPTS.build(run)}\n\n${PROMPTS.selftest(run)}`, pr: () => `${PROMPTS.build(run)}\n\n${PROMPTS.openPr(run)}`, fix: () => PROMPTS.fixer(run, run.bugs.at(-1) || []), review: () => PROMPTS.review(run), finish: () => PROMPTS.finish(run), plan: () => PROMPTS.plan(run), judge: () => PROMPTS.judge(run, (run.branches || []).filter((branch) => branch.state === 'built')), integrate: () => PROMPTS.integrate(run) }[run.stage]();
    const selector = run.stage === 'judge' ? run.branches[0].worktree.selector : run.worktree?.selector || this.repo(run.project?.id).main.selector;
    await this.launch(run, role, selector, `An earlier agent session doing this work was lost part-way. Its work may be partly or fully done already: look at git status, git log, the diff against the base branch and any open pull request first, and continue from there instead of starting over.\n\n${step}`);
    this.note(run, `New ${role} session started for this step. It continues from what is in the worktree.`);
  }

  async tick() {
    for (const run of this.runs) {
      if (USER_STAGES.has(run.stage) || run.stage === 'setup' || this.busy.has(run.id)) continue;
      if (PARALLEL_STAGES.has(run.stage)) {
        await this.tickParallel(run);
        continue;
      }
      this.reattach(run);
      this.busy.add(run.id);
      try {
        const event = await this.read(run, this.roleOf(run), run);
        if (event) await this.handle(run, event);
      } catch (error) {
        this.fail(run, error);
      } finally {
        this.busy.delete(run.id);
      }
    }
  }

  fail(run, error) {
    run.lastStage = run.stage;
    run.stage = 'failed';
    run.error = error.message;
    this.note(run, `Failed: ${error.message}`);
  }

  /**
   * The event a role's agent ended its last turn with, or null while it works or has
   * said nothing readable. `mark` holds when it was last told something: the run, or
   * a branch of a parallel step.
   */
  async read(run, role, mark) {
    const agent = run.agents[role] ? this.world().agents.find((item) => item.handle === run.agents[role]) : null;
    // Give a freshly instructed agent time to start before reading its last message.
    if (!agent || agent.wait || Date.now() - mark.sentAt < 10_000) return null;
    const session = run.sessions[role];
    const claude = isClaude(run.options.agent);
    if (agent.state === 'working' && !claude) return null;
    if (agent.state === 'working') {
      // Orca can miss the end of a turn and report "working" for ever. Trust the
      // session file when it says the turn ended and has been quiet since.
      if (!session.file) session.file = lastMessageFromTranscript(session.cwd, session.marker, null, run.createdAt).file;
      const ended = turnEndedAt(session.file);
      if (!ended || ended <= mark.sentAt || Date.now() - ended < TURN_SETTLE_MS) return null;
      // A turn that ends without a result is usually the agent waiting on a
      // background command (CI, say); it will start a new turn by itself.
      if (!parseEvent(lastMessageFromTranscript(session.cwd, session.marker, session.file, run.createdAt).text)) return null;
      if (!mark.missedStop) this.note(run, 'Orca still shows the agent as working, but its turn has ended. Reading its result from the session file.');
      mark.missedStop = true;
    } else if (agent.state !== 'done' || agent.stateStartedAt <= mark.sentAt) {
      return null; // not finished, or still showing the turn before our message
    }
    // Claude Code's own session file has the whole message; for other harnesses Orca's copy is used.
    let found;
    if (claude) found = lastMessageFromTranscript(session.cwd, session.marker, session.file, run.createdAt);
    else {
      const other = await lastMessageOf(agent, session);
      session.harnessSession = other.id || session.harnessSession || null;
      found = { file: null, text: other.text };
    }
    session.file = found.file;
    const event = parseEvent(found.text);
    if (!event && !mark.stuck) {
      mark.stuck = true;
      this.note(run, `The ${role === this.roleOf(run) ? 'agent' : role} stopped without a result the dashboard can read.`);
    }
    return event;
  }

  /** A parallel step: starts its agents once there is room, then reads each branch. */
  async tickParallel(run) {
    this.busy.add(run.id);
    try {
      if (!run.branches?.length) return await this.startParallel(run);
      for (const branch of run.branches.filter((item) => item.state === 'working')) {
        const event = await this.read(run, branch.role, branch);
        if (event) this.handleBranch(run, branch, event);
      }
      if (run.branches.some((branch) => branch.state === 'working')) return;
      await this.afterParallel(run);
    } catch (error) {
      this.fail(run, error);
    } finally {
      this.busy.delete(run.id);
    }
  }

  /** Starts the builders or workers of a parallel step when enough agent slots are free; otherwise says what it waits for. */
  async startParallel(run) {
    const workers = run.stage === 'workers';
    const room = this.room();
    const needed = workers ? run.subtasks.length : MIN_PARALLEL;
    if (!room.memoryOk || room.free < needed) {
      const waiting = `Waiting for ${needed} free agent slots${room.memoryOk ? '' : ' (memory use is over the limit)'}.`;
      if (run.waiting !== waiting) {
        run.waiting = waiting;
        this.note(run, waiting);
      }
      return;
    }
    run.waiting = null;
    const count = workers ? run.subtasks.length : Math.min(MAX_PARALLEL, room.free);
    run.branches = [];
    for (let index = 0; index < count; index++) {
      const key = 'abc'[index];
      const worktree = await this.createWorktree(run, `${run.worktreeName}-${key}`, `${run.branchWanted}-${key}`);
      const branch = { key, role: `${workers ? 'worker' : 'builder'}-${key}`, worktree, state: 'working', ...(workers ? run.subtasks[index] : {}) };
      run.branches.push(branch);
      await this.launch(run, branch.role, worktree.selector, this.branchPrompt(run, branch));
      branch.sentAt = Date.now();
    }
    this.note(run, workers ? `${count} workers started, each in its own worktree: ${run.branches.map((branch) => branch.worktree.name).join(', ')}.` : `${count} builders started on the same spec, each in its own worktree: ${run.branches.map((branch) => branch.worktree.name).join(', ')}.`);
  }

  handleBranch(run, branch, event) {
    if (event.event === 'blocked') {
      branch.state = 'blocked';
      branch.reason = String(event.reason || '');
      return this.note(run, `${branch.role} is blocked: ${branch.reason}`);
    }
    if (event.event !== 'built') {
      if (!branch.stuck) {
        branch.stuck = true;
        branch.mismatch = true;
        run.mismatch = true;
        this.note(run, `${branch.role} stopped with a "${event.event}" report, but this step needs "built". Send the step's instructions again.`);
      }
      return;
    }
    Object.assign(branch, { state: 'built', stuck: false, mismatch: false, summary: String(event.summary || '').slice(0, 1000) });
    this.note(run, `${branch.role} built: ${branch.summary.slice(0, 300)}`);
  }

  /** Every branch has reported: on to the judge or the integrator, or stop when that cannot work. */
  async afterParallel(run) {
    const built = run.branches.filter((branch) => branch.state === 'built');
    const blocked = run.branches.filter((branch) => branch.state === 'blocked');
    const workers = run.stage === 'workers';
    if ((workers && blocked.length) || !built.length) {
      if (!run.stuck) {
        run.stuck = true;
        this.note(run, `${workers ? 'A worker is' : 'Every builder is'} blocked (${blocked.map((branch) => branch.key).join(', ')}). Restart the step to try again.`);
      }
      return;
    }
    run.stuck = false;
    run.stage = nextStage(run.pattern, { event: 'all-built' });
    if (run.stage === 'judge') {
      await this.launch(run, 'judge', built[0].worktree.selector, PROMPTS.judge(run, built));
      return this.note(run, `${built.length} candidate(s) built. A judge is testing and comparing them.`);
    }
    await this.launch(run, 'integrator', run.worktree.selector, PROMPTS.integrate(run));
    this.note(run, 'Every worker is done. An integrator is merging their branches into the run branch.');
  }

  async handle(run, event) {
    if (event.event === 'blocked') {
      if (!run.stuck) {
        run.stuck = true;
        this.note(run, `The agent is blocked: ${event.reason}`);
      }
      return;
    }
    const expected = { understand: ['questions', 'understood'], build: [run.problem ? 'tested' : 'built'], selftest: ['tested'], pr: ['pr_opened'], review: ['review'], fix: ['fixed'], finish: ['ready'], plan: ['planned'], judge: ['judged'], integrate: ['integrated'] }[run.stage];
    if (!expected.includes(event.event)) {
      // The agent has stopped, and what it reported belongs to another step. Waiting would never end, so say so.
      if (!run.stuck) {
        run.stuck = true;
        run.mismatch = true;
        this.note(run, `The agent stopped with a "${event.event}" report, but this step needs "${expected.join('" or "')}". It may have been interrupted. Send the step's instructions again.`);
      }
      return;
    }
    run.mismatch = false;
    // A readable result ends any earlier "stopped without a result".
    run.stuck = false;

    if (event.event === 'questions') {
      run.rounds.push({ questions: (event.questions || []).map(String), answers: null });
      run.stage = 'questions';
      return this.note(run, `The agent has ${run.rounds.at(-1).questions.length} question(s) for you.`);
    }
    if (event.event === 'understood') {
      run.spec = String(event.spec || run.task);
      run.title = String(event.title || run.title).slice(0, 80);
      run.branchWanted = cleanBranch(event.branch) || `feat/${slug(run.title)}`;
      if (run.patternBy === 'agent') {
        const picked = resolvePattern(event.pattern);
        run.pattern = picked.id;
        run.patternReason = picked.fallback ? null : String(event.patternReason || '').slice(0, 300);
        this.note(run, picked.fallback ? `The agent ${event.pattern ? `named an unknown pattern "${String(event.pattern).slice(0, 40)}"` : 'named no pattern'}, so the run follows ${patternOf(picked.id).name}.` : `The agent chose ${patternOf(picked.id).name}: ${run.patternReason}`);
      }
      run.stage = 'setup';
      this.note(run, 'Task understood. Creating the worktree and branch.');
      return this.setUp(run);
    }
    if (event.event === 'built') {
      run.stage = 'selftest';
      await this.tell(run, 'builder', PROMPTS.selftest(run));
      return this.note(run, `Built: ${String(event.summary || '').slice(0, 300)} Now testing end to end.`);
    }
    if (event.event === 'tested') {
      const back = run.problem;
      // An answer that changed nothing sends no checklist: the one the user has, with its ticks, stays.
      if (!back || event.checklist?.length) run.checklist = (event.checklist || []).map((text) => ({ text: String(text), done: false }));
      if (!back || event.howToRun) run.howToRun = String(event.howToRun || '');
      if (!back || event.summary) run.testSummary = String(event.summary || '');
      run.stage = 'manual';
      run.problem = null;
      if (!back) return this.note(run, 'The agent finished its own testing. Your turn: test by hand.');
      // Kept so the page can show what the builder said to what was sent back.
      run.reply = { asked: back.text, text: String(event.answer || event.summary || ''), changed: !!event.changed, retested: !!event.retested, at: Date.now() };
      return this.note(run, `The builder answered what you sent back${run.reply.changed ? (run.reply.retested ? ', changed the code and tested it again' : ', and changed the code without needing another test') : ' without changing the code'}. Your turn again.`);
    }
    if (event.event === 'planned') {
      await this.close(run, 'planner');
      const problem = planProblem(event.subtasks);
      if (problem) {
        // One builder does it all, with the bug hunt: today's flow.
        run.pattern = FALLBACK;
        // The agent's reason was for the pattern it picked, not for this fallback.
        run.patternReason = null;
        run.stage = 'build';
        await this.launch(run, 'builder', run.worktree.selector, PROMPTS.build(run));
        return this.note(run, `The plan cannot run in parallel: ${problem}. The run continues as ${patternOf(FALLBACK).name}, and the builder has started.`);
      }
      run.subtasks = event.subtasks.map((task) => ({ title: String(task.title || '').slice(0, 120), brief: String(task.brief || ''), files: task.files.map(String) }));
      run.stage = nextStage(run.pattern, event);
      this.note(run, `Planned ${run.subtasks.length} subtasks: ${run.subtasks.map((task) => task.title).join('; ')}.`);
      return this.startParallel(run);
    }
    if (event.event === 'judged') {
      const winner = run.branches.find((branch) => branch.key === event.winner && branch.state === 'built');
      if (!winner) {
        // Told at once, so the stale report is not read again on the next poll.
        const keys = run.branches.filter((branch) => branch.state === 'built').map((branch) => `"${branch.key}"`).join(', ');
        await this.tell(run, 'judge', `"${String(event.winner).slice(0, 20)}" is not a candidate that built. The winner must be one of: ${keys}. Report the judged json block again with one of them.`);
        return this.note(run, `The judge picked "${String(event.winner).slice(0, 20)}", which is not a candidate that built. Asked it to pick one of ${keys}.`);
      }
      run.judgement = { winner: winner.key, reason: String(event.reason || ''), failedTests: Array.isArray(event.failedTests) ? event.failedTests.map(String) : [] };
      const losers = run.branches.filter((branch) => branch !== winner);
      for (const branch of losers) await this.close(run, branch.role);
      await this.close(run, 'judge');
      // The winner carries on in its own session and worktree, as the run's builder.
      run.worktree = winner.worktree;
      this.promote(run, winner.role, 'builder');
      run.stage = nextStage(run.pattern, event);
      await this.tell(run, 'builder', PROMPTS.selftest(run));
      return this.note(run, `The judge picked ${winner.key}: ${run.judgement.reason.slice(0, 300)}${run.judgement.failedTests.length ? ` Tests failed in: ${run.judgement.failedTests.join(', ')}.` : ''} Left in place: ${losers.map((branch) => `${branch.worktree.name} (${branch.worktree.branch})`).join(', ') || 'none'}. Now testing end to end.`);
    }
    if (event.event === 'integrated') {
      for (const branch of run.branches) await this.close(run, branch.role);
      this.promote(run, 'integrator', 'builder');
      run.stage = nextStage(run.pattern, event);
      await this.tell(run, 'builder', PROMPTS.selftest(run));
      return this.note(run, `Integrated: ${String(event.summary || '').slice(0, 300)} Worker sessions closed. Now testing end to end.`);
    }
    if (event.event === 'pr_opened' && !patternOf(run.pattern).bugHunt) {
      run.pr = { url: String(event.url) };
      this.note(run, `Draft pull request opened: ${run.pr.url}. ${patternOf(run.pattern).name} has no bug hunt.`);
      return this.finish(run);
    }
    if (event.event === 'pr_opened') {
      run.pr = { url: String(event.url) };
      run.round = 1;
      run.stage = 'review';
      await this.launch(run, 'reviewer', run.worktree.selector, PROMPTS.review(run));
      return this.note(run, `Draft pull request opened: ${run.pr.url}. A separate agent is hunting for bugs.`);
    }
    if (event.event === 'review') {
      const bugs = Array.isArray(event.bugs) ? event.bugs : [];
      run.bugs.push(bugs);
      if (!bugs.length) {
        run.cleanExit = true;
        this.note(run, `Bug hunt round ${run.round}: nothing found.`);
        return this.finish(run);
      }
      run.stage = 'fix';
      // The builder's session is long by now, and every new turn would pay for all of it again.
      await this.close(run, 'builder');
      await this.close(run, 'fixer');
      await this.launch(run, 'fixer', run.worktree.selector, PROMPTS.fixer(run, bugs));
      return this.note(run, `Bug hunt round ${run.round}: ${bugs.length} bug(s) handed to a new fixing session.`);
    }
    if (event.event === 'fixed') {
      run.fixSummary = String(event.summary || '');
      if (nextStage(run.pattern, event, { round: run.round }) === 'finish') {
        run.cleanExit = false;
        this.note(run, run.round >= MAX_ROUNDS ? `Round ${run.round} fixes done. Limit of ${MAX_ROUNDS} rounds reached.` : `Round ${run.round} fixes done. The run changed to ${patternOf(run.pattern).name}, so the bug hunt ends here.`);
        return this.finish(run);
      }
      run.round += 1;
      run.stage = 'review';
      await this.tell(run, 'reviewer', PROMPTS.rereview(run, run.fixSummary));
      return this.note(run, `Fixes pushed. Bug hunt round ${run.round} started.`);
    }
    if (event.event === 'ready') {
      run.stage = 'done';
      for (const role of ['reviewer', 'fixer', 'finisher']) await this.close(run, role);
      return this.note(run, 'The pull request is ready for review. The bug hunter, fixing and finishing sessions were closed.');
    }
  }

  async finish(run) {
    run.stage = 'finish';
    await this.launch(run, 'finisher', run.worktree.selector, PROMPTS.finish(run));
    this.note(run, 'A finishing agent is making the pull request ready for review.');
  }

  /** Stage 2: latest main, a new worktree and branch, and a fresh builder session. */
  async setUp(run) {
    const { repo, main } = this.repo(run.project?.id);
    // Not every repository calls its default branch "main".
    const head = await exec('git', ['-C', main.path, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    const base = head.ok && head.stdout.trim().startsWith('origin/') ? head.stdout.trim().slice('origin/'.length) : 'main';
    const fetched = await exec('git', ['-C', main.path, 'fetch', 'origin', base], { timeout: 120_000 });
    if (!fetched.ok) throw new Error(`git fetch failed: ${fetched.stderr.trim().split('\n')[0]}`);

    const name = `${slug(run.title)}-${run.id.slice(-4)}`;
    run.base = base;
    run.worktreeName = name;
    const stage = nextStage(run.pattern, { event: 'set-up' });
    // Best-of-N builds only in the candidates' worktrees; the winner's becomes the run's.
    if (stage !== 'candidates') run.worktree = await this.createWorktree(run, name, run.branchWanted);
    run.stage = stage;
    if (stage === 'build') {
      await this.launch(run, 'builder', run.worktree.selector, PROMPTS.build(run));
      await this.close(run, 'understand');
      return this.note(run, `Worktree "${name}" on branch ${run.worktree.branch}. The builder has started.`);
    }
    await this.close(run, 'understand');
    if (stage === 'plan') {
      await this.launch(run, 'planner', run.worktree.selector, PROMPTS.plan(run));
      return this.note(run, `Worktree "${name}" on branch ${run.worktree.branch}. An orchestrator is splitting the spec into subtasks.`);
    }
    this.note(run, 'Ready to start the candidate builders.');
    await this.startParallel(run);
  }

  /** A new worktree and branch from the run's base, once Orca lists it. */
  async createWorktree(run, name, branch) {
    const { repo } = this.repo(run.project?.id);
    await orca(['worktree', 'create', '--name', name, '--repo', `id:${repo.id}`, '--base-branch', `origin/${run.base}`, '--branch', branch, '--no-parent', '--comment', `Workflow: ${run.title}`]);

    // The new worktree shows up in Orca's listing a moment after it is created.
    let worktree = null;
    for (let attempt = 0; attempt < 20 && !worktree; attempt += 1) {
      await this.refreshWorld();
      worktree = this.world().worktrees.find((item) => item.repoId === repo.id && item.name === name);
      if (!worktree) await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    if (!worktree) throw new Error('The worktree was created but Orca does not list it');
    if (run.options.skipPermissions) allowEverything(worktree.path);
    return { name, path: worktree.path, selector: worktree.selector, branch: worktree.branch || branch };
  }
}

/**
 * Lets agents in this worktree run tools without asking, through Claude Code's
 * local settings file. The file is listed in the repository's local exclude so
 * an agent cannot commit it.
 */
function allowEverything(worktreePath) {
  const file = join(worktreePath, '.claude', 'settings.local.json');
  const settings = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  settings.permissions = { ...settings.permissions, defaultMode: 'acceptEdits', allow: [...new Set([...(settings.permissions?.allow || []), 'Bash', 'Edit', 'Write', 'Read', 'WebFetch', 'WebSearch'])] };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(settings, null, 2));
  exec('git', ['-C', worktreePath, 'rev-parse', '--git-common-dir']).then((result) => {
    if (!result.ok) return;
    const exclude = join(result.stdout.trim().startsWith('/') ? result.stdout.trim() : join(worktreePath, result.stdout.trim()), 'info', 'exclude');
    const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
    if (!current.includes('.claude/settings.local.json')) {
      mkdirSync(dirname(exclude), { recursive: true });
      writeFileSync(exclude, `${current}${current.endsWith('\n') || !current ? '' : '\n'}.claude/settings.local.json\n`);
    }
  });
}
