// The task workflow: understand, set up, build, self-test, manual test, draft PR,
// bug hunt, ready, then waiting for the merge while an agent fixes what reviewers,
// checks and conflicts ask for. A run is done when its pull request is merged. One run moves through these stages; this module decides what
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
import { checkRule, GENERIC, projectBrief } from './projects.mjs';
import { classify, escapeTightening, policyOf, resolveSettings, rulesFor, spotCheck } from './delivery.mjs';
import { boardText, notesFromEvent } from './board.mjs';

export const MAX_ROUNDS = 3;
// A project's settings, as the user set them on the dashboard; set by the engine (see Workflows).
let settingsOf = () => ({});
// Stages where the run waits for a person, not for an agent.
// 'split': the first agent proposed pieces and the user decides. 'parent': a run that was split and
// only holds its pieces. 'waiting': a piece that has not started (an earlier piece is not merged, or no room).
// 'merge': the pull request is ready for review; the run checks it on GitHub until it is merged.
// 'plan': the plan waits for the user's approval (a project setting). 'reconsider': the bug hunt used all its
// rounds and still found important bugs; the user decides whether to review once more or finish as it is.
// 'queued': the delivery pipeline holds the build until the limits leave room or no other task edits the same files.
// A run stopped at its cost limit keeps its stage and has run.held until a person resumes it. 'release': merged, and being released and watched.
const USER_STAGES = new Set(['questions', 'plan', 'manual', 'done', 'cancelled', 'failed', 'split', 'parent', 'waiting', 'merge', 'reconsider', 'queued', 'release']);
export const MAX_PIECES = 8;
const PR_CHECK_MS = 2 * 60_000; // how often a piece's pull request is asked whether it is merged
export const MERGE_CHECK_MS = 3 * 60_000; // how often a pull request waiting for its merge is looked at
export const MAX_PR_FIXES = 5; // fixing rounds after "ready for review" before it is left to the user
export const MAX_NITS = 5; // nits a review round hands on; the rest are dropped
const GH = process.env.GH_BIN || 'gh';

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

const workRules = (run) => `How to work, for every step of this workflow:

1. Follow the coding guidelines at the end of these rules, throughout. They are part of your instructions; there is no skill to load for them.
2. This machine is shared with other agents. Run only the tests that cover what you changed, as the project's test rule below says. The complete run is CI's job.
3. One test run at a time. Never start a second run while one is still going.
4. If a test fails now and then, do not rerun it in loops. After two attempts at fixing it, make the test simpler or report blocked with what you saw.
5. Every command must finish by itself: nothing that waits for keyboard input, no pagers, no editors. If a command or background job shows no output for 5 minutes, stop it and decide again; do not keep waiting.
6. Keep to the time budget for your step, given below with the clock time it ends. You cannot feel how much time has passed, so check the clock with the date command before deciding you are over it; never guess. When date shows you are past the end, stop and report blocked with where you are and what is left, instead of pushing on.

${projectBrief(settingsOf(run), run.project?.name)}

The coding guidelines:
"""
${GUIDELINES}
"""`;

// With the model "auto" each step gets the model that fits it. The strong model goes where a
// mistake is expensive (a wrong spec, wrong code, a missed bug); the cheaper one where the
// work is mostly running things and writing up. Claude only: the names are Claude Code's.
const STEP_MODELS = { understand: 'opus', builder: 'opus', reviewer: 'opus', fixer: 'opus', finisher: 'sonnet', orchestrator: 'opus' };
const TEST_MODEL = 'sonnet'; // the self-test subagent
const autoModels = (run) => run?.options?.model === 'auto' && isClaude(run.options.agent);
/** The model a role of this run is launched with. */
export const modelFor = (run, role) => {
  // The delivery pipeline may give the bug hunter a different model from the builder's, so they don't share blind spots.
  if (role === 'reviewer' && run.options.reviewerModel && isClaude(run.options.agent)) return run.options.reviewerModel;
  return run.options.model === 'auto' ? (isClaude(run.options.agent) ? STEP_MODELS[role] || null : null) : run.options.model || null;
};

const BUDGET_MINUTES = { understand: 15, build: 30, selftest: 30, pr: 10, review: 30, fix: 30, finish: 10, prfix: 45 };
/** "14:05", by this machine's clock, which is the agents' clock too. */
const clockAt = (time) => new Date(time).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
/** The step's time budget, with the clock time it ends: an agent cannot tell how long it has worked. */
export const budget = (stage, now = Date.now()) =>
  `Time budget for this step: ${BUDGET_MINUTES[stage]} minutes, so until ${clockAt(now + BUDGET_MINUTES[stage] * 60_000)} (it is ${clockAt(now)} now). Check with date before you decide it is used up.`;
const MORE_MINUTES = 30;

const STATUS_ASK = `The dashboard has seen no activity from you for a while. If a command or a background job is hanging, stop it now. Do not start or wait for a full test suite; the tests that cover your change are enough, CI runs the rest. Finish the step and end your turn with the json block you were asked for, or report blocked.`;

// How the manual tests are written: the user follows them by hand, step by step, without reading the code.
const MANUAL_TEST_RULES = `   Each test has two parts: steps to reproduce, which bring you from nothing to the situation being tested, and steps to test, which do the thing and end with what you see. Write each one so someone who has never seen the code can follow it without guessing, like this:
     Test 1: Claude gets the skills
     Steps to reproduce:                                          <- "reproduce"
     1. Make a repo with one committed skill in Terminal:        <- "do"
        mkdir -p ~/skilltest/repoA && cd ~/skilltest/repoA && git init -b main      <- "commands", one per line
        git add -f . && git commit -m first
     2. In the app, click **+** next to **PROJECTS**, choose the folder \`~/skilltest/repoA\`, and create the project.
     Steps to test:                                               <- "steps"
     1. Under that project, click **New**, pick **Claude Code**, and send: \`List the skills you have and quote their codewords.\`
     Expected: it names \`demo\` and says PELICAN.
   The rules:
   - Every test has both parts, never empty. Steps to reproduce start from nothing: making files, repos, accounts or data comes first, as exact commands to paste ("commands": real paths and real file contents, one command per line). Never "set up a repo with a skill": write the commands that do it.
   - One action per step. Name buttons, menus and fields exactly as they read on screen, in **bold**. Put what to type, paths, file names and values in \`backticks\`.
   - Steps to test are what the user does to check the change, one action each; "expect" is the last thing.
   - A later test may say "as in test 1" for steps to reproduce that are exactly the same; anything else is written out again.
   - "expect": exactly what you see when it works (the words, the number, where on the screen). "fail": what you would see if it were broken; leave it empty if that is just "not the expected result".
   - "skipIf": only when a test can really be skipped (for example "you are not on Windows"); otherwise leave it empty.
   - Never "check that it works", "try a few inputs" or "verify the behaviour". Keep each test short: split a long one in two.`;

// The plan that goes with a spec: the builder follows it, and the user may approve it before anything is built.
const PLAN_RULES = `With the spec, write the plan for building it:
- "kind": "bug" when the task fixes something that is broken, "feature" for new or changed behaviour, "other" for the rest (docs, refactors, tooling).
- "plan.files": the files that will change or be added, each with a few words on what changes there.
- "plan.steps": the order of work, one short line each.
- "plan.risks": what could break or go wrong, and what else uses the code being changed. Empty when there is nothing real to say.
- "plan.proof": how the work will be proven: the commands to run and what healthy output looks like, and what to check in the app. For a bug, the first item is the test that fails before the fix.`;
const UNDERSTOOD = '{"event":"understood","title":"<short title>","branch":"<kebab-case branch name, like feat/short-name or fix/short-name>","kind":"<bug, feature, story, chore or other>","acceptance":["<one testable acceptance criterion>"],"spec":"<the full spec, markdown>","plan":{"files":["<path: what changes there>"],"steps":["<one step>"],"risks":["<one risk>"],"proof":["<a command and what healthy output looks like, or a check in the app>"]}}';

/** The plan of a run as text, for an agent. Exported for tests. */
export const planText = (plan) =>
  (plan ? [['Files', plan.files], ['Steps', plan.steps], ['Risks', plan.risks], ['How it will be proven', plan.proof]] : [])
    .filter(([, list]) => list?.length)
    .map(([name, list]) => `${name}:\n${list.map((item) => `- ${item}`).join('\n')}`)
    .join('\n\n') || '(no plan)';

/** A plan from an agent, made safe to keep and show; null when it has nothing. Exported for tests. */
export function cleanPlan(plan) {
  if (!plan || typeof plan !== 'object') return null;
  const list = (value) => (Array.isArray(value) ? value : value ? [value] : []).map((item) => String(item ?? '').trim().slice(0, 600)).filter(Boolean).slice(0, 30);
  const clean = { files: list(plan.files), steps: list(plan.steps), risks: list(plan.risks), proof: list(plan.proof) };
  return Object.values(clean).some((items) => items.length) ? clean : null;
}

/** "round 2 of 3", or "extra round 4" once the user asked for more than the limit. */
const roundWords = (round) => (round > MAX_ROUNDS ? `extra round ${round}` : `round ${round} of ${MAX_ROUNDS}`);

// What the reviewers tag each finding as. Only important ones block; nits are capped and pre-existing ones listed.
const SEVERITY_RULES = `Tag every finding with a severity:
- "important": a real bug this pull request adds or makes worse, which should be fixed before it is merged.
- "nit": a small but real problem in the new code (a misleading name, an unclear message). At most ${MAX_NITS} nits, the ones that matter most. Never style preferences or what a linter would catch.
- "pre_existing": a real bug in code this pull request touches or calls that was there before it. These are listed in the pull request and not fixed in it.`;
const REVIEW_GUIDE = 'If the repository has a REVIEW.md (at its root or in .claude/), read it first and follow it: what counts as a failure in this code, what to leave alone, which paths to skip. It wins over the general rules below where they differ.';
const FINDING = '{"title":"<short>","severity":"<important, nit or pre_existing>","where":"<file:line or screen>","detail":"<what is wrong, how to reproduce, what is expected>"}';

/**
 * Findings from a review, made safe and sorted: important ones (a missing or unknown severity counts as
 * important), at most MAX_NITS nits, and pre-existing ones. Exported for tests.
 */
export function sortFindings(list) {
  const text = (value, most) => String(value ?? '').trim().slice(0, most);
  const found = (Array.isArray(list) ? list : [])
    .filter((item) => item && typeof item === 'object' && text(item.title || item.detail, 1))
    .slice(0, 40)
    .map((item) => {
      const severity = String(item.severity || '').toLowerCase().replace(/[\s-]+/g, '_');
      return { title: text(item.title || item.detail, 200), severity: ['nit', 'pre_existing'].includes(severity) ? severity : severity === 'preexisting' ? 'pre_existing' : 'important', where: text(item.where, 300), detail: text(item.detail, 3000) };
    });
  return {
    important: found.filter((item) => item.severity === 'important'),
    nits: found.filter((item) => item.severity === 'nit').slice(0, MAX_NITS),
    preExisting: found.filter((item) => item.severity === 'pre_existing'),
  };
}

const QUESTIONS = '{"event":"questions","questions":[{"text":"<question>","multiple":false,"options":[{"label":"<answer>","recommended":true},{"label":"<answer>"}]}]}';
const QUESTION_RULES = 'With each question, offer 2 to 4 short answers as "options". Set "multiple" to true when several of them can apply together, and to false when exactly one does; one round may mix both kinds. Mark what you would choose with "recommended": true: one option when "multiple" is false, one or more when it is true. The user can always type an answer of their own, so do not add an "Other" option.';

// Exported for tests.
export const PROMPTS = {
  understand: (run, task = run.task) => `You are the first step of a development workflow in this repository. Your only job now is to understand a task well enough that another agent can build it without guessing. Do not change any file.

${workRules(run)}
${budget('understand')}

The task, in the user's words:
"""
${task}
"""

Read the code, AGENTS.md / CLAUDE.md and anything else you need. Then ask the user every question whose answer would change what gets built: scope, behaviour in edge cases, UI wording, where it lives, what is out of scope, how it should be tested. Ask as many as you need, but only real questions; do not ask what the code already answers. You may ask several rounds.

${QUESTION_RULES}

When nothing is left to ask, write the spec: what to build, where, acceptance criteria, what is out of scope, and how to test it.

${PLAN_RULES}

Splitting: most tasks are one pull request; report those as "understood". Propose a split only when the task is really several changes that can each be reviewed, merged and shipped as its own pull request, and one pull request for all of it would be too large to review well. Do not split a task into layers of one change (backend, frontend, tests): each piece must work and be worth merging by itself. When you do propose a split, at most ${MAX_PIECES} pieces, in the order they should be built. Each piece gets its own complete spec, written so an agent who sees only that spec and the plan can build it: what to build, where, acceptance criteria, what belongs to other pieces and is out of scope here, and how to test it. "after" lists the numbers (from 1) of earlier pieces whose code this piece needs merged first; leave it empty when the piece can be built from today's main. The user may still choose to keep it as one task.

${REPLY_RULE([
    QUESTIONS,
    UNDERSTOOD,
    '{"event":"split","title":"<short title of the whole task>","plan":"<the overall plan in a few paragraphs: what the pieces add up to and why this split>","pieces":[{"title":"<short title>","branch":"<kebab-case branch name>","summary":"<one or two sentences: what this piece delivers>","files":["<path or folder it will mostly touch>"],"after":[<numbers of earlier pieces it needs merged first>],"spec":"<the full spec of this piece, markdown>"}]}',
  ])}`,

  // The delivery pipeline: acceptance tests written from the spec by a different agent, kept from the builder.
  tester: (run, dir) => `You write the hidden acceptance tests for a task in a development workflow. A different agent builds the task and never sees your tests; they are run on the old code (where they must fail) and on the new code (where they must pass) to show the change does what the spec says.

${workRules(run)}
${budget('understand')}

The spec:
"""
${run.spec}
"""
${run.acceptance?.length ? `\nAcceptance criteria:\n${run.acceptance.map((item) => `- ${item}`).join('\n')}\n` : ''}
Read the code to learn how this repository's tests are written and run. Then write tests for the acceptance criteria only, through the public interfaces a user or a caller would use, not the internals the builder will choose. Each criterion gets at least one test. They must fail today because the change is not there yet, and pass once it is built as the spec says.

Do NOT change anything in the repository. Write every test file under ${dir}/files/, at the path it would have in the repository (for example ${dir}/files/test/acceptance/cart-total.test.js). Do not run them in this checkout.

${REPLY_RULE(['{"event":"tests_written","files":["<path in the repository, like test/acceptance/cart-total.test.js>"],"summary":"<which criteria each file covers>"}'])}`,

  // Sent when the user turned a proposed split down.
  oneTask: () => `The user looked at the split you proposed and wants this done as ONE task and one pull request. Write the spec for the whole task as a single piece of work and report it as "understood". Do not propose a split again.

${PLAN_RULES}

${REPLY_RULE([UNDERSTOOD])}`,

  // Sent when the user wants the spec or plan changed before anything is built.
  planChange: (change) => `The user read your spec and plan and wants this changed before anything is built:
"""
${change}
"""
Change the spec and the plan for it. Ask if something is unclear; otherwise report both again, in full. Still change no file.

${QUESTION_RULES}

${PLAN_RULES}

${REPLY_RULE([QUESTIONS, UNDERSTOOD])}`,

  build: (run) => `You are the builder in a development workflow. You are in a fresh worktree on a new branch "${run.worktree.branch}" cut from ${run.stackOn ? `the branch "${run.stackOn.branch}" of piece ${run.stackOn.index} (pull request ${run.stackOn.pr}), whose work this piece builds on. That work is already in your branch; do not redo or change it unless this piece needs to. Your pull request will be stacked on that one${run.mergeConflicts?.length ? `. This piece also needs the branch${run.mergeConflicts.length === 1 ? '' : 'es'} ${run.mergeConflicts.map((branch) => `"${branch}"`).join(', ')} of other earlier pieces, which did not merge cleanly: before anything else, run git merge origin/<branch> for each, resolve the conflicts keeping both sides' intent, and commit the merge` : ''}` : 'the latest main'}. Implement the task below completely: the feature or the bug fix, with tests where the repository expects them. Follow AGENTS.md / CLAUDE.md.

${workRules(run)}
${budget('build')}

Task: ${run.title}

Spec, agreed with the user:
"""
${run.spec}
"""
${run.plan ? `
The plan${run.planApprovedAt ? ', approved by the user' : ''}. Follow it; if the code shows a step is wrong, do what is right and say so in your summary:
"""
${planText(run.plan)}
"""
` : ''}
Rules for this whole workflow:
- Commit locally as you go. Do NOT push and do NOT open a pull request until you are told to.
- You will get further instructions in this same session after each step: self-test, pull request, then bug fixes.
${run.kind === 'bug' ? `
This task fixes a bug, so start with the test:
1. Write a test that reproduces the bug, run it, and see it fail for the reason in the spec.
2. Commit that test alone, before any fix, with a message starting "test:". This is the failing-test commit.
3. Then fix the code until the test passes. Never edit, loosen, skip or delete that test to make it pass: the dashboard compares the test files with the failing-test commit and sends the work back if their lines changed. You may add more tests next to it.
Only if the bug really cannot be caught by an automated test, say why in "failingTest.why" and leave its commit empty.
` : ''}
For now: implement it, run the tests that cover your change (not the whole suite), commit, and stop when the implementation is complete.

${REPLY_RULE([run.kind === 'bug' ? '{"event":"built","summary":"<what you built and which files>","failingTest":{"commit":"<hash of the failing-test commit>","files":["<test file path>"],"why":"<only when there is no such test: why>"}}' : '{"event":"built","summary":"<what you built and which files>"}'])}`,

  // Sent when a commit after the failing-test commit changed lines of that test.
  testWeakened: (run, files, reply) => `The failing test from commit ${run.failingTest.commit} was changed after that commit: ${files.join(', ')} ${files.length === 1 ? 'has' : 'have'} lines that differ from it (removed or edited, not only added). The test must stay as it was when it failed; fix the code instead. Put the test's existing lines back as they were in ${run.failingTest.commit} (git diff ${run.failingTest.commit} -- ${run.failingTest.files.join(' ')} shows what changed), keep any tests you only added, commit${reply.includes('"fixed"') ? ', push' : ''}, and report again.

${REPLY_RULE([reply])}`,

  selftest: (run) => `Next step: have your work tested end to end, as a user would use it. ${budget('selftest')} The earlier rules still hold: this means using the app, not running the automated end-to-end suite.

Do not do the testing in this session. Your context is full of the build, and test output would fill it further. Hand the testing to a subagent (your harness's subagent or task tool${autoModels(run) ? `; run it on the model "${TEST_MODEL}"` : ''}). Only if your harness has no subagents, do the testing yourself.

Give the subagent a brief that stands on its own and is as short as it can be. It knows nothing of this conversation, so the brief holds all of this and nothing else:
- What changed, in two or three sentences, and where to look in the app.
- How to start the app: the exact command you worked out, following the project's rule: ${settingsOf(run).run || GENERIC.run}
- What to check: a numbered list covering the main path, the edge cases in the spec and anything nearby you might have broken, each with its expected result.
- How to check: ${checkRule(settingsOf(run))}
- Browser rule: ${settingsOf(run).browser || GENERIC.browser}
- The limits: change no code, one test run at a time, no command that waits for input, stop after ${BUDGET_MINUTES.selftest} minutes.
- What to send back, briefly: for each numbered check, pass or fail with what it saw; ${shotsWanted(run) ? `paths of screenshots of the working result${settingsOf(run).screenshots === 'both' ? ' (light and dark)' : ''}` : 'what each check showed'}; and how to reach the app, which it leaves running if the user can use it for manual testing.

Then:
1. Fix what the subagent found, and have the failed checks tested again (a new subagent, same kind of short brief) until they pass.
2. Keep ${shotsWanted(run) ? 'the screenshot paths' : 'what the checks showed'}; it goes into the pull request later.
3. Write the manual tests for the user: separate tests, each checking one thing, covering the main path, the edge cases in the spec and anything nearby you might have broken.
${MANUAL_TEST_RULES}

${REPLY_RULE(['{"event":"tested","summary":"<what was tested and the result>","howToRun":{"url":"<the address to open, or empty when it is not a web page>","start":"<the commands that start it again if it is not running, one per line, in the worktree; empty when none>","notes":"<one short sentence the user needs besides that, such as test data or a login; empty when none>"},"checklist":[{"title":"<what this test checks, in a few words>","reproduce":[{"do":"<one exact action that gets you to the situation being tested, with **labels** in bold and `values` in backticks>","commands":"<commands to paste for this step, one per line; empty when none>"}, "..."],"steps":[{"do":"<one exact action, with **labels** in bold and `values` in backticks>","commands":"<commands to paste for this step, one per line; empty when none>"}, "..."],"expect":"<exactly what you see when it works>","fail":"<what you would see if it is broken>","skipIf":"<when this test can be skipped; empty when it never can>"}, "..."]}'])}`,

  // Sent when the user cannot follow the manual tests as written.
  rewriteTests: (why = 'The user cannot follow the manual tests as you wrote them.') => `${why} Send the same tests again, in the same order, rewritten so each one can be followed step by step without guessing. Change no code and test nothing: this is only about how the tests are written. ${budget('selftest')}
${MANUAL_TEST_RULES}
   - Anything to create first (a file, a commit, a project, test data) goes in "setup" as exact commands or clicks, with the real paths and contents, not a description of them.

${REPLY_RULE(['{"event":"tested","answer":"<one sentence: the tests are rewritten>","changed":false,"retested":false,\"checklist\":[{\"title\":\"<what this test checks, in a few words>\",\"reproduce\":[{\"do\":\"<one exact action that gets you to the situation being tested, with **labels** in bold and `values` in backticks>\",\"commands\":\"<commands to paste for this step, one per line; empty when none>\"}, \"...\"],\"steps\":[{\"do\":\"<one exact action, with **labels** in bold and `values` in backticks>\",\"commands\":\"<commands to paste for this step, one per line; empty when none>\"}, \"...\"],\"expect\":\"<exactly what you see when it works>\",\"fail\":\"<what you would see if it is broken>\",\"skipIf\":\"<when this test can be skipped; empty when it never can>\"}, \"...\"]}'])}`,

  manualProblem: (problem) => `The user is testing by hand and sent this back to you. It may be a problem to fix, or only a question:
"""
${problem}
"""
You decide what it needs. ${budget('selftest')}
- If it is a question, or needs no change to the code: answer it, change nothing, and do not test again. Leave "checklist" out of your report, so the user keeps the checklist and the ticks they have.
- If it needs a change: make it and commit. Then decide whether it needs testing end to end again. A change to how the app behaves does: have it tested the same way as before (a subagent with a short brief). A change that cannot alter behaviour, such as wording or a comment, does not.
- After a change, send all the manual tests again, updated for what changed, written by the same rules:
${MANUAL_TEST_RULES}

${REPLY_RULE(['{"event":"tested","answer":"<your answer to the user, in plain words: what was wrong and what you did, or the answer to their question>","changed":<true if you changed code, else false>,"retested":<true if you had it tested end to end again, else false>,"summary":"<what was tested and the result; leave out when nothing changed>","howToRun":{"url":"<the address to open, or empty>","start":"<the commands that start it again, one per line; empty when none>","notes":"<one short sentence besides that; empty when none>"},"checklist":[{"title":"<what this test checks, in a few words>","reproduce":[{"do":"<one exact action that gets you to the situation being tested, with **labels** in bold and `values` in backticks>","commands":"<commands to paste for this step, one per line; empty when none>"}, "..."],"steps":[{"do":"<one exact action, with **labels** in bold and `values` in backticks>","commands":"<commands to paste for this step, one per line; empty when none>"}, "..."],"expect":"<exactly what you see when it works>","fail":"<what you would see if it is broken>","skipIf":"<when this test can be skipped; empty when it never can>"}, "..."]}'])}`,

  openPr: (run) => `${run.manualSkipped ? 'The user skipped manual testing.' : 'The user finished manual testing and everything passed.'} Now open the pull request. ${budget('pr')}

1. Push the branch.
2. ${run.stackOn ? `Open a DRAFT pull request with base branch "${run.stackOn.branch}" (pass --base ${run.stackOn.branch}), NOT the default branch: it is stacked on pull request ${run.stackOn.pr}, so it shows only this piece's changes. Start the description with "Stacked on ${run.stackOn.pr}; merge that one first." Then a proper description:` : "Open a DRAFT pull request against the branch this one was created from (the repository's default branch) with a proper description:"}
   - what changed and why;
   - a section "Testing": the evidence, not a claim. The tests you ran with their real result lines, and what the end-to-end check found, check by check${run.testSummary ? ` (its report was: "${oneLine(run.testSummary, 1500)}")` : ''}${run.failingTest?.commit ? `; name the test that failed before the fix (commit ${run.failingTest.commit}) and passes now` : ''}. Say${run.manualSkipped ? ' that it was not tested by hand' : ' that the user tested it by hand'};
   - ${shotsWanted(run) ? 'screenshots, attached the way this repository does it' : 'what the end-to-end check showed'};
   - a section "Risk": ${run.risk ? `the dashboard rates it ${run.risk.tier} risk (${run.risk.reasons.join('; ')}). Say so, then ` : ''}what could break and what else uses the changed code, in a few lines;
   - a section "How to revert": what reverting needs (usually one revert of this pull request), and anything that does not go away with the revert, such as data migrations, settings or files written;
   - a section "What to verify when reviewing": the specific things a reviewer should check.
3. Follow the repository's own rules for pull requests (title format, no extra attribution lines, and so on). Its own template wins where it differs.

${REPLY_RULE(['{"event":"pr_opened","url":"<pull request URL>"}'])}`,

  review: (run) => `You are the bug hunter in a development workflow. Your sole purpose is to review and test one pull request and find bugs in it. You are in the worktree that has its branch checked out.

${workRules(run)}
${budget('review')}

Pull request: ${run.pr.url}
Task it implements: ${run.title}

Spec:
"""
${run.spec}
"""

${REVIEW_GUIDE}

How to review, so that what you report is real and nothing is missed:
1. Two independent hunts. ${isClaude(run.options.agent) ? `Start two subagents side by side (your harness's subagent or task tool${autoModels(run) ? ', on the model "opus"' : ''}), each with the same short brief that stands on its own: the pull request, the spec, the REVIEW.md rules if there is one, the severity rules below, and what to send back (each finding with where and how to see it). Neither sees the other's findings. Only if your harness has no subagents, do two passes yourself, the second without looking at the first.` : 'Do two passes yourself; in the second, do not look at what the first found.'}
2. While they read, run it: start the app as the project's settings say and test the change end to end, ${checkRule(settingsOf(run))} ${settingsOf(run).browser || GENERIC.browser}${settingsOf(run).review ? `\n   What to look at in this project:\n${settingsOf(run).review}` : ''}
3. Check the "What to verify when reviewing" list in the pull request description.
4. Verify. ${isClaude(run.options.agent) ? 'Give every finding from both hunts and your own test to one more subagent with a fresh context, whose only job is to try to prove each one wrong against the code. Keep' : 'Go through every finding again against the code and keep'} only findings that hold up: one you can reproduce, or a line of code that plainly does the wrong thing. When both hunts found the same thing, keep it once. Drop guesses and style preferences.

${SEVERITY_RULES}

Do NOT change code, do NOT push, and do NOT post anything on GitHub. Your findings go only into your reply; another agent will fix them and you will be asked to check again.

${REPLY_RULE([`{"event":"review","bugs":[${FINDING}]}   (an empty "bugs" list means you found nothing)`])}`,

  // A new session for each round of fixes: it starts from the spec, the diff and the bugs, not from the whole history of the build.
  fixer: (run, bugs) => `You are the bug fixer in a development workflow. You are in the worktree on branch "${run.worktree.branch}", whose pull request is ${run.pr.url}. Another agent built it; you were not there. Read the pull request's diff against its base branch first to see what was built.

${workRules(run)}

Task: ${run.title}

Spec, agreed with the user:
"""
${run.spec}
"""

${PROMPTS.fix(run, bugs)}`,

  fix: (run, bugs) => `The bug hunter reviewed and tested the pull request (${roundWords(run.round)}) and found these:

${JSON.stringify(bugs, null, 2)}

Fix every "important" one. Fix a "nit" when the fix is small and safe; otherwise leave it and say why. If you are sure a finding is not a bug, say why in your summary instead. Do not fix bugs that were there before this pull request: they are listed in it separately.${run.failingTest?.commit ? ` The failing test from commit ${run.failingTest.commit} (${run.failingTest.files.join(', ')}) stays as it is; fix the code, not that test.` : ''} ${budget('fix')} The time spent waiting for CI does not count. Then:
1. Test the fixes end to end, with the tests that cover them; CI runs the full suite.
2. Commit and push.
3. Make CI green: watch the checks on the pull request and fix whatever fails, until they pass.
4. Update the pull request description if the change or the screenshots are no longer accurate.

${REPLY_RULE(['{"event":"fixed","summary":"<what you fixed, per finding>","ciGreen":true}'])}`,

  rereview: (run, summary) => `${roundWords(run.round)[0].toUpperCase()}${roundWords(run.round).slice(1)}. The fixer says the findings are fixed and pushed:
"""
${summary}
"""
Pull the latest branch state. Then:
1. Check each earlier finding is really fixed.
2. Look for new bugs in what changed since your last pass${run.reviewedHead ? `, and only there: git diff ${run.reviewedHead}..HEAD shows it. The rest of the pull request was reviewed already` : ''}.
3. Do not report again anything already raised in an earlier round, fixed or not:
${raisedList(run)}
Same rules as before: verify each finding, tag its severity, test it for real, change nothing, post nothing. ${budget('review')}

${SEVERITY_RULES}

${REPLY_RULE([`{"event":"review","bugs":[${FINDING}]}   (an empty "bugs" list means you found nothing)`])}`,

  finish: (run, nits = []) => `You are the last step of a development workflow. Make this pull request ready for review: ${run.pr.url}

${workRules(run)}
${budget('finish')} The time spent waiting for CI does not count.

It was built, tested end to end, ${run.manualSkipped ? 'not tested by hand (the user skipped that)' : 'tested by hand by the user'}, and went through ${run.round} round${run.round === 1 ? '' : 's'} of bug hunting.${run.cleanExit ? ' The bug hunter found nothing important in its last pass.' : ' The user chose to finish it although the last round still found important bugs, so the last fixes were not re-checked by the bug hunter; say so in the description.'}

1. Confirm CI is green on the latest commit. If something fails, fix it and push.${nits.length ? `
2. The last review found only these small things. Fix each one that is a small, safe change; leave the rest. Commit and push.
${JSON.stringify(nits, null, 2)}` : ''}
${nits.length ? 3 : 2}. Make sure the description is accurate for the final state: what changed, "Testing" with the evidence, screenshots, "Risk"${run.risk ? ` (the dashboard now rates it ${run.risk.tier} risk: ${run.risk.reasons.join('; ')})` : ''}, "How to revert", and "What to verify when reviewing".${run.preExisting?.length ? `
${nits.length ? 4 : 3}. Add a section "Found but not fixed here": bugs the review found that were there before this pull request. List each with where it is, in one line, so someone can pick it up separately:
${run.preExisting.map((item) => `   - ${item.title}${item.where ? ` (${item.where})` : ''}: ${oneLine(item.detail, 300)}`).join('\n')}` : ''}
Then mark the pull request ready for review (it is a draft now).

Do not merge it.

${REPLY_RULE(['{"event":"ready","url":"<pull request URL>"}'])}`,

  prfix: (run, needs) => `This pull request is ready for review and waits to be merged: ${run.pr.url}
Something on it needs fixing before it can be merged:
${needs.map((need) => `- ${need}`).join('\n')}

${workRules(run)}
${budget('prfix')} The time spent waiting for CI does not count.

Fix it the way the fix-pr skill says: read ${join(homedir(), '.claude', 'skills', 'fix-pr', 'SKILL.md')} and follow it for this pull request. Keep what the pull request is for intact. Answer each review comment you address or disagree with on GitHub, and resolve the threads you fixed. Push your commits to the pull request's branch.

Do not merge it, close it, or change it back to a draft.

${REPLY_RULE(['{"event":"pr_fixed","summary":"<what you changed and answered, in one or two sentences>"}'])}`,
};

/** What earlier review rounds raised, one line each, for a later round not to raise again. */
const raisedList = (run) => {
  const seen = (run.bugs || []).flat().map((bug) => `   - ${oneLine(bug.title, 160)}${bug.where ? ` (${oneLine(bug.where, 120)})` : ''}`);
  const old = (run.preExisting || []).map((bug) => `   - ${oneLine(bug.title, 160)} (pre-existing)`);
  return [...new Set([...seen, ...old])].join('\n') || '   (nothing yet)';
};

/** Screenshots go with the change unless the project checks it without a UI or turned them off. */
const shotsWanted = (run) => (settingsOf(run).check || 'ui') === 'ui' && settingsOf(run).screenshots !== 'none';

// The builder and the bug hunter get the delivery rules the run started with (run.rules, see Workflows.takeRules);
// the classifier checks that it judges by the same version.
const withRules = (prompt, role) => (run) => {
  const text = run.rules?.[role];
  return text ? `${prompt(run)}\n\n${text}` : prompt(run);
};
PROMPTS.build = withRules(PROMPTS.build, 'builder');
PROMPTS.review = withRules(PROMPTS.review, 'reviewer');

const BUILT_REPLY = '{"event":"built","summary":"<what you changed>"}';
const FIXED_REPLY = '{"event":"fixed","summary":"<what you fixed, per finding>","ciGreen":true}';
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

const NUDGE = `The dashboard could not read a result from your last message. End your turn with the fenced json block you were asked for, and nothing after it.`;

// ---- reading what an agent said --------------------------------------------

/**
 * The JSON object that starts at text[from] ("{"), up to its matching "}", or null. Braces and
 * backticks inside strings do not count, so a spec that talks about code fences still reads whole.
 */
function objectAt(text, from) {
  let depth = 0;
  let inString = false;
  for (let i = from; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (char === '\\') i++;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return text.slice(from, i + 1);
  }
  return null;
}

/**
 * Pulls the event out of an agent's final message: the last object that starts with "event".
 * It does not rely on pairing code fences, because the message (or the spec inside it) may
 * mention fences of its own, and the agent sometimes forgets the fence. Exported for tests.
 */
export function parseEvent(text) {
  if (!text) return null;
  // Objects in order, skipping any found inside an earlier one (an example quoted in a spec); the last wins.
  let found = null;
  let past = -1;
  for (const { index: from } of text.matchAll(/\{\s*"event"\s*:/g)) {
    if (from < past) continue;
    const candidate = objectAt(text, from);
    if (!candidate) continue;
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value.event === 'string') {
        found = value;
        past = from + candidate.length;
      }
    } catch {
      /* not a whole object; try the next one */
    }
  }
  return found;
}

// How long a finished turn must stay quiet before it is trusted over Orca's "working".
const TURN_SETTLE_MS = 30_000;

/**
 * Whether a session file is the one started with this marker. Its own marker is the first in the file; a
 * later one is only quoted, as in an orchestrator's session that read another agent's. Exported for tests.
 */
export function startsWithMarker(text, marker) {
  const first = text.match(/\[(?:quarterdeck|orca-deck) wf-[\w-]+ \w+\]/);
  return first ? first[0] === marker : text.includes(marker);
}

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
        if (changed >= since - 60_000 && changed > newest && startsWithMarker(readFileSync(candidate, 'utf8'), marker)) [file, newest] = [candidate, changed];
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

/**
 * The background agents the agent started and that are still running when its last turn ended, from Claude Code's session file. Claude Code starts a new turn
 * by itself when such work finishes, so a turn that ends while it runs is waiting, not stuck.
 * Returns [] when nothing is pending or a turn is running. Exported for tests.
 */
export function backgroundOf(file) {
  if (!file || !existsSync(file)) return [];
  const entries = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      /* a line still being written */
    }
  }
  let end = -1;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.isSidechain) continue;
    if (entry.type === 'system' && entry.subtype === 'turn_duration') {
      end = index;
      break;
    }
    if (entry.type === 'assistant' || entry.type === 'user') return [];
  }
  if (end === -1) return [];
  const started = new Map();
  const finished = new Set();
  for (const entry of entries) {
    if (entry.isSidechain) continue;
    const content = entry.message?.content;
    if (entry.type === 'assistant' && Array.isArray(content)) {
      for (const part of content) {
        // Subagents run in the background unless told not to.
        if (part.type === 'tool_use' && (part.name === 'Agent' || part.name === 'Task') && part.input?.run_in_background !== false) {
          started.set(part.id, { name: String(part.input?.description || 'a background agent').slice(0, 120), since: Date.parse(entry.timestamp) || null });
        }
      }
    }
    // A finished one is announced with a task notification naming its tool call.
    const text = typeof content === 'string' ? content : entry.content;
    if (typeof text === 'string' && text.includes('<task-notification>')) {
      for (const match of text.matchAll(/<tool-use-id>([^<]+)<\/tool-use-id>/g)) finished.add(match[1]);
    }
  }
  // Only agents count: a background command such as a dev server may never finish. Claude Code counts
  // the agents still running when the turn ended; the names come from the calls that started them.
  const counted = Number(entries[end].pendingBackgroundAgentCount || 0);
  if (!counted) return [];
  const pending = [...started].filter(([id]) => !finished.has(id)).map(([, item]) => item).slice(-counted);
  return pending.length ? pending : [{ name: counted === 1 ? 'a background agent' : `${counted} background agents`, since: null }];
}

const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'task';
/** The kind of change at the start of a branch name, which a project's own branch prefix takes the place of. */
const KIND_PREFIX = /^(?:feat|fix|bugfix|hotfix|chore|docs|refactor|test|ci)\//;
const cleanBranch = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9/._-]+/g, '-').replace(/^[-/]+|[-/.]+$/g, '').slice(0, 60);

/**
 * Runs started before the agent and model could be chosen have neither on
 * record. They all ran on Claude; the model is the one their sessions report.
 * "claude-opus-5-5" is kept as "opus", the name the picker uses for that family.
 */
export function describeOldRun(run) {
  run.options ??= {};
  if (run.options.agent) return run;
  run.options.agent = 'claude';
  const used = ['builder', 'understand', 'reviewer', 'finisher'].map((role) => run.sessions?.[role]?.model).find(Boolean);
  run.options.model ??= used ? used.match(/^claude-(fable|opus|sonnet|haiku)-/)?.[1] || used : null; // a model already on record stays
  return run;
}

const ENDED = new Set(['done', 'cancelled', 'failed']);

/**
 * Manual tests from an agent, made safe to show: each has a title and may have steps to reproduce, steps
 * to test, what to expect, what a failure looks like, and when it can be skipped. A plain string (the old form) is one test.
 * Exported for tests.
 */
export function cleanChecklist(list) {
  const text = (value, most = 600) => String(value ?? '').trim().slice(0, most);
  return (Array.isArray(list) ? list : []).slice(0, 30).map((item) => {
    if (typeof item === 'string' || typeof item === 'number') return { text: text(item, 2000), done: false };
    if (!item || typeof item !== 'object') return null;
    // A step is what to do, and may carry commands to paste; plain strings are steps without commands.
    const stepsOf = (list) => (Array.isArray(list) ? list : list ? [list] : [])
      .map((step) => (step && typeof step === 'object' ? { do: text(step.do ?? step.text ?? step.action), commands: text(step.commands ?? step.command, 4000) } : { do: text(step), commands: '' }))
      .filter((step) => step.do || step.commands)
      .slice(0, 20);
    // Steps to reproduce bring you to the situation; steps to test do the check.
    const reproduce = stepsOf(item.reproduce ?? item.setup);
    const steps = stepsOf(item.steps);
    const title = text(item.title, 200) || steps[0]?.do || text(item.expect, 200);
    if (!title) return null;
    return { text: title, reproduce, steps, expect: text(item.expect), fail: text(item.fail), skipIf: text(item.skipIf, 300), done: false };
  }).filter(Boolean);
}
/**
 * How the user opens the app: { url, start, notes } from an agent, or the plain text older agents
 * and other harnesses send, kept as it is. Exported for tests.
 */
export function cleanHowToRun(value) {
  if (value && typeof value === 'object') {
    const text = (key, max) => String(value[key] || '').trim().slice(0, max);
    const url = text('url', 300);
    const how = { url: /^https?:\/\//i.test(url) ? url : '', start: text('start', 2000), notes: text('notes', 600) };
    return how.url || how.start || how.notes ? how : '';
  }
  return String(value || '').trim();
}
const oneLine = (text, most) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, most);
const bad = (message) => Object.assign(new Error(message), { status: 400 });

/** A question as the agent sent it, in one shape. A plain string, or one without options, is answered in the user's own words. */
export function normalizeQuestion(question) {
  if (!question || typeof question !== 'object') return { text: String(question ?? ''), multiple: false, options: [] };
  const multiple = question.multiple === true;
  const options = (Array.isArray(question.options) ? question.options : [])
    .map((option) => ({ label: String((typeof option === 'string' ? option : option?.label) ?? '').trim(), recommended: option?.recommended === true }))
    .filter((option) => option.label);
  if (!multiple) {
    const first = options.findIndex((option) => option.recommended);
    options.forEach((option, index) => (option.recommended = index === first));
  }
  return { text: String(question.text ?? ''), multiple, options };
}

/** The words of a question. Runs saved before questions had options hold plain strings. */
export const questionText = (question) => (typeof question === 'string' ? question : question.text);

/**
 * The pieces of a split, from an agent or from the page, made safe to use: texts trimmed, at most
 * MAX_PIECES, branch names unique, and "after" only naming earlier pieces. Exported for tests.
 */
export function cleanPieces(input) {
  const branches = new Set();
  return (Array.isArray(input) ? input : [])
    .filter((piece) => piece && String(piece.title || '').trim() && String(piece.spec || '').trim())
    .slice(0, MAX_PIECES)
    .map((piece, index) => {
      const title = String(piece.title).trim().slice(0, 80);
      let branch = cleanBranch(piece.branch) || `feat/${slug(title)}`;
      while (branches.has(branch)) branch = `${branch.slice(0, 56)}-${index + 1}`;
      branches.add(branch);
      const after = [...new Set((Array.isArray(piece.after) ? piece.after : []).map(Number))].filter((number) => Number.isInteger(number) && number >= 1 && number <= index).sort((a, b) => a - b);
      return { title, branch, summary: String(piece.summary || '').trim().slice(0, 400), files: (Array.isArray(piece.files) ? piece.files : []).map(String).slice(0, 12), after, spec: String(piece.spec).trim() };
    });
}

/**
 * The order to merge a split's pull requests in: each after the pieces it needs, and so after the one it is
 * stacked on. Pieces are numbered in build order and only ever need earlier ones, so their own order already
 * does that. Cancelled pieces and pieces without a pull request are left out.
 */
export function mergeOrder(pieces) {
  return [...pieces].filter((piece) => piece.pr?.url && piece.stage !== 'cancelled').sort((a, b) => a.parent.index - b.parent.index);
}

/** What a piece's builder is told to build: its own spec, and where it sits in the whole task. */
function pieceSpec(parent, pieces, index) {
  const piece = pieces[index];
  const others = pieces.map((other, at) => `${at + 1}. ${other.title}${at === index ? '  <- this piece' : ''}`).join('\n');
  return `${piece.spec}

---
This is piece ${index + 1} of ${pieces.length} of a larger task: "${parent.title}". Build ONLY this piece. The other pieces are built by other agents in their own branches and pull requests; do not do their work, and do not wait for it${piece.after.length ? ` (the work of piece ${piece.after.join(' and ')} is already in the branch yours starts from)` : ''}.

All pieces:
${others}

The overall plan:
${parent.split.plan || '(none given)'}${parent.ticket ? `\n\nPut the ticket key ${parent.ticket.key} in the pull request title.` : ''}`;
}

/** A pull request's state on GitHub: OPEN, MERGED or CLOSED. */
async function prState(url) {
  const result = await exec(GH, ['pr', 'view', url, '--json', 'state', '--jq', '.state'], { timeout: 30_000 });
  return result.ok ? result.stdout.trim() || null : null;
}

const PR_STATUS_QUERY = `query($url: URI!) { resource(url: $url) { ... on PullRequest {
  state mergeable reviewDecision headRefOid
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
  reviewThreads(first: 100) { nodes { isResolved isOutdated } }
  reviews(last: 30) { nodes { state submittedAt } }
} } }`;

/**
 * What a pull request waiting for its merge needs, from GitHub: its state, conflicts, the checks,
 * open review threads and when changes were last requested. Null when GitHub cannot be read.
 */
async function prStatus(url) {
  const result = await exec(GH, ['api', 'graphql', '-f', `query=${PR_STATUS_QUERY}`, '-f', `url=${url}`], { timeout: 60_000 });
  if (!result.ok) return null;
  const pr = JSON.parse(result.stdout).data?.resource;
  if (!pr) return null;
  const requested = pr.reviews.nodes.filter((review) => review.state === 'CHANGES_REQUESTED').map((review) => Date.parse(review.submittedAt)).filter(Boolean);
  const approvals = pr.reviews.nodes.filter((review) => review.state === 'APPROVED').map((review) => Date.parse(review.submittedAt)).filter(Boolean);
  return {
    state: pr.state,
    conflicts: pr.mergeable === 'CONFLICTING',
    checks: pr.commits.nodes[0]?.commit.statusCheckRollup?.state || null,
    threads: pr.reviewThreads.nodes.filter((thread) => !thread.isResolved && !thread.isOutdated).length,
    changesRequestedAt: requested.length ? Math.max(...requested) : 0,
    approved: pr.reviewDecision === 'APPROVED',
    approvedAt: approvals.length ? Math.max(...approvals) : 0,
    head: pr.headRefOid,
  };
}

/**
 * What must be fixed on a pull request waiting for its merge, in words for the agent and the page.
 * A request for changes counts only when it came after the last fixing round, since a reviewer's
 * old request stays on the pull request until they review again.
 */
export function prNeeds(status, lastFixAt = 0) {
  const needs = [];
  if (status.conflicts) needs.push('It has merge conflicts with its base branch.');
  if (['FAILURE', 'ERROR'].includes(status.checks)) needs.push('Its CI checks fail.');
  if (status.threads) needs.push(`It has ${status.threads} unresolved review thread${status.threads === 1 ? '' : 's'}.`);
  if (status.changesRequestedAt > lastFixAt) needs.push('A reviewer requested changes; read the review and its comments.');
  return needs;
}

// ---- risk and evidence --------------------------------------------------------

// Paths that make a change high risk in any project. A project adds its own in its settings.
export const SENSITIVE = [/(^|\/)\.github\/workflows\//, /(^|\/)(auth|authentication|login|session|oauth|permissions?|security|crypto|secrets?|billing|payments?|migrations?)(\/|\.|_|-)/i, /(^|\/)(Dockerfile|docker-compose[^/]*|\.env[^/]*)$/i];

/** A project's own sensitive paths: one per line; "*" matches within a folder, "**" across folders, a trailing "/" a whole folder. */
export function sensitiveMatchers(text = '') {
  return String(text)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => new RegExp(`^${line.replace(/^\.?\//, '').replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '\u0001').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0001/g, '(?:.*/)?').replace(/\u0000/g, '.*')}${line.endsWith('/') ? '' : '($|/)'}`));
}

/**
 * How risky a change is, from what it changes: "high" when it touches a sensitive path or is very large,
 * "medium" when it is large, "low" otherwise. files: [{ path, added, deleted }]. Exported for tests.
 */
export function riskTier(files, sensitiveText = '') {
  const own = sensitiveMatchers(sensitiveText);
  const lines = files.reduce((sum, file) => sum + (file.added || 0) + (file.deleted || 0), 0);
  const touched = files.filter((file) => SENSITIVE.some((rule) => rule.test(file.path)) || own.some((rule) => rule.test(file.path))).map((file) => file.path);
  const reasons = [];
  if (touched.length) reasons.push(`touches ${touched.slice(0, 3).join(', ')}${touched.length > 3 ? ` and ${touched.length - 3} more sensitive files` : ''}`);
  reasons.push(`${files.length} file${files.length === 1 ? '' : 's'}, ${lines} line${lines === 1 ? '' : 's'} changed`);
  const tier = touched.length || lines > 800 || files.length > 25 ? 'high' : lines > 200 || files.length > 8 ? 'medium' : 'low';
  return { tier, reasons, files: files.length, lines };
}

/** git diff --numstat output as [{ path, added, deleted }]; binary files count as one line. Exported for tests. */
export function parseNumstat(text) {
  return String(text || '')
    .split('\n')
    .map((line) => line.split('\t'))
    .filter((parts) => parts.length >= 3)
    .map(([added, deleted, ...path]) => ({ path: path.join('\t').replace(/^.*\{(.*) => (.*)\}.*$/, (whole, from, to) => whole.replace(`{${from} => ${to}}`, to)).replace(/^.* => /, ''), added: added === '-' ? 1 : Number(added) || 0, deleted: deleted === '-' ? 1 : Number(deleted) || 0 }));
}

/** The failing-test files whose lines were removed or edited since the failing-test commit, from its numstat. Exported for tests. */
export const weakenedFiles = (numstat) => parseNumstat(numstat).filter((file) => file.deleted > 0).map((file) => file.path);

/**
 * Whether an agent pushed to the pull request after the last approval, so the approval no longer covers
 * what would be merged. pushedAt: when an agent of the run last pushed after "ready for review".
 */
export const needsReapproval = (status, pushedAt) => !!(pushedAt && status?.approvedAt && status.approvedAt < pushedAt);

// ---- the engine -------------------------------------------------------------

export class Workflows {
  /**
   * @param {string} file where runs are saved
   * @param {() => {agents: object[], worktrees: object[], repos: object[]}} world the latest Orca snapshot
   * @param {() => Promise<void>} refreshWorld reads Orca again
   * @param {{room?: () => string | null, prState?: (url: string) => Promise<string | null>}} hooks limits and GitHub, replaceable in tests
   */
  constructor(file, world, refreshWorld, hooks = {}) {
    this.file = file;
    this.world = world;
    this.refreshWorld = refreshWorld;
    // room(): why one more agent cannot start now, or null. prState(url): a pull request's state on GitHub.
    // subtask({parent, title, description}): creates a Jira sub-task and returns {key, url}.
    // projects: the project settings (lib/projects.mjs); none in tests unless given.
    // prStatus(url): what a pull request waiting for its merge needs. prBusy(url): why an agent must not
    // fix it now (another one started from the dashboard works on it), or null.
    // git(cwd, args): runs git in a worktree, for the risk tier and the failing-test check.
    // delivery: the pipeline's stop switch and escape tightening (lib/delivery.mjs DeliveryState); none in tests unless given.
    this.hooks = { room: () => null, prState, prStatus, prBusy: () => null, subtask: null, git: (cwd, args) => exec('git', ['-C', cwd, ...args], { timeout: 60_000 }), delivery: null, ...hooks };
    this.projectSettings = hooks.projects || { get: () => ({}), defaultRemote: () => null };
    settingsOf = (run) => this.projectSettings.get(run?.project?.remote);
    this.busy = new Set(); // run ids with a step in progress
    mkdirSync(dirname(file), { recursive: true });
    this.runs = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
    for (const run of this.runs) describeOldRun(run);
    // record: the folder of markdown files kept for every run (lib/record.mjs); none in tests unless given.
    this.record = hooks.record || null;
    for (const run of this.runs) this.record?.write(run);
  }

  save() {
    // When each stage began, for the durations in the page's graph.
    for (const run of this.runs) {
      run.timeline ??= [];
      if (run.timeline.at(-1)?.stage !== run.stage) run.timeline.push({ stage: run.stage, at: Date.now() });
    }
    writeFileSync(this.file, JSON.stringify(this.runs, null, 2));
    for (const run of this.runs) this.record?.write(run);
  }

  /** Copies the transcript of a run's agent into its record. Claude Code only: other harnesses keep theirs elsewhere. */
  keepTranscript(run, role) {
    const session = run.sessions?.[role];
    if (!this.record || !session?.cwd || !isClaude(run.options?.agent)) return;
    try {
      session.file ||= lastMessageFromTranscript(session.cwd, session.marker, null, run.createdAt).file;
      this.record.keep(run, role, session.file);
    } catch (error) {
      console.error(`workflow ${run.id}: transcript of ${role}: ${error.message}`);
    }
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
        const repo = this.world().repos?.find((item) => item.remote === this.projectSettings.defaultRemote());
        if (repo) run.project = { id: repo.id, name: repo.name, remote: repo.remote };
      }
      const agent = this.agentOf(run);
      const pipeline = settingsOf(run).pipeline || {};
      return {
        ...run,
        orchestrator: this.hooks.orchestrator?.view(run) || null,
        // Which optional steps the project has, for the page's bar: whether each command is set, never the command.
        ...(run.options?.pipeline ? { pipelineSteps: { tests: !!pipeline.testCommand, release: !!(pipeline.enabled && pipeline.releaseCommand), watch: !!(pipeline.enabled && pipeline.watchCommand) } } : {}),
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
    return { understand: 'understand', acceptance: 'tester', build: 'builder', selftest: 'builder', pr: 'builder', fix: 'fixer', review: 'reviewer', finish: 'finisher', prfix: 'prfixer' }[run.stage] || null;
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

  /** Starts the agent of a step; the run then waits for its result. */
  async launch(run, role, selector, prompt) {
    const note = this.hooks.orchestrator?.noteFor(run, role);
    await this.open(run, role, selector, note ? `${note}\n\n${prompt}` : prompt);
    run.sentAt = Date.now();
    run.missedStop = false;
    run.stuck = false;
  }

  /** Opens an agent session of a run and keeps track of it, without touching the run's step. */
  async open(run, role, selector, prompt) {
    // The marker lets the server find this session's file later; see lastMessageFromTranscript.
    const marker = `[quarterdeck ${run.id} ${role}]`;
    const cwd = this.world().worktrees.find((worktree) => worktree.selector === selector)?.path;
    // Every step of a run uses the harness the run was started with, and its model (or, with "auto", the step's own).
    const result = await orca(launchArgs({ agent: run.options.agent, model: modelFor(run, role) }, selector, `${marker}\n${prompt}`));
    // Tokens of a session this one replaces (a fixer of an earlier round) stay in the run's total,
    // and the session itself stays in the run's record.
    run.spent = (run.spent || 0) + (run.sessions[role]?.tokens || 0);
    if (run.sessions[role]?.marker) {
      this.keepTranscript(run, role);
      (run.pastSessions ??= []).push({ role, ...run.sessions[role] });
    }
    run.sessions[role] = { marker, cwd, file: null, startedAt: Date.now(), round: ['reviewer', 'fixer'].includes(role) ? run.round || null : null };
    if (!result.outcome?.handle) throw new Error('Orca started the agent without a terminal, so it cannot be followed');
    run.agents[role] = result.outcome.handle;
  }

  async tell(run, role, text) {
    // Marked as sent before the send is awaited: while it is on its way, a poll would otherwise
    // read the agent's previous answer as the reply to this message (it once showed the same
    // questions twice, and the empty second form sent "no answer" for every question).
    run.sentAt = Date.now();
    await orca(['terminal', 'send', '--terminal', run.agents[role], '--text', text, '--enter']);
    run.sentAt = Date.now();
    run.missedStop = false;
    run.stuck = false;
  }

  async close(run, role) {
    if (!run.agents[role]) return;
    this.keepTranscript(run, role);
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
      .map((repo) => ({ id: repo.id, name: repo.name, remote: repo.remote, default: repo.remote === this.projectSettings.defaultRemote(), settings: this.projectSettings.get(repo.remote) }));
  }

  /** The repository and main checkout of a project, by id; without an id, the default project. */
  repo(projectId) {
    const { repos, worktrees } = this.world();
    const fallback = this.projectSettings.defaultRemote();
    const repo = projectId ? repos.find((item) => item.id === projectId) : repos.find((item) => item.remote === fallback);
    const main = repo && worktrees.find((worktree) => worktree.repoId === repo.id && worktree.isMain);
    if (!repo) throw Object.assign(new Error(projectId ? 'Orca no longer has that project' : fallback ? `Orca has no project for ${fallback}; choose a project` : 'Choose a project'), { status: 400 });
    if (!main) throw Object.assign(new Error(`Orca has no main checkout of ${repo.name}`), { status: 400 });
    if (!repo.remote) throw Object.assign(new Error(`${repo.name} has no GitHub remote, so a workflow could not open its pull request`), { status: 400 });
    return { repo, main };
  }

  // ---- things the user does ----

  async start({ task, skipPermissions, askBeforePr, skipManual, approvePlan, title, ticket, runner, project, priority, autonomyLevel }) {
    if (typeof task !== 'string' || !task.trim()) throw Object.assign(new Error('Describe the task first'), { status: 400 });
    const { repo, main } = this.repo(project);
    const run = {
      id: `wf-${Date.now().toString(36)}`,
      task: task.trim(),
      title: (title || task.trim().split('\n')[0]).slice(0, 80),
      ticket: ticket || null, // the Jira ticket this run was started from
      project: { id: repo.id, name: repo.name, remote: repo.remote }, // the Orca project every step works in

      // approvePlan: the plan waits for the user before anything is built; the project's setting when not given.
      options: { skipPermissions: !!skipPermissions, askBeforePr: askBeforePr !== false, skipManual: !!skipManual, approvePlan: approvePlan ?? !!this.projectSettings.get(repo.remote).approvePlan, agent: runner?.agent || 'claude', model: runner?.model || null, ...this.pipelineOptions(repo.remote, autonomyLevel) },
      // How urgent the task is: an incident goes to the front of the queue, then bugs, features and chores.
      priority: ['incident', 'bug', 'feature', 'chore'].includes(priority) ? priority : null,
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
      // Its orchestrator starts by itself once the task has a worktree (lib/orchestrator.mjs); runs from before it start theirs when written to.
      orchestrator: { auto: true },
    };
    await this.launch(run, 'understand', main.selector, PROMPTS.understand(run));
    this.runs.unshift(run);
    this.note(run, 'Started. An agent is reading the code to understand the task.');
    return run;
  }

  async answer({ id, answers }) {
    const run = this.get(id);
    const round = run.rounds.at(-1);
    if (run.stage !== 'questions' || !round) throw Object.assign(new Error('There are no open questions'), { status: 400 });
    round.answers = round.questions.map((_, index) => String(answers?.[index] ?? '').trim());
    const text = `The user answered:\n\n${round.questions.map((question, index) => `Q: ${questionText(question)}\nA: ${round.answers[index] || '(no answer; use your judgement and state the assumption in the spec)'}`).join('\n\n')}\n\nAsk more if you still need to, otherwise write the spec. End with the json block as before.`;
    run.stage = 'understand';
    await this.tell(run, 'understand', text);
    this.note(run, 'Answers sent to the agent.');
  }

  /** The user approved the spec and plan: the worktree is made and the builder starts. */
  async planApprove({ id }) {
    const run = this.get(id);
    if (run.stage !== 'plan') throw bad('This run has no plan waiting for you');
    run.planApprovedAt = Date.now();
    this.note(run, 'You approved the plan.');
    return this.startBuild(run);
  }

  /** The user wants the spec or plan changed: the first agent changes them and reports again. */
  async planChange({ id, change }) {
    const run = this.get(id);
    const text = String(change ?? '').trim().slice(0, 4000);
    if (run.stage !== 'plan') throw bad('This run has no plan waiting for you');
    if (!text) throw bad('Say what to change in the plan');
    run.stage = 'understand';
    (run.planChanges ??= []).push({ text, at: Date.now() });
    await this.tell(run, 'understand', PROMPTS.planChange(text));
    this.note(run, `You asked for changes to the plan: ${oneLine(text, 200)}`);
  }

  /**
   * The bug hunt used its rounds and still found important bugs. The user reviews once more (an extra
   * round, after which this asks again) or finishes as it is.
   */
  async reconsider({ id, choice }) {
    const run = this.get(id);
    if (run.stage !== 'reconsider') throw bad('This run is not waiting for that decision');
    if (choice === 'finish') {
      run.cleanExit = false;
      this.note(run, 'You chose to finish it as it is. The last fixes are not re-checked by the bug hunter.');
      return this.finish(run);
    }
    if (choice !== 'review') throw bad('Choose to review once more or to finish');
    run.round += 1;
    this.note(run, `You asked for one more round. Bug hunt ${roundWords(run.round)} started.`);
    return this.startRereview(run);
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

  /** Opens the pull request once every manual test is ticked, or at once when the user skips manual testing. */
  async createPr({ id, skip = false }) {
    const run = this.get(id);
    if (run.stage !== 'manual') throw Object.assign(new Error('This run is not at manual testing'), { status: 400 });
    if (!skip && !run.checklist.every((item) => item.done)) throw Object.assign(new Error('Tick every checklist item first'), { status: 400 });
    run.stage = 'pr';
    if (skip) run.manualSkipped = true;
    run.risk = (await this.riskOf(run)) || run.risk || null;
    await this.tell(run, 'builder', PROMPTS.openPr(run));
    this.note(run, skip ? 'You skipped manual testing. The builder is opening the draft pull request.' : 'Manual testing passed. The builder is opening the draft pull request.');
  }

  async reportProblem({ id, problem }) {
    const run = this.get(id);
    if (run.stage !== 'manual' || !String(problem || '').trim()) throw Object.assign(new Error('Describe the problem you found'), { status: 400 });
    await this.tell(run, 'builder', PROMPTS.manualProblem(problem.trim()));
    // Back to the builder, which decides whether its answer needs a change and another test.
    run.stage = 'build';
    run.reply = null;
    // Kept so the page can show what was sent back while the builder works on it.
    run.problem = { text: problem.trim(), at: Date.now() };
    run.problems = (run.problems || 0) + 1;
    this.note(run, `You reported a problem: ${problem.trim().slice(0, 200)}`);
  }

  /** The user cannot follow the manual tests: the builder writes the same tests again, step by step. */
  async rewriteTests({ id }) {
    const run = this.get(id);
    if (run.stage !== 'manual') throw bad('This run is not in manual testing');
    await this.tell(run, 'builder', PROMPTS.rewriteTests());
    run.stage = 'build';
    run.reply = null;
    run.problem = { text: 'Rewrite the manual tests step by step.', at: Date.now(), rewrite: true };
    this.note(run, 'You asked the builder to rewrite the manual tests step by step.');
  }

  /**
   * Manual tests written before tests had steps to reproduce and steps to test: a run waiting on them
   * has its builder write them out again, once, keeping the ticks. Runs whose tests are all ticked are left.
   */
  async upgradeTests() {
    for (const run of this.runs) {
      if (run.stage !== 'manual' || run.testsUpgraded || !run.agents?.builder || this.busy.has(run.id)) continue;
      const thin = (run.checklist || []).filter((item) => !item.done && (!item.reproduce?.length || !item.steps?.length));
      if (!thin.length) continue;
      if (this.hooks.room?.()) return;
      run.testsUpgraded = true;
      await this.tell(run, 'builder', PROMPTS.rewriteTests('The manual tests now have two parts for each test: steps to reproduce and steps to test. Yours were written before that.'));
      run.stage = 'build';
      run.problem = { text: 'Write every manual test with steps to reproduce and steps to test.', at: Date.now(), rewrite: true, auto: true };
      this.note(run, 'The dashboard asked the builder to write the manual tests with steps to reproduce and steps to test. Your ticks are kept.');
      this.save();
      return;
    }
  }

  /** Asks an agent that has gone quiet to stop whatever hangs and report. */
  async askStatus({ id }) {
    const run = this.get(id);
    const role = this.roleOf(run);
    if (!role || !this.agentOf(run)) throw Object.assign(new Error('No agent is working on this run'), { status: 400 });
    await orca(['terminal', 'send', '--terminal', run.agents[role], '--text', STATUS_ASK, '--enter']);
    this.note(run, 'Asked the quiet agent to stop what hangs and report.');
  }

  /** Sends the current step's instructions to its agent again, for when it stopped without doing the step. */
  async resend({ id }) {
    const run = this.get(id);
    const role = this.roleOf(run);
    if (!role || !this.agentOf(run)) throw Object.assign(new Error('No agent is open for this step'), { status: 400 });
    const text = {
      build: () => (run.problem ? PROMPTS.manualProblem(run.problem.text) : PROMPTS.build(run)),
      selftest: () => PROMPTS.selftest(run),
      pr: () => PROMPTS.openPr(run),
      fix: () => PROMPTS.fix(run, run.bugs.at(-1) || []),
      review: () => (run.round > 1 ? PROMPTS.rereview(run, run.fixSummary) : PROMPTS.review(run)),
      finish: () => PROMPTS.finish(run, run.nits || []),
      prfix: () => PROMPTS.prfix(run, run.merge?.needs || []),
    }[run.stage];
    if (!text) throw Object.assign(new Error('This step has no instructions to send again'), { status: 400 });
    run.mismatch = false;
    await this.tell(run, role, `Your last report did not belong to the step this workflow is on. Do this step now, and report with the json block it asks for.\n\n${text()}`);
    this.note(run, "Sent the step's instructions to the agent again.");
  }

  /** A message of the user's (written by the assistant) or of the orchestrator to the agent of the run's current step. */
  async message({ id, text, from }) {
    const run = this.get(id);
    const role = this.roleOf(run);
    if (!role || !this.agentOf(run)) throw Object.assign(new Error('No agent is open for this step'), { status: 400 });
    const body = String(text ?? '').trim().slice(0, 4000);
    if (!body) throw Object.assign(new Error('Say what to tell the agent'), { status: 400 });
    run.mismatch = false;
    await this.tell(run, role, `${from === 'orchestrator' ? 'From the orchestrator of this workflow' : 'A message from the user'}:\n\n${body}\n\nThen carry on with your step and end your turn with the json block it asks for.`);
    this.note(run, `${from === 'orchestrator' ? 'The orchestrator sent the agent a message' : 'Sent the agent a message'}: ${body.replace(/\s+/g, ' ').slice(0, 160)}`);
  }

  async nudge({ id }) {
    const run = this.get(id);
    const role = this.roleOf(run);
    if (!role) throw Object.assign(new Error('No agent is working on this run'), { status: 400 });
    await this.tell(run, role, NUDGE);
    this.note(run, 'Asked the agent to send its result again.');
  }

  /** For an agent that stopped at its time budget, too early or not: more time to finish the step. */
  async moreTime({ id }) {
    const run = this.get(id);
    const role = this.roleOf(run);
    if (!role || !this.agentOf(run)) throw Object.assign(new Error('No agent is open for this step'), { status: 400 });
    const now = Date.now();
    const started = run.timeline?.at(-1)?.at || run.sentAt || now;
    run.stuck = false;
    await this.tell(run, role, `You stopped at the time budget. This step started at ${clockAt(started)}, ${Math.max(Math.round((now - started) / 60_000), 0)} minutes ago, and it is ${clockAt(now)} now. You have ${MORE_MINUTES} more minutes, until ${clockAt(now + MORE_MINUTES * 60_000)}; check with date, do not guess. Finish what is left of this step, then end your turn with the json block the step asks for.`);
    this.note(run, `Gave the agent ${MORE_MINUTES} more minutes, until ${clockAt(now + MORE_MINUTES * 60_000)}.`);
  }

  async cancel({ id }) {
    const run = this.get(id);
    // Cancelling a split task cancels its pieces that are not finished.
    for (const piece of this.piecesOf(run)) if (!ENDED.has(piece.stage)) await this.cancel({ id: piece.id });
    run.lastStage = run.stage;
    run.stage = 'cancelled';
    for (const role of Object.keys(run.agents)) await this.close(run, role);
    this.note(run, 'Cancelled. Agent sessions were closed; the worktree was left as it is.');
  }

  // ---- splitting a task into pieces ----

  /** The pieces of a split run, in order. */
  piecesOf(run) {
    return this.runs.filter((item) => item.parent?.id === run.id).sort((a, b) => a.parent.index - b.parent.index);
  }

  /**
   * The user accepted a split, perhaps after editing it. Each piece becomes a run of its own
   * with its own worktree, branch and pull request; this run becomes their parent. A piece
   * skips the questions (they were answered for the whole task) and starts at the worktree.
   */
  async splitApprove({ id, pieces: edited, subtasks }) {
    const run = this.get(id);
    if (run.stage !== 'split') throw bad('This run has no split waiting for a decision');
    const pieces = cleanPieces(edited ?? run.split.pieces);
    if (pieces.length < 2) throw bad('A split needs at least two pieces. To do it as one, choose "Keep as one task".');
    const stamp = Date.now();
    // Two names that differed only in their kind prefix are the same once the project's prefix takes its place.
    const branches = new Set();
    for (const [index, piece] of pieces.entries()) {
      let branch = this.prefixed(run, piece.branch);
      while (branches.has(branch)) branch = `${branch}-${index + 1}`;
      branches.add(branch);
    }
    const wanted = [...branches];
    const children = pieces.map((piece, index) => ({
      id: `${run.id}-p${index + 1}`,
      parent: { id: run.id, index: index + 1, total: pieces.length, title: run.title },
      task: piece.spec,
      title: piece.title,
      summary: piece.summary,
      ticket: run.ticket,
      project: run.project,
      options: { ...run.options },
      stage: 'waiting',
      spec: pieceSpec(run, pieces, index),
      branchWanted: wanted[index],
      after: piece.after.map((number) => `${run.id}-p${number}`),
      createdAt: stamp,
      updatedAt: stamp,
      agents: {},
      sessions: {},
      rounds: [],
      checklist: [],
      round: 0,
      bugs: [],
      log: [{ at: stamp, text: `Piece ${index + 1} of ${pieces.length} of "${run.title}".${piece.after.length ? ` Starts when piece ${piece.after.join(' and ')} ${piece.after.length === 1 ? 'is' : 'are'} merged.` : ' Starts as soon as there is room.'}` }],
    }));
    // One Jira sub-task a piece, when asked for. A sub-task that cannot be made does not stop the split.
    if (subtasks && run.ticket && this.hooks.subtask) {
      for (const [index, child] of children.entries()) {
        try {
          child.ticket = await this.hooks.subtask({ parent: run.ticket.key, title: child.title, description: pieces[index].summary || pieces[index].spec });
          child.spec = child.spec.replace(`Put the ticket key ${run.ticket.key} in`, `Put the ticket key ${child.ticket.key} in`);
          child.log.push({ at: stamp, text: `Jira sub-task ${child.ticket.key} created under ${run.ticket.key}.` });
        } catch (error) {
          child.log.push({ at: stamp, text: `No Jira sub-task: ${error.message}. The piece uses ${run.ticket.key}.` });
        }
      }
    }
    run.split.pieces = pieces;
    run.stage = 'parent';
    await this.close(run, 'understand');
    // The task's own worktree first, so every piece's worktree can be made under it.
    if (!run.home) {
      try {
        const home = await this.makeHome(run);
        this.note(run, `Worktree "${home.name}" made for the whole task. Each piece's worktree is made under it in Orca.`);
      } catch (error) {
        this.note(run, `No worktree for the whole task (${error.message}). The pieces get worktrees of their own.`);
      }
    }
    // Pieces sit right under their parent, in order.
    this.runs.splice(this.runs.indexOf(run) + 1, 0, ...children);
    this.note(run, `Split into ${pieces.length} pieces. Each one is a run of its own, below.`);
    return run;
  }

  /** The user wants the proposed split done as one task: the first agent writes one spec. */
  async splitDecline({ id }) {
    const run = this.get(id);
    if (run.stage !== 'split') throw bad('This run has no split waiting for a decision');
    run.split = null;
    run.stage = 'understand';
    await this.tell(run, 'understand', PROMPTS.oneTask());
    this.note(run, 'Kept as one task. The agent is writing the spec.');
  }

  /** Starts a waiting piece now from the current main, without waiting for the pieces before it. */
  startPiece({ id }) {
    const run = this.get(id);
    // A piece whose worktree could not be made is put back in line.
    if (run.stage === 'failed' && run.parent && !run.worktree) {
      run.stage = 'waiting';
      run.error = null;
      return this.note(run, 'Trying again.');
    }
    if (run.stage !== 'waiting') throw bad('This piece is not waiting');
    run.force = true;
    this.note(run, 'You asked to start it now, without waiting for the earlier pieces to be ready. It is stacked on the branch of the last one that has a pull request, as that branch is now, or starts from main if none has.');
  }

  /**
   * Why a waiting piece cannot start yet, or null. A piece that needs earlier pieces starts once they
   * are ready for review (or merged), and is stacked on them. Asks GitHub about them, not too often.
   */
  async holdOf(run) {
    if (!run.force) {
      for (const beforeId of run.after || []) {
        const before = this.runs.find((item) => item.id === beforeId);
        const name = `piece ${before?.parent.index ?? '?'}`;
        if (!before) return `${name} was removed, so there is nothing to build on`;
        if (before.stage === 'cancelled' || before.stage === 'failed') return `${name} ${before.stage === 'failed' ? 'failed' : 'was cancelled'}, so there is nothing to build on`;
        if (before.pr && before.pr.state !== 'MERGED') await this.checkPr(before);
        if (!['merge', 'prfix', 'done'].includes(before.stage) && before.pr?.state !== 'MERGED') return `${name} is not ready for review yet`;
      }
    }
    return this.hooks.room();
  }

  /**
   * Where a piece starts: on main, or stacked on the branch of the last earlier piece it needs that is
   * not merged yet. The others it needs, also not merged, are merged into its branch. Merged ones are in main.
   */
  stackOf(run) {
    const open = (run.after || [])
      .map((id) => this.runs.find((item) => item.id === id))
      .filter((before) => before?.worktree?.branch && before.pr?.url && before.pr.state !== 'MERGED' && before.pr.state !== 'CLOSED');
    const on = open.at(-1);
    return {
      stackOn: on ? { id: on.id, index: on.parent.index, branch: on.worktree.branch, pr: on.pr.url } : null,
      mergeIn: open.slice(0, -1).map((before) => before.worktree.branch),
    };
  }

  /** Reads a pull request's state from GitHub, at most every two minutes. */
  async checkPr(run, now = Date.now()) {
    if (!run.pr?.url || now - (run.pr.checkedAt || 0) < PR_CHECK_MS) return;
    run.pr.checkedAt = now;
    const state = await this.hooks.prState(run.pr.url).catch(() => null);
    if (state && state !== run.pr.state) {
      run.pr.state = state;
      run.updatedAt = now;
    }
  }

  /** Called on every tick: starts the pieces that can start, and ends a parent whose pieces are all finished. */
  async advanceSplits() {
    for (const run of this.runs.filter((item) => item.stage === 'waiting' && !this.busy.has(item.id))) {
      this.busy.add(run.id);
      try {
        const hold = await this.holdOf(run);
        if (hold) {
          if (hold !== run.hold) {
            run.hold = hold;
            this.save();
          }
          continue;
        }
        run.hold = null;
        const { stackOn, mergeIn } = this.stackOf(run);
        run.stackOn = stackOn;
        run.mergeIn = mergeIn;
        run.stage = 'setup';
        this.note(run, stackOn ? `Starting, stacked on piece ${stackOn.index}: the branch is cut from ${stackOn.branch}${mergeIn.length ? `, with ${mergeIn.join(' and ')} merged in` : ''}.` : 'Starting: creating the worktree and branch from the latest main.');
        await this.setUp(run);
      } catch (error) {
        run.lastStage = run.stage;
        run.stage = 'failed';
        run.error = error.message;
        this.note(run, `Failed: ${error.message}`);
      } finally {
        this.busy.delete(run.id);
      }
    }
    for (const parent of this.runs.filter((item) => item.stage === 'parent')) {
      const pieces = this.piecesOf(parent);
      // "Merged" on the parent's card comes from GitHub, so finished pieces are asked about too.
      for (const piece of pieces) if (piece.pr && piece.pr.state !== 'MERGED' && piece.pr.state !== 'CLOSED') await this.checkPr(piece);
      // Once every piece is ready for review, the parent says in which order to merge them.
      const live = pieces.filter((piece) => piece.stage !== 'cancelled');
      if (!parent.mergeOrderAt && live.length && live.every((piece) => ['merge', 'prfix', 'done'].includes(piece.stage) && piece.pr)) {
        parent.mergeOrderAt = Date.now();
        this.note(parent, `Every piece is ready for review. Merge in this order: ${mergeOrder(pieces).map((piece) => `${piece.parent.index}. ${piece.pr.url}`).join(', ')}.`);
      }
      // A piece is finished for the parent when its pull request is merged or closed, or it was cancelled.
      const over = (piece) => piece.stage === 'cancelled' || (['done', 'merge'].includes(piece.stage) && (!piece.pr || piece.pr.state === 'MERGED' || piece.pr.state === 'CLOSED'));
      if (pieces.length && pieces.every(over)) {
        parent.stage = pieces.some((piece) => piece.pr?.state === 'MERGED') ? 'done' : 'cancelled';
        this.note(parent, parent.stage === 'done' ? 'Every piece is merged or closed.' : 'No piece was merged.');
      }
    }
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
    const there = agents.filter((agent) => agent.handle && agent.worktreeId === worktree?.id && agent.handle !== run.agents.orchestrator && !this.isOrchestrator(agent));
    const again = there.find((agent) => session.title && agent.title === session.title) || (there.length === 1 ? there[0] : null);
    if (!again) return;
    run.agents[role] = again.handle;
    session.file = null; // the reopened session may write to a new file
    run.sentAt = Math.min(run.sentAt, again.stateStartedAt - 1); // its next stop counts as the answer
    run.stuck = false;
    this.note(run, `The ${role} session was reopened in Orca ("${again.title}"). Following it again.`);
  }

  /** Whether a terminal is a workflow's orchestrator, also right after Orca gave it a new handle. */
  isOrchestrator(agent) {
    return this.runs.some((run) => run.agents?.orchestrator === agent.handle || (run.sessions?.orchestrator?.title && run.sessions.orchestrator.title === agent.title));
  }

  /** Starts a new agent for the step a run is on, when its session is gone for good. It continues from what is in the worktree. */
  /**
   * A run that failed on its way through a step (an agent's terminal gone, Orca briefly unreachable) goes
   * back to that step: its instructions are sent again if its agent is still open, or a new agent continues.
   */
  async retry({ id }) {
    const run = this.get(id);
    if (run.stage !== 'failed' || !run.lastStage || !run.worktree || !this.roleOf({ stage: run.lastStage })) throw bad('This run cannot be tried again from where it failed');
    run.stage = run.lastStage;
    run.error = null;
    this.note(run, `Trying the ${run.lastStage} step again.`);
    if (this.agentOf(run)) return this.resend({ id });
    return this.restart({ id });
  }

  async restart({ id }) {
    const run = this.get(id);
    const role = this.roleOf(run);
    if (!role) throw Object.assign(new Error('This step has no agent to restart'), { status: 400 });
    if (this.agentOf(run)) throw Object.assign(new Error('The agent for this step is still open in Orca'), { status: 400 });
    const step = { understand: () => PROMPTS.understand(run), build: () => (run.problem ? `${PROMPTS.build(run)}\n\n${PROMPTS.manualProblem(run.problem.text)}` : PROMPTS.build(run)), selftest: () => `${PROMPTS.build(run)}\n\n${PROMPTS.selftest(run)}`, pr: () => `${PROMPTS.build(run)}\n\n${PROMPTS.openPr(run)}`, fix: () => PROMPTS.fixer(run, run.bugs.at(-1) || []), review: () => PROMPTS.review(run), finish: () => PROMPTS.finish(run, run.nits || []), prfix: () => PROMPTS.prfix(run, run.merge?.needs || []) }[run.stage]();
    const selector = run.worktree?.selector || this.repo(run.project?.id).main.selector;
    await this.launch(run, role, selector, `An earlier agent session doing this work was lost part-way. Its work may be partly or fully done already: look at git status, git log, the diff against the base branch and any open pull request first, and continue from there instead of starting over.\n\n${step}`);
    this.note(run, `New ${role} session started for this step. It continues from what is in the worktree.`);
  }

  /** Closes the current step's agent, if it is open, and starts a new one that continues its work. */
  async replace({ id }) {
    const run = this.get(id);
    const role = this.roleOf(run);
    if (!role) throw bad('This step has no agent to replace');
    if (this.busy.has(id)) throw bad('This run is moving to its next step right now');
    this.busy.add(id); // the tick must not read the closed agent's last words as the step's result
    try {
      await this.close(run, role);
      await this.restart({ id });
    } finally {
      this.busy.delete(id);
    }
  }

  /**
   * Called on every tick: looks at each pull request waiting for its merge, at most every few minutes.
   * Merged ends the run as done; closed ends it as cancelled; conflicts, failing checks or review
   * comments start a fixing agent, which hands the run back here when it has pushed.
   */
  async advanceMerges(now = Date.now()) {
    for (const run of this.runs.filter((item) => item.stage === 'merge' && item.pr?.url && !this.busy.has(item.id))) {
      run.merge ??= { fixes: 0, lastFixAt: 0 };
      if (now - (run.merge.checkedAt || 0) < MERGE_CHECK_MS) continue;
      this.busy.add(run.id);
      try {
        run.merge.checkedAt = now;
        const status = await this.hooks.prStatus(run.pr.url).catch(() => null);
        if (!status) {
          run.merge.error = 'GitHub could not be read; trying again in a few minutes.';
          this.save();
          continue;
        }
        run.merge.error = null;
        run.merge.status = status;
        run.pr.state = status.state;
        // An agent's push after the approval: the approval was for other code. Said once; nothing merges by itself.
        const again = needsReapproval(status, run.merge.pushedAt);
        if (again && !run.merge.reapprove) this.note(run, 'An agent pushed to the pull request after it was approved, so it needs approval again.');
        run.merge.reapprove = again;
        if (status.state === 'MERGED') {
          if (run.delivery) {
            run.delivery.mergedAt = now;
            if (['auto', 'proof'].includes(run.delivery.result?.lane) && spotCheck(run.id)) {
              run.delivery.spotCheck = true;
              this.note(run, 'Spot check: the pipeline rated this one safe to merge by itself. Look it over and say whether it was fine or an escape.');
            }
          }
          const releasing = !!this.hooks.pipeline?.merged(run);
          run.stage = releasing ? 'release' : 'done';
          for (const role of Object.keys(run.agents)) await this.close(run, role);
          if (!releasing) this.hooks.board?.endTask(run.id);
          this.note(run, releasing ? 'The pull request is merged. Merging and releasing are separate steps: it is released to a small group first, then watched.' : 'The pull request is merged. The task is done.');
          continue;
        }
        if (status.state === 'CLOSED') {
          run.stage = 'cancelled';
          for (const role of Object.keys(run.agents)) await this.close(run, role);
          this.note(run, 'The pull request was closed without being merged.');
          continue;
        }
        // A check that failed and then passed on the same commit is unreliable: a lucky pass does not count.
        if (status.head && status.checks) {
          const seen = (run.merge.seen ??= {});
          if (!seen[status.head]) for (const key of Object.keys(seen)) delete seen[key];
          seen[status.head] = [...new Set([...(seen[status.head] || []), status.checks])];
          if (seen[status.head].includes('FAILURE') && status.checks === 'SUCCESS' && !run.merge.flaky?.[status.head]) {
            run.merge.flaky = { [status.head]: true };
            this.note(run, 'A check failed and then passed on the same commit: an unreliable test. It is reported, and a lucky pass does not count.');
            this.hooks.board?.add({ type: 'finding', author: 'pipeline', task: run.id, remote: run.project?.remote, content: `Unreliable test: a check failed and then passed on ${status.head.slice(0, 9)} in ${run.pr.url}. Fix it as its own task.` });
          }
        }
        await this.classifyRun(run, status).catch((error) => {
          run.delivery = { ...(run.delivery || {}), error: error.message };
          console.error(`workflow classify: ${error.message}`);
        });
        const needs = prNeeds(status, run.merge.lastFixAt);
        // The pipeline sends work back with the reason when its own checks fail: open findings, hidden acceptance tests.
        if (run.options.pipeline && run.delivery?.result?.lane === 'back') {
          for (const check of run.delivery.result.checks.filter((item) => item.status === 'fail' && item.effect === 'back' && ['Hidden acceptance tests', 'Review'].includes(item.name))) needs.push(`${check.name}: ${check.detail}.`);
        }
        // The same picture as the last round fixed means that round could not fix it: wait for a change.
        const picture = JSON.stringify([status.head, needs]);
        run.merge.needs = needs;
        if (!needs.length || picture === run.merge.tried) {
          this.save();
          continue;
        }
        if (run.merge.fixes >= MAX_PR_FIXES) {
          if (!run.merge.gaveUp) {
            run.merge.gaveUp = true;
            this.note(run, `It still needs fixing after ${MAX_PR_FIXES} rounds, so it is left to you: ${needs.join(' ')}`);
          }
          this.save();
          continue;
        }
        const wait = this.hooks.prBusy(run.pr.url) || this.hooks.room();
        if (wait) {
          run.merge.held = wait;
          this.save();
          continue;
        }
        run.merge.held = null;
        run.merge.tried = picture;
        run.merge.fixes += 1;
        run.stage = 'prfix';
        await this.close(run, 'prfixer');
        await this.launch(run, 'prfixer', run.worktree.selector, PROMPTS.prfix(run, needs));
        this.note(run, `Fixing round ${run.merge.fixes} after review: ${needs.join(' ')}`);
      } catch (error) {
        run.stage = 'merge';
        run.merge.error = error.message;
        this.note(run, `Could not start a fixing agent: ${error.message}`);
      } finally {
        this.busy.delete(run.id);
      }
    }
  }

  /** "Check now": the next tick looks at the pull request without waiting. */
  checkMerge({ id }) {
    const run = this.get(id);
    if (run.stage !== 'merge') throw Object.assign(new Error('This run is not waiting for its merge'), { status: 400 });
    run.merge ??= { fixes: 0, lastFixAt: 0 };
    run.merge.checkedAt = 0;
    // Asking again also allows another try at what the last round could not fix.
    run.merge.tried = null;
    if (run.merge.gaveUp) {
      run.merge.gaveUp = false;
      run.merge.fixes = 0;
    }
    this.save();
  }

  async tick() {
    await this.advanceSplits().catch((error) => console.error(`workflow split: ${error.message}`));
    await this.advanceMerges().catch((error) => console.error(`workflow merge: ${error.message}`));
    await this.upgradeTests().catch((error) => console.error(`workflow tests: ${error.message}`));
    for (const run of this.runs) {
      if (USER_STAGES.has(run.stage) || run.stage === 'setup' || run.held || this.busy.has(run.id)) continue;
      this.reattach(run);
      const agent = this.agentOf(run);
      // Give a freshly instructed agent time to start before reading its last message.
      if (!agent || agent.wait || Date.now() - run.sentAt < 10_000) continue;
      const session = run.sessions[this.roleOf(run)];
      const claude = isClaude(run.options.agent);
      if (agent.state === 'working' && !claude) continue;
      if (agent.state === 'working') {
        // Orca can miss the end of a turn and report "working" for ever. Trust the
        // session file when it says the turn ended and has been quiet since.
        if (!session.file) session.file = lastMessageFromTranscript(session.cwd, session.marker, null, run.createdAt).file;
        const ended = turnEndedAt(session.file);
        if (!ended || ended <= run.sentAt) {
          if (run.waitingOn) this.setWaiting(run, null);
          continue;
        }
        if (Date.now() - ended < TURN_SETTLE_MS) continue;
        // The agent ended its turn but its own background work is still running: it carries on by itself.
        if (this.setWaiting(run, backgroundOf(session.file))) continue;
        // A turn that ends without a result is usually the agent waiting on a
        // background command (CI, say); it will start a new turn by itself.
        if (!parseEvent(lastMessageFromTranscript(session.cwd, session.marker, session.file, run.createdAt).text)) continue;
        if (!run.missedStop) this.note(run, 'Orca still shows the agent as working, but its turn has ended. Reading its result from the session file.');
        run.missedStop = true;
      } else if (agent.state !== 'done' || agent.stateStartedAt <= run.sentAt) {
        continue; // not finished, or still showing the turn before our message
      } else if (claude && this.setWaiting(run, backgroundOf(session.file || lastMessageFromTranscript(session.cwd, session.marker, null, run.createdAt).file))) {
        continue;
      }
      this.busy.add(run.id);
      try {
        // Claude Code's own session file has the whole message; for other harnesses Orca's copy is used.
        let found;
        if (claude) found = lastMessageFromTranscript(session.cwd, session.marker, session.file, run.createdAt);
        else {
          const other = await lastMessageOf(agent, session);
          session.harnessSession = other.id || session.harnessSession || null;
          found = { file: null, text: other.text };
        }
        session.file = found.file;
        if (found.text) session.lastReport = found.text.slice(-20_000);
        const event = parseEvent(found.text);
        if (!event) {
          if (!run.stuck) {
            run.stuck = true;
            this.note(run, 'The agent stopped without a result the dashboard can read.');
          }
          continue;
        }
        await this.handle(run, event);
      } catch (error) {
        run.lastStage = run.stage;
        run.stage = 'failed';
        run.error = error.message;
        this.note(run, `Failed: ${error.message}`);
      } finally {
        this.busy.delete(run.id);
      }
    }
  }

  /**
   * Records the background work the agent is waiting on (or none). Returns true while there is some,
   * so its last message is not read as the step's result yet.
   */
  setWaiting(run, list) {
    const next = list?.length ? list : null;
    if (JSON.stringify(next) !== JSON.stringify(run.waitingOn || null)) {
      run.waitingOn = next;
      if (next) {
        run.stuck = false;
        run.mismatch = false;
      }
      this.save();
    }
    return !!next;
  }

  async handle(run, event) {
    run.waitingOn = null;
    // Notes for the work board: information for other tasks, never a decision.
    const board = this.hooks.board;
    if (board) for (const note of notesFromEvent(event)) board.add({ ...note, author: this.roleOf(run) || 'agent', task: run.id, remote: run.project?.remote });
    if (event.event === 'tests_written' && run.stage === 'acceptance') {
      const kept = this.hooks.pipeline?.keepAcceptance(run, event.files) || [];
      run.acceptanceDone = true;
      run.acceptanceTests = { files: kept, summary: oneLine(event.summary, 2000), at: Date.now() };
      await this.close(run, 'tester');
      this.note(run, kept.length ? `${plural(kept.length, 'hidden acceptance test file')} written by a separate agent and kept from the builder.` : 'The tester agent wrote no test files that could be found; the build goes on without hidden acceptance tests.');
      return this.startBuild(run);
    }
    if (event.event === 'blocked') {
      if (!run.stuck) {
        run.stuck = true;
        this.note(run, `The agent is blocked: ${event.reason}`);
      }
      return;
    }
    const expected = { understand: ['questions', 'understood', 'split'], build: [run.problem ? 'tested' : 'built'], selftest: ['tested'], pr: ['pr_opened'], review: ['review'], fix: ['fixed'], finish: ['ready'], prfix: ['pr_fixed'] }[run.stage];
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
      run.rounds.push({ questions: (event.questions || []).map(normalizeQuestion), answers: null });
      run.stage = 'questions';
      return this.note(run, `The agent has ${run.rounds.at(-1).questions.length} question(s) for you.`);
    }
    if (event.event === 'split') {
      const pieces = cleanPieces(event.pieces);
      // One piece is no split: it is the task itself.
      if (pieces.length < 2) {
        const only = pieces[0];
        return this.handle(run, { event: 'understood', title: only?.title || event.title, branch: only?.branch, spec: only?.spec || event.plan });
      }
      run.title = String(event.title || run.title).slice(0, 80);
      run.split = { plan: String(event.plan || ''), pieces };
      run.stage = 'split';
      return this.note(run, `The agent suggests splitting this task into ${pieces.length} pieces. Your decision.`);
    }
    if (event.event === 'understood') {
      run.spec = String(event.spec || run.task);
      run.title = String(event.title || run.title).slice(0, 80);
      run.branchWanted = this.prefixed(run, cleanBranch(event.branch) || `feat/${slug(run.title)}`);
      run.kind = ['bug', 'feature', 'story', 'chore', 'other'].includes(event.kind) ? event.kind : run.kind || 'other';
      run.acceptance = (Array.isArray(event.acceptance) ? event.acceptance : []).map((item) => oneLine(item, 400)).filter(Boolean).slice(0, 20);
      run.plan = cleanPlan(event.plan) || run.plan || null;
      run.priority ??= run.kind === 'bug' ? 'bug' : ['feature', 'story'].includes(run.kind) ? 'feature' : run.kind === 'chore' ? 'chore' : null;
      // The delivery pipeline: every request has testable acceptance criteria, asked for once.
      if (run.options.pipeline && !run.acceptance.length && !run.askedCriteria) {
        run.askedCriteria = true;
        await this.tell(run, 'understand', `The delivery pipeline needs testable acceptance criteria for every task. Add them as "acceptance" (a list, each one checkable by a test) and report again.\n\n${REPLY_RULE([UNDERSTOOD])}`);
        return this.note(run, 'The spec has no acceptance criteria; asked the agent for them.');
      }
      // With the plan gate on, nothing is built until the user approves. The pipeline asks a person to approve specs for new behaviour.
      const newBehaviour = run.options.pipeline && ['feature', 'story'].includes(run.kind);
      if (run.options.approvePlan || newBehaviour) {
        run.stage = 'plan';
        return this.note(run, `The spec${run.plan ? ' and plan are' : ' is'} ready.${newBehaviour && !run.options.approvePlan ? ' It is new behaviour, so the delivery pipeline asks a person to approve the spec.' : ''} Your turn: approve ${run.plan ? 'the plan' : 'it'} or ask for changes.`);
      }
      this.note(run, 'Task understood.');
      return this.startBuild(run);
    }
    if (event.event === 'built') {
      // A bug fix starts with a failing test; the commit that holds it is kept, and later commits may not weaken it.
      const failing = event.failingTest && typeof event.failingTest === 'object' ? event.failingTest : {};
      const commit = String(failing.commit || '').trim().replace(/[^0-9a-f]/gi, '').slice(0, 64);
      if (run.kind === 'bug' && !run.failingTest && commit.length >= 7) {
        run.failingTest = { commit, files: (Array.isArray(failing.files) ? failing.files : [failing.files]).map((file) => String(file || '').trim()).filter((file) => file && !file.startsWith('-')).slice(0, 10) };
        this.note(run, `Failing test committed first: ${run.failingTest.commit.slice(0, 9)} (${run.failingTest.files.join(', ') || 'no files named'}).`);
      } else if (run.kind === 'bug' && !run.failingTest && failing.why && !run.noFailingTest) {
        run.noFailingTest = oneLine(failing.why, 400);
        this.note(run, `No failing test for this bug: ${run.noFailingTest}`);
      }
      (run.builds ??= []).push({ summary: oneLine(event.summary, 2000), at: Date.now() });
      if (await this.guardTest(run, 'builder', BUILT_REPLY)) return;
      run.stage = 'selftest';
      await this.tell(run, 'builder', PROMPTS.selftest(run));
      return this.note(run, `Built: ${String(event.summary || '').slice(0, 300)} Now testing end to end.`);
    }
    if (event.event === 'tested') {
      const back = run.problem;
      // An answer that changed nothing sends no checklist: the one the user has, with its ticks, stays.
      if (!back || event.checklist?.length) {
        const before = run.checklist || [];
        run.checklist = cleanChecklist(event.checklist);
        // Rewritten tests are the same tests in the same order, so the ticks stay.
        if (back?.rewrite && before.length === run.checklist.length) run.checklist.forEach((item, index) => (item.done = !!before[index].done));
      }
      if (!back || event.howToRun) run.howToRun = cleanHowToRun(event.howToRun);
      if (!back || event.summary) run.testSummary = String(event.summary || '');
      // Kept so the page can show what the builder said to what the user sent back.
      if (back && !back.auto) {
        run.reply = { asked: back.text, text: String(event.answer || event.summary || ''), changed: !!event.changed, retested: !!event.retested, at: Date.now() };
        (run.exchanges ??= []).push(run.reply);
      }
      // Every test needs steps to reproduce and steps to test. Tests missing either go back once to be written out.
      const thin = run.checklist.filter((item) => !item.reproduce?.length || !item.steps?.length);
      if (thin.length && !run.testsSentBack && !run.options.skipManual) {
        run.testsSentBack = true;
        await this.tell(run, 'builder', PROMPTS.rewriteTests(`These manual tests have no steps to reproduce or no steps to test: ${thin.map((item) => `"${item.text.slice(0, 80)}"`).join(', ')}.`));
        run.stage = 'build';
        run.problem = { text: 'Write every manual test with steps to reproduce and steps to test.', at: Date.now(), rewrite: true, auto: true };
        return this.note(run, 'Some manual tests had no steps to reproduce or no steps to test; the builder is writing them out.');
      }
      run.testsSentBack = false;
      run.stage = 'manual';
      run.problem = null;
      if (!back && run.options.skipManual) {
        this.note(run, 'The agent finished its own testing. Manual testing is skipped for this run.');
        return this.createPr({ id: run.id, skip: true });
      }
      if (!back) return this.note(run, 'The agent finished its own testing. Your turn: test by hand.');
      if (back.auto) return this.note(run, 'The builder wrote the manual tests out step by step. Your turn: test by hand.');
      return this.note(run, `The builder answered what you sent back${run.reply.changed ? (run.reply.retested ? ', changed the code and tested it again' : ', and changed the code without needing another test') : ' without changing the code'}. Your turn again.`);
    }
    if (event.event === 'pr_opened') {
      run.pr = { url: String(event.url) };
      run.round = 1;
      run.stage = 'review';
      run.reviewingHead = await this.headOf(run);
      await this.launch(run, 'reviewer', run.worktree.selector, PROMPTS.review(run));
      return this.note(run, `Draft pull request opened: ${run.pr.url}. A separate agent is hunting for bugs.`);
    }
    if (event.event === 'review') {
      // Only important findings start a fixing round. Nits are capped; pre-existing bugs go into the pull request.
      const { important, nits, preExisting } = sortFindings(event.bugs);
      run.preExisting ??= [];
      for (const item of preExisting) if (!run.preExisting.some((other) => other.title === item.title)) run.preExisting.push(item);
      const bugs = [...important, ...nits];
      run.bugs.push(bugs);
      (run.reviews ??= []).push({ round: run.round, important, nits, preExisting, head: run.reviewingHead || null, at: Date.now() });
      if (board && run.options.pipeline) for (const item of important.slice(0, 5)) board.add({ type: 'finding', author: 'reviewer', task: run.id, remote: run.project?.remote, content: `${item.title}${item.detail ? `: ${item.detail}` : ''}`, evidence: item.where || '' });
      run.reviewedHead = run.reviewingHead || run.reviewedHead || null;
      const extra = [nits.length ? plural(nits.length, 'nit') : '', preExisting.length ? `${plural(preExisting.length, 'pre-existing bug')} for the pull request description` : ''].filter(Boolean).join(', ');
      if (!important.length) {
        run.cleanExit = true;
        run.nits = nits;
        this.note(run, `Bug hunt ${roundWords(run.round)}: ${bugs.length || preExisting.length ? `nothing important${extra ? ` (${extra})` : ''}` : 'nothing found'}.`);
        return this.finish(run, nits);
      }
      run.nits = [];
      run.stage = 'fix';
      // The builder's session is long by now, and every new turn would pay for all of it again.
      await this.close(run, 'builder');
      await this.close(run, 'fixer');
      await this.launch(run, 'fixer', run.worktree.selector, PROMPTS.fixer(run, bugs));
      return this.note(run, `Bug hunt ${roundWords(run.round)}: ${plural(important.length, 'important bug')}${extra ? ` and ${extra}` : ''} handed to a new fixing session.`);
    }
    if (event.event === 'fixed') {
      run.fixSummary = String(event.summary || '');
      (run.fixes ??= []).push({ round: run.round, summary: run.fixSummary.slice(0, 6000), at: Date.now() });
      if (await this.guardTest(run, 'fixer', FIXED_REPLY)) return;
      // No fourth round by itself: a change that still has important bugs after three is worth a second look by a person.
      if (run.round >= MAX_ROUNDS) {
        run.stage = 'reconsider';
        return this.note(run, `Bug hunt ${roundWords(run.round)} still found important bugs. They are fixed, but no round is left to check the fixes. Reconsider the approach: review once more, or finish it as it is.`);
      }
      run.round += 1;
      return this.startRereview(run);
    }
    if (event.event === 'ready') {
      run.stage = 'merge';
      run.merge = { fixes: 0, lastFixAt: Date.now(), checkedAt: Date.now() };
      run.delivery = { ...(run.delivery || {}), readyAt: Date.now() };
      for (const role of ['reviewer', 'fixer', 'finisher']) await this.close(run, role);
      return this.note(run, `The pull request is ready for review${run.risk ? ` (${run.risk.tier} risk${run.risk.tier === 'high' ? ': it should get two approvals' : ''})` : ''}. The bug hunter, fixing and finishing sessions were closed. It is checked every ${MERGE_CHECK_MS / 60_000} minutes until it is merged; conflicts, failing checks and review comments are fixed by an agent.`);
    }
    if (event.event === 'pr_fixed') {
      run.stage = 'merge';
      run.merge.lastFixAt = Date.now();
      run.merge.pushedAt = Date.now(); // an approval from before this no longer covers the pull request
      (run.merge.history ??= []).push({ at: Date.now(), needs: run.merge.needs || [], summary: oneLine(event.summary, 1000) });
      run.merge.checkedAt = Date.now(); // CI needs a while on the new commits
      await this.close(run, 'prfixer');
      return this.note(run, `Fixed and pushed: ${String(event.summary || '').slice(0, 400) || 'no summary'}. Waiting for the merge again.`);
    }
  }

  async finish(run, nits = []) {
    run.stage = 'finish';
    run.nits = nits;
    run.risk = (await this.riskOf(run)) || run.risk || null;
    await this.launch(run, 'finisher', run.worktree.selector, PROMPTS.finish(run, nits));
    this.note(run, 'A finishing agent is making the pull request ready for review.');
  }

  /** The next bug hunt round, by the same bug hunter, on what changed since its last pass. */
  async startRereview(run) {
    run.stage = 'review';
    run.reviewingHead = await this.headOf(run);
    try {
      await this.tell(run, 'reviewer', PROMPTS.rereview(run, run.fixSummary));
    } catch (error) {
      // The bug hunter's terminal was closed (by hand, or Orca lost it): a new one reviews the whole pull request.
      console.error(`workflow ${run.id}: bug hunter unreachable (${error.message}); starting a new one`);
      await this.close(run, 'reviewer');
      await this.launch(run, 'reviewer', run.worktree.selector, PROMPTS.review(run));
      return this.note(run, `Fixes pushed. The earlier bug hunter's terminal was closed, so a new one started bug hunt ${roundWords(run.round)} on the whole pull request.`);
    }
    return this.note(run, `Fixes pushed. Bug hunt ${roundWords(run.round)} started on what changed since the last pass.`);
  }

  /** The commit the run's worktree is on, or null. */
  async headOf(run) {
    if (!run.worktree?.path) return null;
    const result = await this.hooks.git(run.worktree.path, ['rev-parse', 'HEAD']).catch(() => null);
    return result?.ok ? result.stdout.trim() || null : null;
  }

  /** A new run's delivery pipeline options from its project: on or off, the bug hunter's model, the run's own level. */
  pipelineOptions(remote, autonomyLevel) {
    const pipeline = this.projectSettings.get(remote).pipeline || {};
    const level = Number(autonomyLevel);
    return { pipeline: !!pipeline.enabled, reviewerModel: pipeline.enabled && pipeline.reviewerModel ? String(pipeline.reviewerModel) : null, delivery: Number.isInteger(level) && level >= 1 && level <= 5 ? { autonomyLevel: level } : {} };
  }

  /**
   * After the spec (and plan) are settled: the hidden acceptance tests first when the pipeline asks for them,
   * then the build, or the queue when the limits leave no room or another task edits the same files.
   */
  async startBuild(run) {
    const pipeline = this.hooks.pipeline;
    const settings = settingsOf(run).pipeline || {};
    if (pipeline && run.options.pipeline && settings.testCommand && run.acceptance?.length && !run.acceptanceDone) {
      run.stage = 'acceptance';
      const { main } = this.repo(run.project?.id);
      await this.launch(run, 'tester', main.selector, PROMPTS.tester(run, pipeline.acceptanceDir(run)));
      return this.note(run, 'A separate agent is writing the hidden acceptance tests from the spec. The builder will not see them.');
    }
    const why = pipeline?.canStart(run);
    if (why) {
      run.stage = 'queued';
      run.queued = { at: Date.now(), reason: why };
      return this.note(run, `Queued: ${why}. It starts by itself when there is room.`);
    }
    run.stage = 'setup';
    this.note(run, 'Creating the worktree and branch.');
    return this.setUp(run);
  }

  /** The pipeline found room for a queued run: its build starts. */
  async dequeue(run) {
    run.queued = null;
    run.stage = 'setup';
    this.note(run, 'There is room now: creating the worktree and branch.');
    try {
      await this.setUp(run);
    } catch (error) {
      run.stage = 'failed';
      run.error = error.message;
      this.note(run, `Could not start: ${error.message}`);
    }
  }

  /** Stops a run because someone asked for it, until it is resumed. */
  async pause({ id, why }) {
    const run = this.get(id);
    if (!this.roleOf(run)) throw bad('No agent is at work on this run, so there is nothing to pause');
    if (run.held) throw bad('This run is stopped already');
    await this.hold(run, oneLine(why, 300).replace(/\.$/, '') || 'paused', true);
  }

  /** Stops a run at a limit (or paused): it goes to a person, and unrelated runs continue. */
  async hold(run, why, paused = false) {
    const role = this.roleOf(run);
    // The stage stays; a held run is skipped by the tick until a person resumes it.
    run.held = { from: run.stage, why, at: Date.now(), ...(paused ? { paused: true } : {}) };
    if (role && run.agents[role]) await this.tell(run, role, `Stop now: ${why}. Do nothing more until you are told to go on.`).catch(() => null);
    this.note(run, paused ? `Paused: ${why}.` : `Stopped: ${why}. It waits for you; unrelated tasks continue.`);
  }

  /** A person lets a held run go on, with more budget. more: dollars added to its cost limit. */
  async resume({ id, more }) {
    const run = this.get(id);
    if (!run.held) throw bad('This run is not stopped at a limit');
    const { paused } = run.held;
    const limit = Number(settingsOf(run).pipeline?.costLimitTask) || 0;
    // A paused run was not stopped for its cost, so its limit stays.
    if (!paused) run.costAllowance = (run.costAllowance || 0) + (Number(more) > 0 ? Number(more) : limit || 5);
    run.held = null;
    const role = this.roleOf(run);
    if (role && run.agents[role]) await this.tell(run, role, 'You may go on now. Finish the step and report as you were asked.');
    this.note(run, paused ? 'Resumed.' : `Resumed with more budget (the limit is now about $${(limit + run.costAllowance).toFixed(2)}).`);
  }

  /** The spec changed mid-way: the agent at work gets the new spec, and the change is classified again. */
  async changeSpec({ id, spec }) {
    const run = this.get(id);
    const text = String(spec ?? '').trim().slice(0, 20_000);
    if (!text) throw bad('Write the new spec');
    if (ENDED.has(run.stage)) throw bad('This run has ended');
    run.spec = text;
    if (run.delivery) run.delivery.result = null;
    if (run.stage === 'acceptance') run.acceptanceDone = false;
    const role = this.roleOf(run);
    if (role && run.agents[role]) await this.tell(run, role, `The spec changed. This is the new spec; plan the rest of your work for it, and say in your summary what changed because of it:\n"""\n${text}\n"""`);
    if (run.merge) run.merge.checkedAt = 0;
    this.note(run, 'The spec changed. The agent at work was told, and the pull request is classified again.');
  }

  /**
   * The delivery policy a run is judged by: its project's settings, the rules in the repository's
   * .quarterdeck/rules as they are on the base branch (so a pull request can't loosen its own rules),
   * types made stricter by escapes, and the stop switch.
   */
  async policyOf(run) {
    const base = run.stackOn?.branch || run.base || 'main';
    const rulesAt = (path) => (run.worktree?.path ? this.hooks.git(run.worktree.path, ['show', `origin/${base}:${path}`]).catch(() => null) : null);
    let shown = await rulesAt('.quarterdeck/rules');
    if (!shown?.ok) shown = await rulesAt('.orca-deck/rules'); // the old name
    const state = this.hooks.delivery;
    const { settings } = resolveSettings(state?.org || {}, settingsOf(run), run.options?.delivery || {});
    return policyOf(settings, { repoRules: shown?.ok ? shown.stdout : '', tightened: state?.tightened(run.project?.remote) || {}, stopped: !!state?.stopped });
  }

  /** Gives the run the rules its builder and bug hunter follow, and their version, before the builder starts. */
  async takeRules(run) {
    const policy = await this.policyOf(run);
    const notes = this.hooks.board ? boardText(this.hooks.board.visible({ remote: run.project?.remote, task: run.id, domains: policy.domains.map((domain) => domain.name) })) : '';
    const check = run.options.pipeline ? '\n- Before you open the pull request, run `quarterdeck check` in the worktree (if the command exists): it applies these same rules to your diff. Fix what it reports.' : '';
    run.rules = { version: policy.version, builder: `${rulesFor(policy, 'builder')}${check}${notes ? `\n\n${notes}` : ''}`, reviewer: `${rulesFor(policy, 'reviewer')}${notes ? `\n\n${notes}` : ''}` };
  }

  /**
   * The classifier, report only: picks the lane the pull request would take if merging were automatic,
   * from its own checks on the pull request's exact commit. A new commit, other checks or other settings
   * give a new result; the same picture keeps the one there is. Nothing is merged.
   */
  async classifyRun(run, status) {
    if (!run.worktree?.path) return;
    const base = run.stackOn?.branch || run.base || 'main';
    const diff = await this.hooks.git(run.worktree.path, ['diff', '--numstat', `origin/${base}...HEAD`]).catch(() => null);
    const policy = await this.policyOf(run);
    const last = run.reviews?.at(-1);
    const input = {
      commit: status.head || null,
      worktreeHead: await this.headOf(run),
      flaky: !!run.merge?.flaky?.[status.head],
      ...(this.hooks.pipeline?.checks(run, status.head) || {}),
      files: diff?.ok ? parseNumstat(diff.stdout) : [],
      checks: status.checks,
      threads: status.threads || 0,
      changesRequested: status.changesRequestedAt > (run.merge?.lastFixAt || 0),
      // Important findings of the last round that a fixer then fixed are not open; the fixes, not reviewed again, make the commit newer than the review.
      review: last ? { head: run.reviewedHead || last.head || null, important: run.cleanExit || run.fixes?.some((fix) => fix.round === last.round) ? 0 : last.important.length } : null,
      kind: run.kind || null,
      // A person approved the spec before the build (the plan step): new behaviour was already judged by a person.
      specApproved: !!run.planApprovedAt,
      failingTest: run.kind === 'bug' ? !!run.failingTest?.commit : null,
    };
    const result = classify(input, policy);
    if (!diff?.ok) {
      result.lane = 'person';
      result.reasons.unshift('the diff could not be read, so nothing was checked');
    }
    // The builder followed the rules of the version it was given; other rules now mean it never saw them.
    if (run.rules?.version && run.rules.version !== policy.version && ['auto', 'proof'].includes(result.lane)) {
      result.lane = 'person';
      result.reasons.unshift(`the rules changed since the builder started (version ${run.rules.version}, now ${policy.version})`);
      result.deciding = 'rule version';
    }
    run.delivery ??= {};
    const before = run.delivery.result;
    const picture = JSON.stringify([result.commit, result.lane, result.reasons, result.ruleVersion]);
    if (before && JSON.stringify([before.commit, before.lane, before.reasons, before.ruleVersion]) === picture) return;
    result.at = Date.now();
    run.delivery.input = input;
    run.delivery.result = result;
    (run.delivery.history ??= []).push({ at: result.at, commit: result.commit, lane: result.lane, deciding: result.deciding, ruleVersion: result.ruleVersion });
    run.delivery.history = run.delivery.history.slice(-30);
    const words = { auto: 'would merge by itself', proof: 'would merge by itself, with proof', person: 'needs a person', back: 'would go back to the builder', waiting: 'waits for its checks' }[result.lane];
    if (result.lane !== 'waiting' || !before) this.note(run, `Pipeline (report only): ${words}${result.lane === 'auto' ? '' : `: ${result.reasons[0]}`}. Rules version ${result.ruleVersion}; nothing merges by itself.`);
  }

  /**
   * A merged change that turned out bad: an escape. Two escapes in the last 100 automatic merges of one
   * type of change make that type one step stricter for the project; only a person moves it back.
   */
  markEscape({ id, note }) {
    const run = this.get(id);
    if (!run.delivery?.result || run.pr?.state !== 'MERGED') throw Object.assign(new Error('Only a merged, classified change can be an escape'), { status: 400 });
    run.delivery.escape = { at: Date.now(), note: oneLine(note, 1000) };
    run.delivery.spotChecked = true;
    this.note(run, `Marked as an escape${note ? `: ${oneLine(note, 300)}` : ''}. Turn it into a test or a rule, and a task to fix the cause.`);
    const remote = run.project?.remote;
    const state = this.hooks.delivery;
    if (state && remote) {
      const found = escapeTightening(this.runs.filter((item) => item.project?.remote === remote));
      const now = state.tightened(remote);
      const added = Object.keys(found).filter((type) => !now[type]);
      if (added.length) {
        state.setTightened(remote, { ...now, ...found });
        state.note(`${remote}: ${added.join(', ')} made one step stricter after two escapes in the last 100 automatic merges`);
        this.note(run, `Two escapes in the last 100 automatic merges: ${added.join(', ')} ${added.length === 1 ? 'is' : 'are'} now one step stricter for this project.`);
      }
    }
    this.save();
    return run;
  }

  /** A person looked at a spot-checked change and found it fine. */
  markSpotChecked({ id }) {
    const run = this.get(id);
    if (!run.delivery) throw Object.assign(new Error('This run was not classified'), { status: 400 });
    run.delivery.spotChecked = true;
    this.note(run, 'Spot check: looked at by a person, fine.');
    this.save();
    return run;
  }

  /** The change's risk tier from its diff against the branch it goes into, or null when git cannot tell. */
  async riskOf(run) {
    if (!run.worktree?.path) return null;
    const base = run.stackOn?.branch || run.base || 'main';
    const result = await this.hooks.git(run.worktree.path, ['diff', '--numstat', `origin/${base}...HEAD`]).catch(() => null);
    return result?.ok ? riskTier(parseNumstat(result.stdout), settingsOf(run).sensitivePaths) : null;
  }

  /**
   * After a bug fix's failing test was committed, later commits may add tests but not change the lines of
   * that test. Returns true when the work went back to the agent to put the test back. Twice at most;
   * after that the reviewer and the user judge it.
   */
  async guardTest(run, role, reply) {
    const test = run.failingTest;
    if (!test?.commit || !test.files?.length || !run.worktree?.path) return false;
    const result = await this.hooks.git(run.worktree.path, ['diff', '--numstat', test.commit, 'HEAD', '--', ...test.files]).catch(() => null);
    if (!result?.ok) {
      if (!run.testGuardError) {
        run.testGuardError = true;
        this.note(run, `Could not compare the failing test with commit ${test.commit.slice(0, 9)}; it is not checked.`);
      }
      return false;
    }
    const weakened = weakenedFiles(result.stdout);
    if (!weakened.length) return false;
    run.testGuards = (run.testGuards || 0) + 1;
    if (run.testGuards > 2) {
      if (!run.testGuardGaveUp) {
        run.testGuardGaveUp = true;
        this.note(run, `The failing test is still changed (${weakened.join(', ')}) after two requests to keep it. Left for the bug hunter and you to judge.`);
      }
      return false;
    }
    await this.tell(run, role, PROMPTS.testWeakened(run, weakened, reply));
    this.note(run, `The failing test was changed after it failed (${weakened.join(', ')}). Sent back to the ${role} to fix the code instead.`);
    return true;
  }

  /** Stage 2: latest main, a new worktree and branch, and a fresh builder session. */
  async setUp(run) {
    const { repo, main } = this.repo(run.project?.id);
    // Not every repository calls its default branch "main".
    const head = await exec('git', ['-C', main.path, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    const base = head.ok && head.stdout.trim().startsWith('origin/') ? head.stdout.trim().slice('origin/'.length) : 'main';
    // A stacked piece starts from the branch of the piece it builds on.
    const from = run.stackOn?.branch || base;
    run.base = base;
    const fetched = await exec('git', ['-C', main.path, 'fetch', 'origin', from, ...(run.mergeIn || [])], { timeout: 120_000 });
    if (!fetched.ok) throw new Error(`git fetch failed: ${fetched.stderr.trim().split('\n')[0]}`);

    const name = `${slug(run.title)}-${run.id.slice(-4)}`;
    // A piece's worktree sits under its task's worktree in Orca, so the pieces are found together there.
    // When the user removed the task's worktree, the piece gets one of its own.
    const home = run.parent && this.runs.find((item) => item.id === run.parent.id)?.home;
    const under = home && this.world().worktrees.some((item) => item.path === home.path) ? home.path : null;
    const worktree = await this.makeWorktree(repo, { name, from, branch: run.branchWanted, comment: `Workflow: ${run.title}`, parent: under });
    run.worktree = { name, path: worktree.path, selector: worktree.selector, branch: worktree.branch || run.branchWanted };
    // The other earlier pieces this one needs, when there are more than one.
    for (const branch of run.mergeIn || []) {
      const merged = await exec('git', ['-C', worktree.path, 'merge', '--no-edit', `origin/${branch}`], { timeout: 120_000 });
      // One that does not merge cleanly is left to the builder, who is told to merge it first.
      if (!merged.ok) {
        await exec('git', ['-C', worktree.path, 'merge', '--abort']);
        (run.mergeConflicts ??= []).push(branch);
      }
    }

    if (run.options.skipPermissions) allowEverything(worktree.path);
    run.stage = 'build';
    this.hooks.pipeline?.claim(run);
    await this.takeRules(run);
    await this.launch(run, 'builder', worktree.selector, PROMPTS.build(run));
    await this.close(run, 'understand');
    this.note(run, `Worktree "${name}" on branch ${run.worktree.branch}. The builder has started.`);
  }

  /** A branch name with the project's branch prefix ("naim/"), in place of a kind prefix ("fix/") if it has one, unless it has the project's already. */
  prefixed(run, branch) {
    const prefix = settingsOf(run).branchPrefix;
    return prefix && branch && !branch.startsWith(prefix) ? `${prefix}${branch.replace(KIND_PREFIX, '')}` : branch;
  }

  async makeWorktree(repo, { name, from, branch, comment, parent }) {
    await orca(['worktree', 'create', '--name', name, '--repo', `id:${repo.id}`, '--base-branch', `origin/${from}`, ...(branch ? ['--branch', branch] : []), ...(parent ? ['--parent-worktree', `path:${parent}`] : ['--no-parent']), '--comment', comment]);
    // The new worktree shows up in Orca's listing a moment after it is created.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await this.refreshWorld();
      const worktree = this.world().worktrees.find((item) => item.repoId === repo.id && item.name === name);
      if (worktree) return worktree;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    throw new Error('The worktree was created but Orca does not list it');
  }

  /**
   * A split task gets a worktree of its own on the latest default branch. Its pieces' worktrees
   * are made under it, so in Orca they show as one family, and the user can open a terminal
   * or an agent there to give instructions about the whole task.
   */
  async makeHome(run) {
    const { repo, main } = this.repo(run.project?.id);
    const head = await exec('git', ['-C', main.path, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    const base = head.ok && head.stdout.trim().startsWith('origin/') ? head.stdout.trim().slice('origin/'.length) : 'main';
    const fetched = await exec('git', ['-C', main.path, 'fetch', 'origin', base], { timeout: 120_000 });
    if (!fetched.ok) throw new Error(`git fetch failed: ${fetched.stderr.trim().split('\n')[0]}`);
    const name = `${slug(run.title)}-${run.id.slice(-4)}`;
    // The pieces' branches share a prefix such as "naim/"; the task's own branch uses it too.
    const prefix = settingsOf(run).branchPrefix || run.split?.pieces?.[0]?.branch?.match(/^[^/]+\//)?.[0] || '';
    const worktree = await this.makeWorktree(repo, { name, from: base, branch: `${prefix}${slug(run.title)}-${run.id.slice(-4)}`, comment: `Workflow: ${run.title} (split into ${run.split?.pieces?.length || 'several'} pieces)` });
    run.home = { name, path: worktree.path, selector: worktree.selector, branch: worktree.branch };
    return run.home;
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
