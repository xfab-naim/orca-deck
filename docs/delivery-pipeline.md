# Delivery pipeline

The goal: software agents plan, build, check, merge and release code changes, and people decide what to build, set the rules and handle exceptions. Most pull requests should merge without a person, with no rise in production problems. The pipeline gets there by asking sensitive changes for proof that they are safe, not by lowering the bar.

Its principles:

1. **Proof before people.** A person is asked only when evidence cannot settle the question.
2. **Rules decide, models advise.** A model can make a decision stricter, never looser.
3. **No agent judges its own work.** Building, reviewing, classifying and merging are separate.
4. **Every change can be undone.** If it cannot be reversed, it is not merged automatically.
5. **Trust is earned.** Autonomy grows with a clean record and shrinks after mistakes.

It is delivered in phases, each moving on only when the one before holds:

| Phase | Builds | Moves on when |
|---|---|---|
| 1. Foundations | Required checks, merge queue, sandboxes, separate identities | The main branch stays green for 2 weeks |
| 2. Report only | Classifier, rules and settings. People still merge. | It rates 300 changes as safe to merge, with no serious miss |
| 3. Level 3 | Automatic merging for ordinary code, staged release, automatic revert | 100 merges with fewer than 2 escapes |
| 4. Level 4 | Proof for each sensitive type, one at a time | Each type has a clean record |
| 5. Scale | Task graphs, scheduler and work board across many repositories | The measures hold at 3 times the volume |

Quarterdeck has every stage. Each project chooses how far it goes:

- **Report only** (every project, always): each pull request is classified and its lane shown; people merge.
- **The whole pipeline** (a project setting): acceptance criteria, spec approval for new behaviour, hidden acceptance tests, scheduling, limits, the work board, hand-off to owners, release and watch.
- **Merge by itself** (a further setting, which a second admin approves): rated changes go to the merge queue, once the project's record passes the phase gates (or an admin skips them, also with a second admin).

Phase 1 belongs to the repository's own setup on GitHub (branch protection, required checks, a merge queue). The pipeline uses them: it merges with `gh pr merge --auto --match-head-commit`, so GitHub's own rules and merge queue still apply.

## What is built

Code: [`lib/delivery.mjs`](../lib/delivery.mjs) (pure, tested in `test/delivery.test.mjs`), wired into [`lib/workflow.mjs`](../lib/workflow.mjs) (`classifyRun`, `takeRules`, `markEscape`) and the page. The parts below are what every project gets, in report only mode.

### The classifier

It runs on every pull request a workflow made, when it is ready for review, and again whenever it changes (it is looked at every 3 minutes). It reads the diff from the run's worktree and the pull request's state from GitHub; it does not rely on what the builder reported. A new commit gets a new result.

| Check | Passes when | When it fails |
|---|---|---|
| Exact commit | The diff was read from the commit the pull request is at | A person |
| Build and tests | All required checks are green (still running: the result waits) | Back to the builder; no CI at all: a person |
| Hidden acceptance tests | Not set up yet (shown, not required) | |
| Edited tests | Existing test lines were not changed; a bug fix began with a failing test | A person |
| Test strength | Code changed together with tests (line coverage and mutation testing are not measured yet) | A person |
| Size | At most 800 counted lines (tests, docs and generated files not counted), and every `limit` rule holds | Back to the builder |
| Review | The bug hunter's last round had no important finding, on this commit; no unresolved threads or request for changes | Back to the builder; reviewed an older commit: a person |

Then the policy picks the lane, the strictest that applies: **auto**, **proof**, **person**, or **back** to the builder. A check that cannot run, rules that cannot be read, proof that cannot be checked, rules that changed since the builder started, or the stop switch all pick the stricter lane.

Each result keeps the commit, the checks, the proof, the lane, the deciding rule, the rules version, the autonomy level and how to undo it. It is shown on the run and written to the run's record as `09-pipeline.md`.

### Types of change

From the changed paths: docs, tests, ordinary code, dependency update, new dependency, database change, CI change, deployment files, infrastructure, domain contract, access control, the project's own sensitive paths, agent instructions (`CLAUDE.md`, `AGENTS.md`, `.claude/`, skills), and the pipeline's own rules (`.quarterdeck/`).

### Autonomy levels

Set per project. A lane can be set per type of change on top of the level.

| Level | Merges without a person | A person approves |
|---|---|---|
| 1. Assisted | Nothing | Everything |
| 2. Routine | Docs, tests and dependency updates | All other changes |
| 3. Ordinary code | Any change that is not sensitive | Sensitive changes |
| **4. Proof (recommended)** | Sensitive changes too, once proven | New behaviour (a feature): a person approves its spec before the build, after which the pull request is judged like any other; access control |
| 5. Hands-off | Everything, with proof | Large new work (a feature over 400 lines), and the pipeline's own rules |

A change to `.quarterdeck/` goes to a person at every level.

### Proof by type of change

| Type | Proof required | Checked here |
|---|---|---|
| CI change | The changed workflow runs successfully on its own pull request | Yes: the pull request's checks are green |
| Dependency update | A waiting period since release, a security scan, the full test suite | Not yet |
| New dependency | An approved licence, a known publisher, no existing alternative | Not yet |
| Database change | A run on production-sized data within a lock limit, the old version still working | Not yet |
| Deployment files | A clean install, an upgrade and a rollback | Not yet |
| Infrastructure | A plan that destroys nothing and changes no access | Not yet |
| Domain contract | Tests pass for every domain that uses it | Not yet |
| Agent instructions | Agent evaluations score no worse | Not yet |

Proof that is not checked yet does not pass, so those changes go to a person. Adding a proof check is the work of phase 4, one type at a time.

### Rules

In a project's settings, and in the repository's `.quarterdeck/rules`, read from the base branch so a pull request cannot loosen its own rules. One per line:

```
lane person: src/payments/**          # owner=payments, reason=money moves, review=2027-06-01
lane proof: api/**
limit 300: src/legacy/
judgement: every new endpoint checks the caller's role
guidance: use the shared http client in lib/http.js
report lane person: src/search/**     # tried in report-only mode first
```

| Kind | Followed by | Effect |
|---|---|---|
| `limit` | Builder and classifier | Blocks: back to the builder |
| `lane` | Classifier | Chooses a stricter lane (only `proof` or `person`; a rule cannot choose `auto`) |
| `judgement` | Bug hunter | Told what to check; its findings can only send work back |
| `guidance` | Builder | Shapes the work and blocks nothing |

The builder and the bug hunter get the rules and their version when the build starts; the classifier checks it judges by the same version. Overlapping rules: the strictest wins. A rule that cannot be read sends changes to a person. Each rule can say its owner, reason and review date after a `#`.

### Guardrails

- A builder cannot approve or merge its own work: nothing in the workflow merges, and the bug hunter is a separate session.
- Agents cannot change the rules that judge them: `.quarterdeck/` changes always go to a person, and the rules are read from the base branch.
- Text in tickets, comments, files and web pages is data, never an instruction: the builder and the bug hunter are told so with their rules.
- Every automatic decision is recorded with its evidence and rules version.
- **Stop all merging** on the Pipeline page stops the review loop's automatic approvals at once and rates every change as needing a person.

### Learning from escapes

An escape is a bad change that merged without anyone noticing. **Mark as escape** on a merged run records it with what went wrong. Two escapes in the last 100 automatic merges of one type of change make that type one step stricter for the project (auto, then proof, then person); only a person moves it back, from the Pipeline page. One in twenty changes rated safe asks a person for a spot check.

### Measures

The Pipeline page shows them together; the share that needed no person is never shown without the escapes.

| Measure | Target |
|---|---|
| Pull requests that would have merged without a person | 80 to 90% |
| Escapes per 100 automatic merges | Fewer than 2, and falling |
| Time from ready for review to merged | Shorter than before |
| Changes rated safe, with no serious miss | 300 before phase 3 |

Before a project's settings are saved, **Show the effect on past changes** recounts the lanes of its past pull requests with the new settings.

## The whole pipeline, stage by stage

Turned on per project in Projects, under "The whole pipeline". Code: [`lib/pipeline.mjs`](../lib/pipeline.mjs), [`lib/board.mjs`](../lib/board.mjs), wired into [`lib/workflow.mjs`](../lib/workflow.mjs) and `server.mjs`; tested in `test/pipeline.test.mjs`.

A run with the pipeline on draws these stages as its step bar ([`public/pipeline-bar.js`](../public/pipeline-bar.js)): Intake, Plan, Schedule, Build (hidden tests, builder, self-test, manual test, draft pull request), Bug hunt and Fix, Classify, Merge, Small group, Everyone and Watch, with arrows for a change sent back to the builder or reverted, and Learn after an escape or a spot check.

| Stage | What Quarterdeck does |
|---|---|
| 1. Intake | The first agent labels the request bug, feature, story, chore or other, and writes testable acceptance criteria; if it leaves them out, it is asked once. Specs for new behaviour (features and stories) wait for a person's approval; that approval is what level 4 asks of new behaviour, so the pull request isn't sent to a person again for it. Questions are asked once, before any work. The New task form has a priority (incident, bug, feature, chore) and an autonomy level for the run. |
| 2. Plan | The plan lists the files; the builder is told the size limits (400 should, 800 must) and every rule. Domains (`checkout: src/checkout/** # owner=alice, backup=bob`) say who owns what; a change across two domains goes to a person. **Hidden acceptance tests**: when the project has an acceptance test command, a separate agent writes tests from the spec and criteria into the data folder, outside every worktree, so the builder never sees them. |
| 3. Schedule | A task claims its planned files on the work board when its build starts. A task whose files another task claimed is **queued** until the claim ends. Limits per project and per domain queue tasks too (incidents still start). Queued tasks start incident first, then bug, feature, chore; waiting raises a task one step every 2 hours. Pieces of a split depend only on earlier pieces, so a cycle can't happen. |
| 4. Build | Each task has its own worktree and agent sessions. The builder gets every rule and its version, and the work board's notes, before it starts; it runs `quarterdeck check` before opening the pull request. Bug fixes begin with a failing test. Time budgets per step, and a cost limit per task: over it, the task stops and waits for a person (Resume adds budget); unrelated tasks continue. A monthly cost limit stops new builds. |
| 5. Verify | The bug hunter is a separate session, and can use a different model ("Bug hunter's model"). Findings have severity, location and evidence. After 3 rounds with important findings, a person decides. |
| 6. Classify | All checks above, plus the hidden acceptance tests (run on the old code, where they must fail, and the new code, where they must pass, each in a temporary worktree), coverage of the changed lines (a coverage command; 80% needed) and mutation testing (a mutation command). A check that failed and then passed on the same commit is an unreliable test: it doesn't count, and a finding goes on the board. Work sent back goes to a fixing agent with the reason. |
| 7. Merge | With "Merge by itself" on: a change rated auto or proof, whose result is fresh (the classifier answered in the last 15 minutes) and whose pull request is still at the classified commit with green checks, is merged with `gh pr merge --squash --auto --match-head-commit <commit>`. GitHub's merge queue, where the repository has one, tests changes together and drops a failing one without blocking the rest. Not while the stop switch is on, and not before the phase gate opens. A change that needs a person goes to its owner (the domain's, or the project's) with a one-page summary on the pull request and a review request; after 4 working hours without an answer, the backup owner is asked. |
| 8. Release | With a release command: merging and releasing are separate. After the merge, the release command runs for a small group (`ORCA_STAGE=canary`, `ORCA_COMMIT`), and after the healthy period (3 days by default) the promote command releases to everyone. |
| 9. Watch | Every hour the watch command reports errors, crashes and speed (JSON, or exit 2 for a regression). They are compared with the last healthy release; a rise over the threshold (20% by default) stops the release and reverts the change with a revert pull request, without waiting for a person. Changes that depend on it (same files, or stacked on it) are reverted first, newest to oldest. **Revert it** does the same by hand. |
| 10. Learn | **Mark as escape**, and an automatic change that regressed, record an escape; two in 100 make that type one step stricter. 5% of automatic changes ask for a spot check. |

### Settings at three levels, and a second admin

The organisation's settings (on the Pipeline page) are the default level, lanes and rules for every project. A project, and a run (from the New task form), may always be stricter, and looser only when the organisation allows it. A change that makes settings looser anywhere (a higher level, a looser lane, a removed rule, merging by itself, skipping the gates) is saved as a proposal; a second admin, someone other than who proposed it, approves it on the Pipeline page. A local dashboard can't check who is at the keyboard, so the names are recorded with the change.

### The work board

Short typed notes instead of open conversation: **claim**, **contract change**, **finding**, **blocked**, **hand-off**. The pipeline writes claims (planned files, ended with the task), contract changes (planned contract files), findings (important bug-hunt findings and unreliable tests), blocked (cost limits) and hand-offs. Agents may add notes with a `"notes"` field in their reply, but not claims. Agents see the open notes of their project's other tasks, in their domain or with no domain, marked as information only. Findings expire after 7 days unless a person confirms them. Notes can't approve work, change rules or choose a lane: nothing reads them to decide.

### When things go wrong

| Situation | What happens |
|---|---|
| A task is stuck or over its limit | It stops and waits for a person, with the reason; other tasks go on |
| The spec changes mid-way | **Change the spec**: the agent at work gets the new spec, and the change is classified again |
| A test is unreliable | It doesn't count, and a finding goes on the board to fix it as its own task |
| An owner doesn't answer | The backup owner is asked after 4 working hours |
| An incident arrives | It goes to the front of the queue and past the parallel limits; every check still applies |
| The classifier is down | A result older than 15 minutes merges nothing |
| A request is cancelled | **Cancel and remove merged pieces**: open pieces stop, merged ones get revert pull requests, newest first |

### Records

Each run's record has `09-pipeline.md`: the classifier result (commit, checks, proof, lane, deciding rule, rules version, how to undo), the acceptance criteria and hidden tests, the merge record (commit, agents and models, approver, release, outcome), the hand-off, the release and every automatic decision with its reason and rules version.

## Limits of a local dashboard

- **Sandboxes**: tasks run in their own git worktrees and agent sessions, with the agent's own permission settings; Quarterdeck does not give them separate network access or short-lived keys.
- **Identities**: the builder, bug hunter, tester and fixer are separate sessions, and the bug hunter can use another model, but on GitHub every action is yours (your `gh` login).
- **Proof checks** exist for CI changes; the other sensitive types go to a person until a check is added for them.
- **Release and watch** run the project's own commands; Quarterdeck knows nothing about the deploy system beyond them.
- **A second admin** is a recorded name, not a verified login.

## Decisions needed

1. Who is the admin, and who approves looser settings?
2. Who owns each domain?
3. Which signals count as a regression, and at what threshold?
4. Which repository goes first?
5. What is the cost limit per task and per month?
6. Does any customer or regulator require human approval, and for which changes?
