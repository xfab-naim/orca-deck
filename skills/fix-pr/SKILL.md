---
name: fix-pr
description: Get one of your own pull requests back into a mergeable state - resolve merge conflicts with its base branch, make failing CI green, and address unresolved review comments. Use when asked to fix, unblock or tidy up a pull request, or when invoked as /fix-pr.
argument-hint: <pr number | url> [--conflicts] [--ci] [--comments]
---

# Fix a pull request

Bring one pull request back to a state where it can be reviewed and merged, without changing what it is meant to do.

## Arguments

`$ARGUMENTS` is a pull request number or URL, then any of:

- `--conflicts`: resolve merge conflicts with the base branch.
- `--ci`: make the failing checks pass.
- `--comments`: address the unresolved review threads.

With no flag, look at the pull request and do every one of the three that applies.

## How to work

Load the skill `karpathy-guidelines` first (it may be listed as `andrej-karpathy-skills:karpathy-guidelines`) and follow it: state your assumptions, make the simplest and smallest change that does the job, touch only what the task needs, and verify the result. If the skill is not available, follow those points anyway.

Every command must finish by itself (nothing that waits for keyboard input). If a command shows no output for 5 minutes, stop it and decide again. Do not rerun a failing test in loops: after two attempts, report what you saw.

## Before changing anything

1. Read the pull request: `gh pr view <pr> --json number,title,body,url,headRefName,baseRefName,mergeable,isDraft,author,statusCheckRollup`. Read the description fully; it says what the change is for, and every fix below has to keep that intact.
2. Make sure you are working on its branch. If `git branch --show-current` is not the head branch, run `gh pr checkout <pr>`. If the working tree has uncommitted changes that are not yours, stop and say so; do not stash or discard them.
3. `git pull --ff-only` so you start from what is on GitHub.
4. Read the repository's own instructions (`CLAUDE.md`, `AGENTS.md`, `CONTRIBUTING.md`) and follow them for commands, style, commit messages and whether to merge or rebase.

Do the parts in this order: conflicts, then comments, then CI. CI goes last because the other two change the code it runs on.

## Conflicts

1. `git fetch origin <base>` and bring the base branch in. Merge it (`git merge origin/<base>`) unless the repository's instructions ask for a rebase. Never force-push unless the repository asks for rebases.
2. For each conflicted file, read both sides and the commits that produced them (`git log --merge -p -- <file>`). Keep the intent of both: the base branch's change and this pull request's change. Do not resolve by taking one side wholesale unless the other side is truly obsolete, and say so when you do.
3. Generated files (lockfiles, snapshots, built output) are regenerated with the project's own command, not edited by hand.
4. Build and run the tests that cover the files you touched before committing the merge.

## Comments

1. List the unresolved threads:

   ```
   gh api graphql -f query='query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{id isResolved isOutdated path line comments(first:30){nodes{author{login} body url}}}}}}}' -F owner=<owner> -F name=<repo> -F number=<number>
   ```

   Also read the review summaries and plain comments: `gh pr view <pr> --comments`.
2. Handle every unresolved thread, one of three ways:
   - **The reviewer is right**: make the change. Reply on the thread with what changed and the commit, then resolve the thread.
   - **Already done or no longer applies**: reply saying where, then resolve the thread.
   - **You disagree, or it needs a decision from the author**: reply with the reason or the question, and leave the thread open. Do not resolve a thread you did not act on.
3. Reply with `gh api repos/<owner>/<repo>/pulls/<number>/comments/<comment id>/replies -f body=...`; resolve with the `resolveReviewThread` GraphQL mutation and the thread `id`.
4. Keep replies short and factual. One commit per thread is not required; group related fixes.
5. Do not make changes nobody asked for while you are in the file.

## Keep the machine usable

Other agents are working on this machine at the same time. Run the tests that cover what you changed, not the whole suite: no full `make check`, no full end-to-end or UI suite, no parallel test shards locally. The complete run is CI's job; push and read its result.

## CI

1. `gh pr checks <pr>` to see what fails. For each failing check read the log: `gh run view <run id> --log-failed`.
2. Reproduce the failure locally with the same command CI runs, fix the cause, and run it again until it passes. Fix the code, not the check: do not skip, delete or loosen a test, raise a threshold, or add an ignore to get to green, unless the test itself is wrong, and then say why in the commit.
3. A failure that also happens on the base branch, or that passes when re-run unchanged, is not this pull request's fault. Re-run it once (`gh run rerun <run id> --failed`); if it still fails, report it instead of working around it.
4. Commit, push, then `gh pr checks <pr> --watch` until the run ends. If it fails again, repeat. Stop after three rounds and report what is still red.

## Finishing

Push everything. Leave the pull request's draft state, title and description as they are, unless a fix makes the description wrong; then correct that part. Do not merge, approve or mark it ready.

End with a short report:

- Conflicts: which files conflicted and how each was resolved.
- Comments: each thread, and whether it was fixed, answered or left open and why.
- CI: what failed, what fixed it, and the state of the checks now.
- Anything you could not do, and what you need from the author.
