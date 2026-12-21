# REVIEW.md

Copy this file to the root of your repository (or to `.claude/REVIEW.md`) and change it. The task workflow's bug
hunter reads it before every review, and it wins over the general review rules where they differ.

## What counts as a failure here

- Data loss or corruption: a write that can be lost, a migration that cannot run twice, a delete without a check.
- Security: user input reaching a shell, SQL or HTML unescaped; a secret in a log; an endpoint without the auth check.
- Broken callers: a changed function signature, event name or response shape that other code still uses the old way.
- Behaviour the spec asked for that is missing or wrong, checked by running it.

## Leave alone

- Style and formatting; the linter and formatter handle them.
- Naming, unless a name says the opposite of what the code does.
- Generated files: `dist/`, `build/`, `*.lock`, `*.snap`.
- Code the pull request did not touch, except a bug it now calls into (report that as pre-existing).

## Nits

At most 3 nits a review. A nit must be worth a reviewer's minute.

## Tests

- A bug fix needs a test that failed before the fix.
- A test that only checks a mock was called is not a test of the behaviour.
