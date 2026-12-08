# Running Orca Deck on Olyvr Code

Investigation of 2026-12-08, against the running Olyvr dev app (0.1.7-dev.24) and the Olyvr source at
`xfabric-sec/olyvr` commit `06c4afd19` (`rebuild/backend/olyvr_app_v2/code`).

## Verdict

Yes, it can be done, but not without a change in Olyvr.

- Olyvr's backend already does everything Orca Deck needs from Orca: list projects and sessions, start a session
  in a new worktree on a chosen branch with a chosen agent, model and permission mode, send it a message, stop it,
  read its events, its subagents and its pending approvals.
- Claude sessions in Olyvr are headless `claude -p` processes with a known Claude session id
  (`cli_session_id`), and their files are in `~/.claude/projects` as usual. Token counts, the daily price and
  reading a step's json result keep working, with less guessing than today (no marker search needed).
- **The blocker:** nothing outside Olyvr may call that API. Checked live: every `/api/dev/*` route answers 401 to
  the token Olyvr publishes for outside tools (`~/.olyvr/cli.json`), to a project agent's `OLYVR_API_TOKEN`, and
  to no token. The `cli.json` token opens only `POST /api/cli/memory` and `POST /api/cli/world`
  (`olyvr_app_v2/cli/contracts.py`). The full-access token goes only to the Electron shell, over stdout.

So the work is one small Olyvr change (an API that a local tool may use) plus a backend layer in Orca Deck.

## What Orca Deck uses from Orca, and the Olyvr equivalent

| Orca Deck needs | Orca today | Olyvr Code | Status |
| --- | --- | --- | --- |
| Projects and their repositories | `orca repo list` | `GET /api/dev/projects` | Exists |
| Agents with state, last message, tool | `orca worktree ps`, `orca agent list` | `GET /api/dev/projects/{id}/sessions?found=false`; `status`, `running`, `last_answer`, `turn_started_at`; tool in use from the newest events | Exists, state mapped by Deck |
| Needs you | Orca's `blocked` / `waiting` / agent wait | `GET /api/dev/pending`, `GET .../approvals` | Exists |
| Subagents of an agent | `children` in `worktree ps` | `GET /api/dev/sessions/{id}/subagents` | Exists |
| New worktree on a branch | `orca worktree create --base-branch --branch` | workstream resource with `branch` | Exists, see branch note |
| Start an agent with a prompt, harness and model | `orca agent launch --agent --model` | `POST /api/dev/resources/session` with `runtime`, `model`, `effort`, `permission`, `workstream_id` | Exists |
| Send a message to a running agent | `orca terminal send` | `POST /api/dev/sessions/{id}/messages` (queued while a turn runs) | Exists |
| Read what an agent said | `orca agent read`, session file | `last_answer`, `GET .../events`, session file via `cli_session_id` | Exists, better |
| Close a session | `orca terminal close` | `POST .../stop`, then `POST .../archive` | Exists. Never `DELETE`: it removes the worktree |
| Installed harnesses and models | `orca agent installed` | `GET /api/dev/runtimes`, `GET /api/dev/runtimes/{name}/models` | Exists; only claude, codex, opencode |
| Memory and CPU per agent | `orca diagnostics memory` | none | Deck reads `ps`: the process carries `--session-id <cli_session_id>` |
| Open the agent in the app | `orca terminal switch` | none found (no `olyvr://` link) | Gap: needs an Olyvr route, or Deck shows the transcript itself |
| Authenticate from outside | Orca CLI, no token | none for `/api/dev/*` | **Blocker** |

## The Olyvr change (step 1, in the Olyvr repository)

Give local tools a scoped token for the session routes, the way `olyvr-cli` has one for memory search.

1. A new scope, say `tools`, in `LocalSessions` (`olyvr_app_v2/core/local_session.py`) with its own token,
   written to `~/.olyvr/cli.json` next to the CLI token (`olyvr_app/bootstrap.py`), only when the person turns on
   **Settings → Developer → Let local tools run agents**. Off by default.
2. Its routes, and no others: `GET /api/dev/projects`, `GET /api/dev/pending`, `GET /api/dev/runtimes...`,
   `/api/dev/projects/{id}/sessions`, `/api/dev/sessions/{id}` and its `events`, `subagents`, `approvals`,
   `messages`, `stop`, `archive`, `model`, and `/api/dev/resources/{session,workstream}` for create, get and the
   `close` action.
3. Optional: `POST /api/dev/sessions/{id}/focus`, which brings the window to that session, for the Deck's
   "Watch" button.

Security: the token sits in a file any process of the person can read, and it can start agents with full
permissions. That is what the `orca` CLI allows today, but it is Olyvr's call, hence the setting. This needs
agreement from the Olyvr team before step 2 starts.

## Orca Deck changes (step 2, in this repository)

1. **A host layer.** `lib/host.mjs` with one interface: `snapshot()`, `createWorktree()`, `launch()`, `send()`,
   `close()`, `focus()`, `harnesses()`, `processes()`. `lib/orca.mjs` becomes the Orca implementation, unchanged in
   behaviour. `lib/olyvr.mjs` is the new one: HTTP to `127.0.0.1:<port>` with the token from `~/.olyvr/cli.json`,
   read again after a 401 (it changes on every Olyvr start).
2. **Choosing the host.** `orca-deck config host orca|olyvr`, and `doctor` checks the chosen one. One host per
   server; running both at once is not in this plan.
3. **Snapshot mapping.** Olyvr project → Deck repo list (each repository with a GitHub remote). Workstream →
   worktree. Session → agent: `running` → working; a pending approval → blocked (needs you); `done`/`failed`/
   `stopped`/`interrupted` → idle with that note. Tool in use: the last `tool_use` event of a running turn.
4. **Branches.** Olyvr reuses a local branch of the given name, else makes a new one from the repository's
   default branch, not from `origin`. So Deck makes the local branch first: `git fetch origin <base>` then
   `git branch <new> origin/<base>` for a workflow, `git fetch origin <pr-branch>:<pr-branch>` for Fix PR, then
   creates the workstream with that branch name.
5. **Launching.** Workflow steps start with `permission: "full"` (they run unattended today too), Review a PR
   with `"auto"`. The model and "Auto" per step pass through as `model`. Skills: Claude gets `/review-pr ...` as
   today; codex and opencode get "read this file".
6. **Results.** Read the step's json from the session file found by `cli_session_id` (Claude), else from
   `last_answer`. The marker in the prompt stays, so old runs keep resolving.
7. **Closing.** stop, then archive. The workflow's "worktree is left as it is" rule holds.
8. **Stats.** Tokens and price: unchanged (session files). Memory and CPU: `ps` rows whose command has
   `--session-id <cli_session_id>`, plus their children.
9. **Watch button.** Uses the focus route when Olyvr has it, else opens a transcript view in Deck from `events`.
10. **Approvals (new, small).** Sessions in "ask" mode can wait on an approval. Deck shows it under "needs you"
    with Allow and Deny, through `POST .../approvals/{id}`. Without it, a review agent in ask mode would hang.

Tests: unit tests for the snapshot mapping and the branch steps against recorded API replies; then one manual run
of each flow (review a PR, fix a PR, a full workflow, Jira start) against the dev app.

## What changes for the person

- Agents appear in Olyvr Code's sidebar under their project, each in its own workstream, instead of Orca tabs.
- Only Claude, Codex and opencode can be chosen; Orca's other harnesses (Cursor and the rest) are not there.
- A workflow's project is an Olyvr project, so the repository must be added to Olyvr first.

## Not possible without the Olyvr change

- Using the project agent's MCP (`/api/dev/mcp/{project}`, which can create sessions): its token exists only
  inside an Olyvr session's environment, is per project, and changes on every Olyvr start.
- Starting `claude` ourselves in a project folder: Olyvr would list it as a "found" session, but Deck could not
  adopt it, see approvals or follow it in the app without the API anyway.

## Order and size

| Step | Where | Size |
| --- | --- | --- |
| 1. Scoped token and setting | Olyvr | Small (a scope, a route list, a toggle), plus review of the security choice |
| 1b. Focus route | Olyvr | Small, optional |
| 2.1–2.2 Host layer, Orca kept as is | Deck | Medium refactor, no behaviour change; can start now |
| 2.3–2.8 Olyvr host | Deck | Medium |
| 2.9–2.10 Watch and approvals | Deck | Small |

Step 2.1–2.2 is safe to do before Olyvr agrees, since it changes nothing for Orca users.
