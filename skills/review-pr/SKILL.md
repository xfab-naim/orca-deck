---
name: review-pr
description: Review a GitHub pull request thoroughly (correctness, repo rules, tests, security, design) and post the findings as one review with inline comments through the gh CLI. Use when asked to review a PR by number, URL or branch and leave comments on it, e.g. "review PR 1103", "review and comment on this PR". Pass --dry-run to review without posting.
argument-hint: <pr number | url | branch> [--dry-run] [--repo OWNER/NAME]
---

# Review a pull request and post comments

Input: a PR (number, URL or branch) and optional flags.

- `--dry-run`: do the full review, show what would be posted, post nothing.
- `--repo OWNER/NAME`: defaults to the repo of the current checkout.

The review is posted as **one** GitHub review with event `COMMENT`. Never `APPROVE` or
`REQUEST_CHANGES` unless the user asks for that in their own words.

## 1. Gather the PR

```bash
gh pr view <pr> --json number,title,body,author,baseRefName,headRefName,headRefOid,url,files,additions,deletions,isDraft,state
gh pr diff <pr>
gh api repos/{owner}/{repo}/pulls/<n>/comments --paginate   # existing inline comments
gh pr view <pr> --comments                                   # existing conversation
gh pr checks <pr>                                            # CI state, for context only
```

Get the full files at the PR's head, not only the diff, without touching the working tree:

```bash
git fetch origin pull/<n>/head:refs/review/pr-<n>
git show refs/review/pr-<n>:<path>          # a changed file at head
git show origin/<base>:<path>               # same file before the change
git grep <symbol> refs/review/pr-<n>        # callers and other uses at head
```

Don't `git checkout` the PR in the user's working tree. If running code is needed, use a temporary
worktree under the scratchpad and remove it after.

If the PR is closed or merged, say so and ask before reviewing.

## 2. Load the rules the PR must follow

Read `CLAUDE.md` and `AGENTS.md` at the root, then every `AGENTS.md` / `CLAUDE.md` in a directory
the PR touches (and its parents). That includes any design record (ADR) those files
name for the code the PR touches. A broken repo rule is a finding; quote the rule.

Read the PR description and any linked issue: the review checks the PR against what it claims to do.

## 3. Review

Read every changed hunk, with enough of its file and its callers to judge it. Look for, in order:

1. **Correctness**: logic errors, wrong conditions, off-by-one, missing awaits, unhandled errors,
   races, state that goes stale, broken callers of a changed signature, edge cases (empty, None,
   large, concurrent, Windows paths).
2. **Does it do what it says**: description vs. code; missing pieces; dead code left behind.
3. **Security and data**: injection, secrets in code or logs, auth checks, unsafe paths, data
   loss on migration, user data read outside what a source selected.
4. **Repo rules**: CLAUDE.md / AGENTS.md / ADR rules (naming, layering, feature flags, UI copy,
   screenshots for UI changes).
5. **Tests**: changed behaviour without a test, tests that can't fail, tests asserting the bug.
6. **Design and simplicity**: duplication of an existing helper, needless complexity. Only when it
   matters; skip style a formatter or linter already enforces.

For a large PR (roughly 15+ files or several areas), split the files by area and run parallel
`Agent` reviewers, one per area, each given the PR number, its file list, the rules from step 2
and this checklist, asked to return findings as `path`, `line` (at head), `severity`, `problem`,
`evidence`. Then do step 4 yourself on everything they return.

## 4. Verify every finding

Before a finding goes in, confirm it against the code at head: open the lines, trace the caller
or the value, check that a guard doesn't already exist elsewhere. Drop anything you can't back with
a concrete scenario (inputs or state, and the wrong result). Drop duplicates of comments already on
the PR. Fewer true comments beat many guesses.

## 5. Write the comments

Each comment:

- Starts with a severity tag: `**Bug:**`, `**Rule:**`, `**Security:**`, `**Test:**`,
  `**Suggestion:**` or `**Nit:**`.
- Says what is wrong, the scenario where it fails, and the fix, in a few sentences. Plain prose, no
  praise, no hedging filler.
- Uses a GitHub ```` ```suggestion ```` block when the fix is a small exact replacement of the
  commented lines.
- Anchors on the line at head (`side: RIGHT`). Use `start_line` for a multi-line range. Use
  `side: LEFT` only to comment on a deleted line.
- Never contains secrets, tokens or customer data.

The summary (review body): 2–5 sentences on what the PR does and the overall verdict, then a
short list of the most important findings. Note anything you couldn't check (e.g. didn't run the
app). Don't repeat every inline comment.

Write it to `<scratchpad>/review-pr-<n>.json`:

```json
{
  "summary": "…markdown…",
  "comments": [
    {"path": "rebuild/backend/x.py", "line": 42, "body": "**Bug:** …"},
    {"path": "rebuild/ui/y.js", "start_line": 10, "line": 14, "body": "**Suggestion:** …"}
  ]
}
```

## 6. Post

The script is in this skill's own folder: `.claude/skills/review-pr/scripts/` in a checkout that has the
skill, otherwise `~/.claude/skills/review-pr/scripts/`. Use the one that exists.

Always dry-run first; it checks every comment against the diff:

```bash
python3 .claude/skills/review-pr/scripts/post_review.py <pr> <scratchpad>/review-pr-<n>.json --dry-run
```

A comment on a line the diff doesn't show can't be inline (GitHub rejects the whole review), so the
script moves it into the body under "Comments outside the diff". If one you meant to be inline got
moved, fix its `line` and dry-run again.

With `--dry-run` from the user, stop here and show the summary and comments. Otherwise post:

```bash
python3 .claude/skills/review-pr/scripts/post_review.py <pr> <scratchpad>/review-pr-<n>.json
```

Add `--repo OWNER/NAME` to both when not reviewing the current repo. If the post fails, relay the
`gh` error; don't retry with a different method.

## 7. Report back

Give the review URL the script prints, the count of inline comments, and a one-line list of the
most severe findings. If nothing survived verification, post only a short summary comment saying
so (empty `comments`), and tell the user.
