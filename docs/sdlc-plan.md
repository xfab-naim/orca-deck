# Plan: bringing the AI-native SDLC into the task workflow

Status: Phases 1 to 3 are built (pull request "Bring the AI-native SDLC into the task workflow"). Phase 4 and step 6 of Phase 2 (the review loop for pull requests outside workflows) are not started.

What was built differs from the proposal in a few places:

- The plan is not committed as `plan.md`. The first agent works in the main checkout before any worktree exists and must not change files, so the plan travels in the run, is shown on the page and is given to the builder.
- The two reviewers and the verifier run as subagents of the bug hunter's own session (two hunts side by side, then a verifier in a fresh context), not as three dashboard sessions. Agents without subagents do two passes themselves.
- Nits left after a clean round are given to the finisher, which fixes the small ones; no extra review round is spent on them.
- The risk tier uses rules only (paths and size), no model call. "Needs 2 approvals" is advice shown on the run; GitHub's own branch rules decide what can merge.

Sources:

- [The AI-native SDLC playbook](https://claude.com/resources/articles/the-ai-native-sdlc-playbook) (Anthropic Applied AI, August 2026)
- [Solving code review at Anthropic](https://claude.dev/blog/solving-code-review-at-anthropic/) (Claude Code team, October 2026)

## Where the workflow stands

The task workflow already does much of what the two articles describe:

- Each run works in its own worktree and branch, and several run side by side.
- An agent reads the code and asks questions before anything is built.
- Build, self-test and manual test, with a way back to the builder.
- A separate reviewer agent hunts bugs, a fixer fixes them, at most 3 rounds.
- After "Ready for review" the run waits for the merge, checks GitHub every 3 minutes and fixes conflicts, failing checks and review comments, at most 5 rounds.
- A person merges every pull request. The task workflow never approves its own pull requests. The review loop approves other people's pull requests once a review found nothing and CI, conflicts and your comments are clear (your choice, switchable).

## Gaps

| Idea from the articles | Today | Gap |
| --- | --- | --- |
| Each stage commits a file the next stage reads (`intent.md`, `spec.md`, `plan.md`) | The understand step writes notes into the run | No plan file and no plan approval before the build |
| A `REVIEW.md` per repository: what failure looks like, a cap on nits, paths to skip | The review prompt is fixed | No per-repository tuning |
| Several reviewers, then verifiers that keep only findings they agree are real | One reviewer | Noise; fix rounds spent on nits |
| Findings tagged Important, Nit or Pre-existing | No tags | The fixer fixes everything, including old bugs the change did not add |
| About 3 rounds, later rounds look only at the new diff, nothing posted twice | 3 rounds, each over the whole change | Rounds repeat themselves |
| Bug fixes start with a failing test that is then not edited | Not enforced | |
| Evidence in the pull request: Testing, Risk, How to revert | Self-test output is not in the pull request | |
| Risk tier decided by the change (low, medium, high) | None | Every pull request looks the same |
| An approval covers one commit; an agent's push needs approval again | The merge-stage fixer pushes after approval | Approval is lost silently |
| A comment that keeps coming back is fixed at its source (`CLAUDE.md`, a skill, a lint rule) | None | The same mistakes return |
| Metrics: share passing the first review, rounds to pass, time waiting on people, reverts | Only cost | |

## Phase 1: plan gate and evidence

Small, and the biggest gain for the effort.

1. The understand step writes `plan.md` in the worktree: the files that change, the order of work, the risks, and how the work will be proven (the commands to run and what healthy output looks like).
2. The run shows the plan with **Approve plan** and **Change** buttons. It is a project setting, off by default, like "Ask me before the pull request".
3. For a bug ticket, the builder first writes a failing test and commits it. Quarterdeck checks that later commits do not weaken that test. If they do, the run goes back to the builder.
4. The pull request description gets **Testing** (the real self-test output), **Risk** and **How to revert** sections.

## Phase 2: review quality

Makes the review and merge loops settle sooner, and saves the most money.

1. The reviewer reads `REVIEW.md` when the repository has one. Quarterdeck ships a sample.
2. Two reviewers run side by side. A verifier in a fresh context keeps only the findings both agree on and tags each one Important, Nit or Pre-existing.
3. The fixer fixes Important findings. Nits are capped at 5. Pre-existing findings are listed in the pull request and never fixed there.
4. From round 2 on, the reviewer looks only at the new diff and drops findings already raised.
5. After round 3, the run stops with "Reconsider the approach" and waits for you instead of starting a fourth round.
6. The review loop for pull requests outside workflows follows the same rules.

## Phase 3: risk and approval

1. Each pull request gets a risk tier from its changed paths and size, using rules plus a short model call. Sensitive paths set per project (authentication, billing, CI workflows) are always high.
2. The tier shows on the board card and in the Review & merge step. High risk shows "needs 2 approvals".
3. When an agent pushes after your approval, the run shows **Needs approval again**. Nothing merges by itself.

## Phase 4: learning loop and metrics

1. When the same kind of finding comes up in 3 or more runs in one repository, the assistant proposes a line for `CLAUDE.md` or a skill. After you agree, it opens a pull request with it.
2. A metrics panel built from run timelines: share passing the first review, average rounds to pass, time waiting on you at each gate, time in each board column, pull requests closed without merging, reverts.
3. Later: an eval set of 20 to 50 past tasks, used to check changes to `CLAUDE.md`, skills or prompts before they land.

## Left out on purpose

- Merging with no person at all, even for low risk. The review article says the circuit breakers for that do not exist yet. An agent never approves a pull request a workflow wrote.
- Deploy and production monitoring stages. Quarterdeck stops at the merge.
- Separate intent and spec files. For one-person tasks `plan.md` covers both.

## Order

Phase 1, then 2, 3 and 4. Phase 2 can go first if review rounds are the bigger cost.
