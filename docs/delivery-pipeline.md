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
| **2. Report only** | **Classifier, rules and settings. People still merge.** | **It rates 300 changes as safe to merge, with no serious miss** |
| 3. Level 3 | Automatic merging for ordinary code, staged release, automatic revert | 100 merges with fewer than 2 escapes |
| 4. Level 4 | Proof for each sensitive type, one at a time | Each type has a clean record |
| 5. Scale | Task graphs, scheduler and work board across many repositories | The measures hold at 3 times the volume |

Orca Deck now has **phase 2**. Phase 1 belongs to the repository's own setup (branch protection, required checks, a merge queue on GitHub). The task workflow already gives each step its own agent session, so the builder, the bug hunter and the fixer are separate.

## What is built

Code: [`lib/delivery.mjs`](../lib/delivery.mjs) (pure, tested in `test/delivery.test.mjs`), wired into [`lib/workflow.mjs`](../lib/workflow.mjs) (`classifyRun`, `takeRules`, `markEscape`) and the page.

### The classifier

It runs when a run's pull request is ready for review, and again whenever the pull request changes (it is looked at every 3 minutes). It reads the diff from the run's worktree and the pull request's state from GitHub; it does not rely on what the builder reported. A new commit gets a new result.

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

From the changed paths: docs, tests, ordinary code, dependency update, new dependency, database change, CI change, deployment files, infrastructure, domain contract, access control, the project's own sensitive paths, agent instructions (`CLAUDE.md`, `AGENTS.md`, `.claude/`, skills), and the pipeline's own rules (`.orca-deck/`).

### Autonomy levels

Set per project. A lane can be set per type of change on top of the level.

| Level | Merges without a person | A person approves |
|---|---|---|
| 1. Assisted | Nothing | Everything |
| 2. Routine | Docs, tests and dependency updates | All other changes |
| 3. Ordinary code | Any change that is not sensitive | Sensitive changes |
| **4. Proof (recommended)** | Sensitive changes too, once proven | New behaviour (a feature) and access control |
| 5. Hands-off | Everything, with proof | Large new work (a feature over 400 lines), and the pipeline's own rules |

A change to `.orca-deck/` goes to a person at every level.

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

In a project's settings, and in the repository's `.orca-deck/rules`, read from the base branch so a pull request cannot loosen its own rules. One per line:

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
- Agents cannot change the rules that judge them: `.orca-deck/` changes always go to a person, and the rules are read from the base branch.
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

## Not built yet

- **Automatic merging** (phase 3): a merge queue that alone writes to the main branch, tests changes in groups and merges the classified commit. Nothing in Orca Deck merges.
- **Release and watch**: staged release to a small group, comparison with the previous release, automatic revert.
- **Hidden acceptance tests** written by a different agent, line coverage and mutation testing.
- **Proof checks** for every sensitive type except CI.
- **Task graphs, scheduler and work board** across requests and repositories. Splitting a task into pieces (with the order they merge in) is the closest thing today.
- **Organisation and domain settings**, and a second admin to approve looser settings. Orca Deck is one person's dashboard, so settings are per project and you are the admin.
- Cost limits per task and per month.

## Decisions needed

1. Who is the admin, and who approves looser settings?
2. Who owns each domain?
3. Which signals count as a regression, and at what threshold?
4. Which repository goes first?
5. What is the cost limit per task and per month?
6. Does any customer or regulator require human approval, and for which changes?
