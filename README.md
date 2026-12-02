# Orca Deck

One local page with two lists: the pull requests waiting on you, and the agents Orca is running.
It reads through the `orca` and `gh` CLIs and has no dependencies.

```sh
npm start          # serves http://127.0.0.1:4517 and opens it
npm run dev        # same, restarting when server files change
npm test
```

Needs Node 20 or newer, the Orca app running, and `gh auth login` done.

## Pull requests

Tabs, left to right:

| Tab | Group | Meaning |
| --- | --- | --- |
| **Review** | New, not reviewed by you | Your review is requested and you have not reviewed yet |
| | Reviewed, all your comments addressed | Changed since your review, and every comment thread of yours is resolved or its code changed |
| **Re-review** | Changed, but some of your comments are not addressed | Changed since your review (new commits, replies or a new request), with threads of yours still open |
| **Waiting on others** | Changed after you approved | You approved, and commits landed afterwards. An approved pull request never returns to Review or Re-review, and carries an **Approved by you** tag |
| | Waiting on the author | You reviewed and nothing has changed since |
| | Approved by you | You approved the current head |
| **My pull requests** | | Yours, by review decision |
| **Discarded** | | Hidden until you restore them |

Click a row to see your comments and the new commits.

Only open pull requests with activity in the last 7 days are fetched (`PR_MAX_AGE_DAYS` changes that).
**Discard** hides a pull request from every tab and from the counts; it stays hidden, across restarts, until you press **Restore** on the Discarded tab.
The list is kept in `.data/discarded.json`.

Each row carries tags: CI passing or failing, the number of comments, how many review threads are resolved (`5/8 resolved`),
how many of your own threads were addressed (`yours 3/5 addressed`, meaning resolved or the code changed), new commits since your review, replies to you, merge conflicts and draft.

- **Approve** runs `gh pr review <n> -R <repo> --approve`, after a confirmation that lists unresolved comments, new commits and failing CI.
- **Review / Re-review** starts an Orca agent that runs the `/review-pr` skill on the pull request: `/review-pr <url> --repo <owner/name>`.
  The skill posts one review with inline comments, as a comment, never an approval. Tick **Dry run** to see the findings without posting.
  While it runs, the pull request row shows the progress: elapsed time, the tool in use, the agent's last message and its subagents, with **Watch in Orca**.
  The result stays on the row for ten minutes after it ends.
  When the agent stops and GitHub shows your new review, the server closes the session: the Orca tab and the Claude process with it.
  If the agent stops without posting (a question, an error), the session is left open for you. A dry run is always left open.
  The agent starts in a workspace that has the skill (`.claude/skills/review-pr`), preferring a checkout of the pull request's own repository.
- **See changes** opens GitHub on the changes since the commit you last reviewed.

## Fixing your own pull requests

On **My pull requests**, a button appears when something stands between a pull request and a merge. Its label says what: **Resolve conflicts**, **Make CI green**, **Address comments**, or any of them joined (for example "Resolve conflicts + make CI green").

It starts an agent running the `/fix-pr` skill in the Orca workspace on the pull request's branch; a workspace is created when there is none. The agent pushes to the pull request. It does not merge it or mark it ready. Progress shows on the row.
When the agent stops and nothing it was asked to fix is left, its session is closed. Otherwise the session stays open so you can read its report.

The skill lives in `skills/fix-pr/SKILL.md`. The server copies it to `~/.claude/skills/fix-pr/` when the button is used, so it loads in every checkout; edit the copy in this project.

## Task workflow

**New task** runs one task through eight fixed steps in olyvr. Each step is a Claude Code session in Orca; the dashboard starts them, reads their results and passes work between them.

1. **Understand.** An agent reads the code and asks questions. They pop up on this page; answer and it asks again or writes a spec.
2. **Set up.** A new Orca worktree and branch from the latest `origin/main`, and a new Claude session in it.
3. **Build.** That session implements the spec.
4. **Self-test.** It runs the app (beta build, dev profile) and tests end to end, in a new Brave window started in debug mode if it needs a browser.
5. **Manual test.** You get a checklist. Tick every item to go on, or send a problem back to the builder.
6. **Draft pull request.** With a description, screenshots and what a reviewer should verify. With "Ask me before the pull request is created" on (the default) it waits for your button.
7. **Bug hunt.** A second agent reviews and tests the pull request. Its bug list goes privately to the builder, who fixes it and gets CI green, then the hunter looks again. Ends when the hunter finds nothing, or after 3 rounds.
8. **Ready.** A last agent marks the pull request ready for review.

Each run is drawn like a CI pipeline: a node per step with its state and time, and the bug-hunt loop boxed with its round count. Under it, the step running now: the agent's session title, its workspace and branch, what it is doing, when it last did something, and what it has used.

Agents report by ending their turn with a json block; the server reads it from Claude Code's own session file under `~/.claude/projects` (Orca shortens long messages).
If an agent stops without one, the run shows **Ask it again**. Runs are kept in `.data/workflows.json`. **Cancel** stops the run and closes its agent sessions; the worktree is left as it is.

## Agents

Totals first: how many agents are working and how many need you, the tokens they have used, and their memory and CPU.
Then one line per working agent with its own tokens, memory and CPU; idle agents are folded away underneath. Click a name to open that agent in Orca.

- **Tokens** are what the agent sent and wrote since its session began, read from Claude Code's session files in `~/.claude/projects`. Hover for what it wrote, what was re-read from the cache, and its context size now. A dash means the session file was not found (some resumed sessions).
- **Memory and CPU** come from `orca diagnostics memory`: the agent's terminal and everything it started. 100% CPU is one core. Chat agents have no terminal, so no figures.

The server still records each agent's state changes into `.data/lifecycle.jsonl` (kept 7 days).

## Refreshing

Each list has its own **Refresh** button and **Auto refresh** interval, remembered in the browser. The default is 1 minute.

| List | Intervals |
| --- | --- |
| Pull requests | 30 sec, 1 min, 2 min, 5 min, 15 min, off |
| Agents | 5 sec, 15 sec, 30 sec, 1 min, 5 min, off |

Pull requests start at 30 seconds because one GitHub read takes about ten. A hidden browser tab does not refresh; it catches up when you return.

## Files

```
server.mjs          HTTP server and the three actions: approve, review with /review-pr, open in Orca
lib/orca.mjs        `orca ... --json` wrapper and the agent snapshot
lib/github.mjs      Pull request query and the status rules (classify)
lib/lifecycle.mjs   Records agent state changes
lib/stats.mjs       Tokens, memory and CPU per agent
lib/workflow.mjs    The task workflow: steps, agent prompts, hand-offs
lib/exec.mjs        Runs a command without a shell
skills/fix-pr/      The /fix-pr skill: conflicts, CI, review comments
public/             The page: index.html, app.js, styles.css
```

Environment variables: `PORT` (4517), `PR_MAX_AGE_DAYS` (7), `ORCA_POLL_MS` (3000), `WORKFLOW_REPO` (`github.com/xfabric-sec/olyvr`), `ORCA_BIN`, `GH_BIN`.

## Security

The server listens on 127.0.0.1 only. Every API call needs a token generated at start and embedded in the page,
and requests under any other hostname are refused, so another website cannot drive your CLIs through it.
