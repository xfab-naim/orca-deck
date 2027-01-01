# Quarterdeck

A local dashboard for working with coding agents. One page shows the pull requests waiting on you, the agents
[Orca](https://orca.dev) is running, and your Jira tickets, and it can start agents that review or fix a pull
request or take a ticket all the way to a draft pull request. It reads everything through the `orca`, `gh` and
`claude` command line tools, runs on your own machine, and has no npm dependencies.

![Quarterdeck: a task workflow at the build step, pull requests waiting for review, running agents with their cost, and Jira tickets](docs/screenshots/overview.png)

<sub>All screenshots show made-up sample data.</sub>

## What you need

| Tool | Needed for | Without it |
| --- | --- | --- |
| Node 20 or newer | Everything | Use the single executable (below), which needs no Node |
| [GitHub CLI](https://cli.github.com), signed in (`gh auth login`) | The pull request panel, approving, updates | Nothing on the pull request panel loads |
| [Orca](https://orca.dev) with its `orca` command | The Agents panel and everything that starts an agent: Review, Fix, Review a pull request, New task, Start workflow | Those panels and buttons show an error; pull requests and Jira still work |
| [Claude Code](https://claude.com/claude-code) (`claude`) | The agents Orca starts for reviews, fixes and workflows | Orca can run other agents (Codex, Cursor, opencode), with fewer features (see Agent and model) |
| `JIRA_API_TOKEN` (optional) | The Jira panel | The Jira panel stays empty |
| Tailscale (optional) | Opening the dashboard on your phone | Use it on the computer only |

`quarterdeck doctor` checks all of these and says what is missing.

## If you already use Orca

1. Make sure the Orca app is running and its command line tool works: `orca status` should answer.
   If the command is not found, turn on Orca's command line tool, or point `ORCA_BIN` at it (on macOS it is inside
   the app, at `/Applications/Orca.app/Contents/Resources/bin/orca`).
2. Sign in to GitHub: `gh auth login`.
3. Install and start Quarterdeck:

   ```sh
   npm install -g github:xfab-naim/quarterdeck
   quarterdeck doctor          # checks orca, gh and claude
   quarterdeck start --open    # opens http://127.0.0.1:4517
   ```

4. Optional: `quarterdeck autostart on` keeps it running across restarts (macOS), `quarterdeck app` makes it a Mac app,
   and `quarterdeck phone` opens it on your phone.

Reviews, fixes and workflows run inside your Orca projects. The pull request buttons look for a checkout of the
pull request's repository among them, and the task workflow runs in the project you pick, so add the repositories
you work on to Orca first.

## If you do not have Orca

Quarterdeck still works as a pull request and Jira dashboard:

```sh
gh auth login
npm install -g github:xfab-naim/quarterdeck
quarterdeck start --open
```

You get the pull request tabs (what needs your review, what changed since you reviewed, your own pull requests),
**Approve**, **See changes** and **Discard**, and the Jira panel. The Agents panel says Orca is not installed, and
the buttons that start an agent (Review, Fix, Review a pull request, New task, Start workflow) answer with the same
message.

To get the rest, install Orca from [orca.dev](https://orca.dev) (desktop app for macOS, Windows and Linux), open it,
add your repositories as projects and make sure `orca status` answers in a terminal. Install
[Claude Code](https://claude.com/claude-code) for the agents. Quarterdeck picks Orca up on its next refresh; no
restart is needed.

## Jira setup

Set `JIRA_API_TOKEN` in the shell that starts the dashboard (for the Mac app and autostart, in your shell profile),
plus the site and login: either the `jira` CLI's config file, or `JIRA_SERVER` and `JIRA_LOGIN`. Details under
Jira, further down.

## From source, or as one executable

```sh
git clone https://github.com/xfab-naim/quarterdeck
cd quarterdeck
npm start              # runs in the foreground and opens the page; no npm install needed
npm link               # optional: puts the quarterdeck command on your PATH from this checkout
```

Or build one executable that needs no Node on the machine that runs it:

```sh
npm run build:binary   # writes dist/quarterdeck
```

The build needs an official Node 25.5 or newer from nodejs.org; Homebrew's Node cannot write executables.
With Homebrew's Node, point `NODE_FOR_BINARY` at the official `bin/node`.

## The quarterdeck command

| Command | What it does |
| --- | --- |
| `quarterdeck start [--port N] [--open]` | Starts the dashboard in the background |
| `quarterdeck stop`, `restart` | Stops it, or stops and starts it |
| `quarterdeck status` | Whether it runs, its address, the phone link, the agent limit and the data folder |
| `quarterdeck open` | Opens the dashboard in the browser, starting it if needed |
| `quarterdeck logs [-f]` | Prints the server log |
| `quarterdeck serve [--open]` | Runs in the foreground (Ctrl+C stops it) |
| `quarterdeck doctor` | Checks the tools it needs |
| `quarterdeck app [--no-open]` | Makes `~/Applications/Quarterdeck.app` and opens it: the dashboard in its own window with its own Dock icon, which starts the server when it is not running. Needs the Xcode Command Line Tools. `update` makes it again |
| `quarterdeck config` | Shows the settings. `quarterdeck config max-agents 6` sets how many agents may work at once, `quarterdeck config max-memory 75` the memory use above which none is started. Both take effect at once. `quarterdeck config speech off` switches [dictation](#dictation) off, `on` brings it back |
| `quarterdeck autostart on`, `off`, `status` | macOS: launchd starts the server at login and again whenever it stops. `start`, `stop`, `restart` and `update` work through launchd while it is on; `stop` lasts until the next login. launchd runs the server through the Mac app (built if missing, no window), so macOS can let it read repositories in Documents, Desktop or Downloads: allow it once when asked |
| `quarterdeck update [--force]` | Installs the latest `main` and restarts the dashboard if it runs. `--force` installs again even when already on the newest commit |
| `quarterdeck version` | Shows the installed version and the commit it was built from (also `-v`, `--version`) |
| `quarterdeck check [base]` | Run in a task's worktree: applies the delivery pipeline's rules and size limits to the branch's changes against `base` (the main branch by default) and exits 1 if the change would go back to the builder. The builder runs it before opening a pull request |
| `quarterdeck help` | Lists the commands (also `-h`, `--help`) |
| `quarterdeck phone` | Sets up private phone access through Tailscale |
| `quarterdeck phone status`, `phone off` | Shows or switches off phone access |
| `quarterdeck phone reset` | Signs out of Tailscale and starts over with a new link; for a failed sign-in or another account |
| `quarterdeck phone --auth-key KEY` | Signs in with a Tailscale auth key instead of a browser |
| `quarterdeck phone --name NAME` | Sets the computer's name in the phone link |
| `quarterdeck phone --no-wait` | Prints the sign-in link and returns, without waiting for the sign-in |

There are no version numbers: an install is a commit of `main`, and `update` moves to the newest one. An npm install
downloads it through `gh`; a checkout does `git pull --ff-only`; the single executable has to be built again.

Data is kept in `~/.quarterdeck` (a checkout that has a `.data` folder keeps using it; `QUARTERDECK_HOME` overrides both).
The Jira panel needs `JIRA_API_TOKEN` in the environment of the shell that runs `start`.

## Mac app

`quarterdeck app` builds a small native app around the dashboard (Swift and WebKit, compiled on your machine from
`app/Quarterdeck.swift`) and puts it in `~/Applications`. It opens the dashboard in its own window, starts the server
through the `quarterdeck` command when it is not running (in a login shell, so `JIRA_API_TOKEN` from your shell
profile reaches it), sends links to GitHub and Jira to your browser, and reloads by itself after a restart.
Closing the window quits the app; the server and its agents keep running. ⌘R reloads, ⇧⌘O opens the page in the
browser. To keep it in the Dock, right-click its icon, then Options, Keep in Dock. The first time you dictate
in the app, macOS asks whether Quarterdeck may use the microphone.

## Light and dark

<img src="docs/screenshots/overview-light.png" alt="The dashboard in light mode" width="720">

The page follows the system's light or dark look. The switch at the top right cycles System, Light and Dark;
the choice is kept in that browser (or in the Mac app) and survives reloads.

## Copy on select

Text selected anywhere on the page is copied to the clipboard at once, as in a terminal, and a short note says so.
Text fields are left out, so selecting words in one to retype them does not replace what is on the clipboard.

## Dictation

Five text boxes have a microphone button: the new task, the assistant bar, "What to change in the plan" and "What went wrong, or your question" on a run, and the answers in the questions dialog. Press it and speak; press it again, or Escape, to stop. Each finished phrase is put in at the cursor, with capitals and punctuation, for you to edit. Dictation never sends anything by itself.

**Control+M** does the same from the keyboard, in the browser and in the Mac app while Quarterdeck is the front window: it starts and stops dictation in the box you are typing in, or in the assistant bar when you are not in one.

In the [Mac app](#mac-app), macOS asks for the microphone the first time you dictate.

Recognition runs on the Mac that runs Quarterdeck, with [TinyASR](https://huggingface.co/TelegramMessenger/TinyASR) (TelegramMessenger/TinyASR, Apache-2.0). The first press downloads the runtime and the model once, about 36 MB, into `<data folder>/speech`, from pinned versions checked by SHA-256. From the phone the sound goes to your own Mac over Tailscale and nowhere else. English only for now.

`quarterdeck config speech off` removes the buttons (`on` brings them back). Deleting the `speech` folder removes the model; the next press downloads it again.

## From your phone

<img src="docs/screenshots/phone.png" alt="The dashboard on a phone" width="260">

`quarterdeck phone` gives the dashboard a private address that only your own devices can open:

1. It installs Tailscale with Homebrew if it is missing. A machine that already runs Tailscale is used as it is;
   otherwise a private copy runs without admin rights.
2. It prints a sign-in link. Open it on any device and sign in.
3. Install the Tailscale app on the phone, sign in with the same account and switch it on.
4. It prints the phone link, such as `https://quarterdeck.<your-network>.ts.net`, and `quarterdeck status` shows it again.

"Authorization failed ... logged into another tailnet" on the sign-in page means that browser is already signed in to a
different Tailscale account. Sign in with that account, or sign out at https://login.tailscale.com/logout and open the
link again; `quarterdeck phone reset` gives a new link.

The dashboard still listens on 127.0.0.1 only; Tailscale forwards to it. The link works only on devices signed in
to your Tailscale account. The private copy of Tailscale stops when the computer restarts; run `quarterdeck phone` again.

## Working on it

```sh
npm start          # runs in the foreground and opens the page
npm run dev        # restarts when server files change
npm test
```

The tests also run on GitHub for every pull request, on Node 20 and the current LTS.

## Versions and releases

Releases are numbered `major.minor.patch` and listed on the [releases page](https://github.com/xfab-naim/quarterdeck/releases); [CHANGELOG.md](CHANGELOG.md) says what changed in each. The dashboard shows its version next to its name, and `quarterdeck version` shows it with the commit.

`quarterdeck update` installs the newest commit of `main`, so between releases you can be ahead of the last version number. Changes that are on `main` but not released yet are listed under **Unreleased** in the changelog.

To make a release, add what changed under **Unreleased**, then from a clean, pushed `main`:

```sh
npm run release -- patch    # fixes only: 0.1.0 -> 0.1.1
npm run release -- minor    # new features: 0.1.0 -> 0.2.0
npm run release -- major    # changes that need something done when updating: 0.1.0 -> 1.0.0
```

It runs the tests, raises the version in `package.json`, moves the notes under the new version, commits, tags `vX.Y.Z`, pushes, and makes the GitHub release with those notes.

## Pull requests

![The pull request panel: two new review requests, one with a review agent at work, and one re-review](docs/screenshots/pull-requests.png)

**Your reviews** at the top counts the pull requests you reviewed today (against your average), this week (from Monday) and this month (each with its rate a day), and how many a day on average over the last 30 days, with a bar a day for the last 14 days. It is read from GitHub every ten minutes, so reviews you post anywhere count, not only the ones started here. A pull request reviewed more than once in a period counts once in it; your own pull requests are not counted.

**Review a pull request** (top of the panel) reviews any open pull request, also one you were not asked to
review: pick the Orca project, type the number, and the dialog shows its title and author before you start. It runs
the same `/review-pr` agent as the Review button, and closes its session once GitHub shows your review.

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

Each tab shows how many pull requests are in it and, while a review, fix or explain started from Quarterdeck is running on any of them, how many: `Waiting on others 4 · 1 running`.

Click a row to see your comments and the new commits.

**Running now**, above the tabs, lists every review, fix and explain in progress with its elapsed time, whichever tab is selected. **Show** opens the pull request's tab and scrolls to its row; one that is in no tab gets an **Open on GitHub** link instead.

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

### Review loop

A queue and a pool of agents, off by default. It reviews the pull requests waiting on you, and fixes your own pull requests (conflicts, failing CI, unresolved comments).
The bar above the pull request tabs switches it on: **Set up** (or **Settings**) opens its settings.

<img src="docs/screenshots/review-loop.png" alt="The review loop bar: four pool slots busy, three jobs queued in order, one waiting because a session is active in its worktree" width="640">

- **Pass:** every **Minutes between passes** (5 to 1440), the loop reads GitHub and Orca and adds a job to the back of the queue for each pull request that qualifies, the one waiting longest first. Jobs already queued keep their place; jobs that no longer apply leave the queue. Switching the loop on, changing the interval, or **Run pass now** runs a pass right away, and a pass also runs a minute after Quarterdeck starts.
- **Pool:** **Sessions at once** (1 to 10) is the pool size. The pool runs at most that many of its agents and, every few seconds, starts the next queued job as soon as one of them is done, without waiting for the next pass. With 4, four jobs run and the rest wait their turn. The deck-wide agent limit and the memory guard still apply; a job they hold back keeps its place.
- **Active sessions:** a job waits in the queue while a session is active in its pull request's worktree (a worktree linked to it or on its branch): an agent there that is working, waiting or blocked. An agent that finished and was left open does not count. Jobs behind it are not held up.
- **Agent** and **Models**: tick any number of models and the pool takes them in turn, one per session. None ticked means the agent's own default. Model ids that are not listed can be typed in.
- **Pull requests to review**: new ones not reviewed by you, ones changed since your review, or both; drafts only when ticked; optionally only some repositories (`owner/repo`). Each job starts the same `/review-pr` agent as the Review button.
- **Your pull requests**: **Fix them**, and which problems: resolve conflicts, make CI green, address comments. Each job starts the same `/fix-pr` agent as the fix button, on the pull request's own branch.
- **Auto-approve**: a switch with its own rules. When a review from here finds nothing, the pull request is approved as you as soon as all is well, with a line saying the review loop gave the approval. It works only while the loop is on, and never on a dry run.
  - **Always:** the review covers the latest commit, CI is not failing or running, there are no conflicts, it is not a draft and your own comments are resolved.
  - **Rules you can add**, each of which only makes it stricter: CI checks must exist; nobody else requested changes (on from the start); everyone's threads resolved; leave sensitive files to me (CI workflows, sign-in, permissions, billing, secrets, migrations, Docker and `.env` files); most changed lines and files; only these authors or never these; only into these branches (`release/*` works); paths left to you, one per line (`infra/`, `**/*.sql`).
  - The dialog lists in words when a pull request is approved. The activity log names the rule that holds one back; if the changed files cannot be read, it is not approved. **Stop all merging** on the [Pipeline](docs/delivery-pipeline.md) page stops these approvals too.
- **Dry run**: the review agents show their findings in their sessions and post nothing; fixes are skipped, since a fix pushes code.

- **By hand:** while the loop is on, **Review**, **Re-review**, **Review a pull request** and the fix button do not start an agent at once: the job joins the queue ahead of the loop's own jobs (behind others you asked for), keeps the agent, model and dry run you chose, and the button shows `Queued #n`. It replaces the loop's job for the same pull request, and a pass never moves it. With the loop off they start at once, as before.
- **Pool size counts everything:** every review and fix agent started from here is in the pool, the loop's and the ones you asked for.

Before a job starts it is checked again against the pull request as last read, and dropped if it no longer applies.
A commit the loop has reviewed is not reviewed again until new commits are pushed. A fix is not started again for the same commit, problems and comment count, and the loop fixes one pull request at most 3 times until nothing is left to fix; after that it is left to you.
The bar shows the pool's slots, the queue in order with why each job waits, and an activity log (passes, starts, drops, errors). **✕** takes a job out of the queue; it comes back only when its pull request changes.
The loop's sessions show on their rows marked `loop` with the model, and close themselves when done (a review once posted, a fix once nothing is left), like any other.
A review the loop started that stops without posting (an error, the Mac going to sleep mid-answer) has its session closed and is queued again at the next pass, at most twice for the same commit; the activity log keeps the agent's last message. A review asked for by hand that stops this way stays open for a look.
A review that is on GitHub while its agent still shows as working (a background command that hangs) is closed ten minutes after it was posted.
The settings, the queue and the log are kept in `review-loop.json` in the data folder.

## Fixing your own pull requests

On **My pull requests**, a button appears when something stands between a pull request and a merge. Its label says what: **Resolve conflicts**, **Make CI green**, **Address comments**, or any of them joined (for example "Resolve conflicts + make CI green").

It starts an agent running the `/fix-pr` skill in the Orca workspace on the pull request's branch; a workspace is created when there is none. The agent pushes to the pull request. It does not merge it or mark it ready. Progress shows on the row.
When the agent stops and nothing it was asked to fix is left, its session is closed. Otherwise the session stays open so you can read its report.

The skill lives in `skills/fix-pr/SKILL.md`. The server copies it to `~/.claude/skills/fix-pr/` when the button is used, so it loads in every checkout; edit the copy in this project.

## Explain a pull request

**Explain** on a pull request row (or in **Review a pull request**, for one that is not on the lists) starts one agent in the pull request's worktree, created when there is none. It goes through the same pool, limits, queue and agent/model picker as Review; while the review loop is on, it joins the queue at the front. The loop never starts an explain by itself.

The agent reads the change and writes one short Markdown file, `<QUARTERDECK_HOME>/explainers/<owner>-<repo>-<number>.md` (by default under `~/.quarterdeck`), with five sections: In one paragraph, Reading order, Diagrams, The tricky parts and How to try it. It changes no code and posts nothing. When the file is written, the session closes itself.

The row then shows an **Explained** tag; click it to read the explainer. Its first line records the head commit it was written for, so after a new commit the row shows **out of date** and a **Re-explain** button.

**Post to PR** in the explainer asks first, then posts the explainer as one new comment on the pull request. Each confirm posts one comment; old ones are never edited.

Diagrams are drawn with [Mermaid](https://mermaid.js.org), which the page loads from a CDN (jsDelivr) only when an explainer has a diagram. Without a connection, a diagram shows as its source text.

## Task workflow

![A workflow run drawn as a pipeline: understand and set up done, the builder at work, the bug-hunt loop still to come](docs/screenshots/workflow.png)

**New task** runs one task through eight fixed steps in the Orca project you pick. Each step is a Claude Code session in Orca; the dashboard starts them, reads their results and passes work between them.

1. **Understand.** An agent reads the code and asks questions. They pop up on this page; answer and it asks again or writes a spec, with a plan: the files that change, the order of work, the risks and how the work will be proven. With "Show me the plan before anything is built" on, the run waits for **Approve plan and build**, or **Ask for changes** in plain words.
2. **Set up.** A new Orca worktree and branch from the latest `origin/main`, and a new Claude session in it.
3. **Build.** That session implements the spec, following the plan. For a bug it first commits a test that fails; the dashboard compares later commits with that one and sends the work back if the test's lines were edited or removed instead of the code being fixed.
4. **Self-test.** It runs the app (beta build, dev profile) and tests end to end through the UI, as a user would: it starts from the app's first screen and navigates through menus and buttons to the feature, in a new Brave window started in debug mode if it needs a browser, and takes a screenshot of each screen the change touches.
5. **Manual test.** You get a list of tests, written to be followed without guessing. Each test has **Steps to reproduce**, which bring you from nothing to the situation being tested, and **Steps to test**, which do the check; a test missing either goes back to the builder once to be written out. Steps are numbered, with the exact commands to paste (to make files, repositories or data) shown as blocks with a **Copy** button, buttons and menus in **bold** as they read on screen, what to type in `code`, then **Expected:** and, when useful, what it looks like when broken, and when a test can be skipped. Tick a test when it passes; it folds away. **It failed: tell the builder** opens the problem form with the test named. Tick every test to go on, or send a problem or a question back to the builder. **Skip manual testing** opens the pull request without the ticks; to skip it for a whole run, tick "Skip manual testing" when you start it, and the pull request opens right after the agent's own test.

   <img src="docs/screenshots/manual-tests.png" alt="Manual tests: each with Steps to reproduce and Steps to test, commands to paste in a block, buttons in bold, and Expected as the last step" width="720">

   The builder decides what it needs: an answer alone changes no code and is not tested again, and your ticks stay; a change to how the app behaves is tested again and comes with a new checklist.
6. **Draft pull request.** With a description, screenshots, **Testing** (the real results of the agent's own test), **Risk**, **How to revert** and what a reviewer should verify. Each run gets a risk tier from its diff: high when it touches a sensitive path (CI workflows, authentication, billing, migrations, and the project's own list) or is very large, medium when it is large, low otherwise. The tier shows on the run and on the board; high risk should get two approvals. With "Ask me before the pull request is created" on (the default) it waits for your button.
7. **Bug hunt.** A second agent reviews and tests the pull request, following the repository's `REVIEW.md` when it has one (see [docs/REVIEW.sample.md](docs/REVIEW.sample.md)). It runs two independent hunts as subagents and a third subagent that tries to prove each finding wrong, and tags what is left **important**, **nit** or **pre-existing**. Important findings and at most 5 nits go privately to a fixer, who fixes them and gets CI green, then the hunter looks again, from round 2 only at what changed since its last pass and without raising anything twice. Only nits left: the finisher fixes the small ones. Pre-existing bugs are listed in the pull request and not fixed there. After 3 rounds that still found important bugs, the run stops with **Reconsider the approach**: review once more, or finish as it is.
8. **Ready.** A last agent marks the pull request ready for review.

After "Ready for review" the run waits for the merge (see Review & merge in the graph). When an agent pushes to the pull request after it was approved, the run says it **needs approval again**; nothing merges by itself.

Each run is drawn like a CI pipeline: a node per step with its state and time, and the bug-hunt loop boxed with its round count. A run with the delivery pipeline on has a bar of its own, with the pipeline's ten steps from Intake to Watch ([what each one shows](docs/delivery-pipeline.md#the-whole-pipeline-stage-by-stage)). Under it, the step running now: the agent's session title, its workspace and branch, what it is doing, when it last did something, and what it has used.

Every agent the workflow starts gets the same working rules ahead of its own instructions (`WORK_RULES` in `lib/workflow.mjs`): the coding guidelines in `skills/karpathy-guidelines/SKILL.md` of this repository, pasted into the prompt word for word (so they reach every agent program and need no skill, plugin or network), run only the tests that cover the change and leave the full suite to CI, one test run at a time, no rerunning a flaky test in loops, no command that waits for input or sits silent for 5 minutes, and a time budget per step (understand 15 min, build 30, self-test 30, pull request 10, bug hunt 30, fix 30, ready 10). The `/fix-pr` skill carries the same rules.

A step past its budget is marked on its block. A working agent with no activity for 10 minutes gets a warning with a button that tells it to stop what hangs and report.

Agents report by ending their turn with a json block; the server reads it from Claude Code's own session file under `~/.claude/projects` (Orca shortens long messages).
If an agent stops without one, the run shows **Ask it again**. Runs are kept in `.data/workflows.json`. **Cancel** stops the run and closes its agent sessions; the worktree is left as it is.

### The orchestrator

Each workflow has one orchestrator: an agent that knows the whole workflow and that you talk to on the run's card. A split task has one for all its pieces. Ask it how things are going, or say which agent should do what. It builds nothing itself; it messages the agents of the steps, gives them more time, and restarts, pauses or resumes them.

- **When it runs.** It starts when the task gets its worktree, and at any other time when you write to it (so also for workflows that were running before this existed). It ends with the workflow. It is an ordinary session in Orca, on the run's agent and model; while nobody writes to it, it uses no tokens, only memory. It starts only when the memory and agent limits leave room.
- **Trouble.** When a step is blocked, stops without a result or fails, a running orchestrator is told and tries to get it going, three times per step at most.
- **The other agents.** Every agent of a step is told the orchestrator exists and how to write to it.
- **Your decisions.** Answering questions, approving a plan or a split, opening the pull request, skipping manual testing and the like happen only while it acts on a message from you in the chat. Otherwise they show on the card as a request to **Accept** or **Dismiss**. Cancelling always waits for your click. A message typed into its terminal in Orca does not count as one from the chat.

Agents use the command `~/.quarterdeck/bin/orchestrate` for this, which the dashboard writes at every start.

### The Worktrees view

**Worktrees**, next to List and Board, shows every project's worktrees as a tree, with the worktrees made from another one under it. Each worktree is one row with the same columns: its status (the workflow step and how long it has been there), its session, and its pull request with the checks. With several sessions, the one that needs you or is working is shown, and **+2** shows the rest. The branch and the path are in the name's tooltip. Pieces that have no worktree yet are listed too. **Active** leaves out families of worktrees where nothing is going on; **All** shows everything. Click a worktree or an agent to open it in Orca; **Show run** goes to its workflow. While the view is open, it is read every 10 seconds (unless auto refresh of the Agents list is off).

### Splitting a task

Some tasks are really several changes. When the first agent finds that a task is better as several pull requests, it proposes a split instead of a spec: a list of pieces in build order, each with a title, what it delivers, the files it will mostly touch, its own spec, and the earlier pieces it needs merged first. Nothing is built until you decide.

<img src="docs/screenshots/split-dialog.png" alt="The split pop-up: four pieces, two free to start and two waiting for piece 1, with Edit, join and drop on each, a Jira sub-task checkbox, and the Keep as one task and Split into 4 runs buttons" width="720">

The split opens in a pop-up. There you can edit a piece (title, scope, spec, what it waits for), join it into the piece above, or drop it. Then choose:

- **Split into N runs**: the run becomes a parent that builds nothing and lists its pieces. The whole task gets a worktree of its own on the latest default branch, and each piece is a run of its own with its own worktree, branch and pull request, made under the task's worktree in Orca. So in Orca the pieces sit together under the task, and you can open a terminal or an agent in the task's worktree to give instructions about the whole thing. On the dashboard each piece's card sits indented under the task's card. A piece skips the questions, since they were answered for the whole task, and its builder gets the piece's spec and the overall plan.
- **Keep as one task**: the first agent writes one spec for the whole task and the run goes on as usual.

A piece marked `free` starts from main as soon as the limits on agents and memory leave room. A piece marked `after 1` is **stacked**: it waits until piece 1 is ready for review, then its branch is cut from piece 1's branch and its pull request's base is that branch, so it shows only its own changes. A piece that needs several earlier pieces is stacked on the last of them, and the others' branches are merged into it (the builder resolves any conflict). An earlier piece already merged is in main, so nothing is stacked on it. The waiting piece's card has **Start now anyway**, which stacks it on the earlier branch as it is now. A piece whose earlier piece was cancelled or failed stays waiting until you start it or cancel it.

**Merge order.** The parent's card lists the pull requests in the order to merge them, each after the ones it needs, with its base branch and whether it is merged, ready, or the one to merge next. When every piece is ready for review it says so, and the history records the order. Merge each only after the one above it: when a pull request is merged and its branch deleted, GitHub moves the next one's base to main by itself. With squash merges, rebase the next branch onto main first so it does not show the earlier commits again.

![A split task's card: three stacked pieces ready for review, and the merge order with the first merged and the second to merge next](docs/screenshots/split-parent.png)

![A piece waiting for the piece it builds on to be ready for review, with Start now anyway](docs/screenshots/split-waiting.png)

The parent's card shows how many pieces are merged and one row a piece with its step and state; **Show run** jumps to the piece. **Cancel all** cancels every piece that is not finished. When the task came from a Jira ticket, the pop-up offers to create a sub-task under it for each piece; the piece then uses its sub-task's key in the pull request title.

### Run records

Every run keeps a record in the data folder, under `runs/<run id>/`: a Markdown file per step, a folder per bug-hunt round, and a copy of each agent's Claude Code session. The dashboard writes it as the run goes, from what it already knows, so the agents spend no extra tokens on it. Each file starts with a status line (`STATUS:`, `VERDICT:` or `RESULT:`), so a script or another agent can read the outcome without parsing the rest.

```
runs/wf-1a2b3c/
  README.md            RESULT, links, time per step, agents and tokens, the task
  01-understand.md     the task as given, questions and answers, the spec
  02-plan.md           the plan and its approval (only when the plan was shown to you)
  03-build.md          what was built, the failing test for a bug
  04-selftest.md       the agent's own end-to-end test
  05-manual.md         the manual tests and what went back and forth
  06-pr.md             the pull request and its risk tier
  round-1/review.md    VERDICT, findings by severity, the commit reviewed
  round-1/fix.md       what the fixer did
  07-finish.md         nits fixed at the end, bugs found but not fixed here
  08-merge.md          review and merge checks, fixes after approval
  09-pipeline.md       LANE, the delivery pipeline's checks, merge, release and decisions
  history.md           every event of the run
  sessions/            one file per agent: title, workspace, model, tokens, last report,
                       and its transcript (builder.jsonl) when it ran in Claude Code
  run.json             the run as the dashboard keeps it
```

**Record** on a run opens it on the page: the files on the left with their status, the file on the right, transcripts shown as what the agent was told, what it said and the tools it used. **Records** next to Projects lists every record, newest first. Removing a run from the list keeps its record.

<img src="docs/screenshots/records/summary.png" alt="A run's record: the files on the left with their status, the summary on the right with the pull request, risk, time and tokens" width="720">

<img src="docs/screenshots/records/review.png" alt="Bug hunt round 1 in a run's record: the important finding, a nit and a pre-existing bug" width="720">

<img src="docs/screenshots/records/transcript.png" alt="The builder's transcript in a run's record: what it was told, what it said and the tools it ran" width="720">

### Delivery pipeline

Pull requests that merge without a person when evidence says they are safe. How it works, stage by stage, is in [docs/delivery-pipeline.md](docs/delivery-pipeline.md). Every project gets the classifier in **report only** mode: nothing merges by itself, people still merge. The rest is turned on per project (below), and nothing outward-facing happens until it is.

When a run's pull request is ready for review, a classifier runs its own checks on the pull request's exact commit (not on what the builder reported) and picks the lane it would take:

- **Would merge by itself**: an ordinary change that can be reversed, and every check passed.
- **Would merge with proof**: a sensitive change (CI, dependencies, migrations, deployment, infrastructure, contracts, agent instructions) whose proof passed.
- **Needs a person**: the settings ask for one, or something could not be checked. A check that cannot run always picks the stricter lane.
- **Back to the builder**: failing checks, an open important finding, unresolved review threads, or more than 800 changed lines (tests, docs and generated files not counted).

The checks: the exact commit, build and tests, edited tests, tests changed with the code, size, and the review. Each result is shown on the run with its reasons, the rule that decided it, the rules version and how to undo it, and kept in the run's record as `09-pipeline.md`. A new commit gets a new result.

<img src="docs/screenshots/pipeline/lane-person.png" alt="A run's pipeline result: needs a person, because it is new behaviour and its database change has no proof; every check listed with a tick" width="640">

**Autonomy level and rules**, per project in Projects: a level from 1 (nothing merges without a person) to 5 (everything, with proof), 4 recommended; a lane per type of change; and rules, one per line: `lane person: src/payments/**`, `limit 300: src/legacy/`, `judgement: …` for the bug hunter, `guidance: …` for the builder, `report` in front to try a rule first, and `# owner=…, reason=…, review=<date>`. The repository's `.quarterdeck/rules` is read from the main branch too, so a pull request cannot loosen its own rules, and a change to `.quarterdeck/` always goes to a person. The builder and the bug hunter get the same rules version the classifier judges by. **Show the effect on past changes** recounts the lanes of the project's past pull requests with the settings in the form, before you save them.

<img src="docs/screenshots/pipeline/settings.png" alt="The pipeline part of a project's settings: autonomy level, a lane per type of change, rules, and the effect on past changes" width="560">

**Pipeline**, next to Records, shows the measures together (the share that would have merged without a person never without the escapes per 100), progress toward the 300 changes rated safe that phase 3 needs, spot checks waiting, escapes, and the stop switch. **Stop all merging** halts the review loop's automatic approvals at once and rates every change as needing a person. On a merged run, **Mark as escape** records a bad change that got through; two escapes in the last 100 automatic merges of one type of change make that type one step stricter for the project, and only you move it back. One in twenty changes rated safe asks for a spot check.

<img src="docs/screenshots/pipeline/pipeline.png" alt="The Pipeline page: the stop switch, the measures, a spot check waiting and an escape" width="640">

**The whole pipeline**, per project under "The whole pipeline" in Projects (off by default):

- **Intake and plan.** The first agent writes acceptance criteria; specs for new behaviour wait for your approval, and that approval counts: the pull request isn't sent to you again for being new behaviour. With the pipeline on, the run's tag shows its lane instead of the older risk tier. The New task form has a priority and an autonomy level for the run. Domains (`checkout: src/checkout/** # owner=alice, backup=bob`) say who owns what.
- **Hidden acceptance tests.** With a test command, a separate agent writes tests from the spec into the data folder, where the builder can't see them. They must fail on the old code and pass on the new. A coverage command (80% of changed lines) and a mutation command can be added too.
- **Scheduling.** A task claims its planned files on the work board; another task that needs them is queued until they are free. Limits per project and per domain, incidents first, and the longer a task waits the higher it goes.
- **Cost limits.** Over the limit per task, it stops and waits for **Resume** with more budget; over the monthly limit, no new builds start.
- **Merge by itself** (needs a second admin, and the phase gate: 300 changes rated safe with no miss): a change rated safe, at the commit that was classified, with green checks, goes to `gh pr merge --auto --match-head-commit`. A change that needs a person goes to its owner with a one-page summary and a review request, and to the backup after 4 working hours.
- **Release and watch.** With a release command, the change goes to a small group first; the watch command is read every hour, and after 3 healthy days the promote command releases it to everyone. A regression reverts it (and what depends on it) with a revert pull request.
- **Work board.** Short notes (claims, contract changes, findings, blocked, hand-offs) shown to the other tasks as information only. On the Pipeline page you confirm or close them.

Settings loosened anywhere, at the organisation, project or run level, wait for a second admin on the Pipeline page.

<img src="docs/screenshots/pipeline/queued.png" alt="A task queued because another task claimed the same files" width="560">

<img src="docs/screenshots/pipeline/release.png" alt="A merged change on a small group, healthy so far, waiting to be released to everyone" width="560">

## Projects

A workflow runs in one Orca project, chosen in the **Project** list of the New task form and of a Jira ticket's
"Start workflow" pop-up. The list has every Orca project that is a git repository with a GitHub remote and a main
checkout; the last choice is remembered, and a run's header shows its project. The new worktree is created from that
repository's default branch. When runs span more than one project, the task list gets a row of project buttons to
show one project's workflows or all of them.

A remote that uses an SSH host alias from `~/.ssh/config` (`git@github-work:acme/shop.git`, common with a second
GitHub account) is matched through the alias's real host, which `ssh -G` reads from `~/.ssh/config`. **Git hosts**,
at the bottom of Projects, lists the aliases in use and lets you pick the host each one stands for instead.

**Projects** next to New task lists those projects. **Set up** (or **Edit**) holds what the agents should know about
one project. Every field is optional; one left empty means the agents work it out from the repository:

| Setting | What the agents do with it |
|---|---|
| Default project | Offered first in the Project list |
| About the project | Read by every agent at every step, next to AGENTS.md / CLAUDE.md |
| How to start the app for testing | The self-test and the bug hunter start the app this way (the command, the profile or data folder) |
| Tests | How to run the tests for a change and what never to run locally |
| How agents check their work | Through the UI like a user, in the terminal, or by calling the API |
| Pictures in the pull request | Screenshots, screenshots in light and dark, or none |
| Browser | Which browser the agents may drive and how |
| Skills and tools | Skills, scripts or tools to use in this project |
| What the bug hunter looks at | Extra things every review of this project checks |
| Branch prefix | Put in front of every branch a run makes, like `dana/`. It takes the place of a kind prefix such as `feat/` or `fix/`: `fix/login` becomes `dana/login` |
| Jira project keys | A ticket whose key starts with one of these starts in this project |
| Sensitive paths | A change that touches one of these is high risk. One per line: `src/auth/` for a folder, `**/*.sql` for a pattern |
| Ask before the pull request, skip manual testing, show me the plan | Ticked or not in the New task form when this project is chosen |

The settings are read at every step, so a change applies to running workflows from their next step. They are kept in
`projects.json` in the data folder. A project with no settings gets general rules: start the app with a development
profile, run only the tests for the change, open a new browser window with its own temporary profile.

## Agent and model

Every form that starts work (new task, a Jira ticket's workflow, fix a pull request, review a pull request) has an
**Agent** list and a **Model** field. The agents are the ones Orca has installed (Claude, Codex, Cursor and so on);
the model is any id that agent accepts, and empty means the agent's own default. For Claude the names are the ones its own
`/model` picker has, in its order: Default (leave the field empty), `opus`, `fable`, `sonnet`, `haiku`. Each name always
means the newest model of that family; the version shown beside it ("Opus 5.5") is read from the catalogue.
For the others, names are suggested from what the agent's own CLI lists (`opencode models`, `cursor-agent models`), or else from the public catalogue at
models.dev, refreshed twice a day and kept in `models.json` in the data folder (`MODELS_URL` changes the source).
The last choice is remembered. All steps of one workflow run use the same agent and model, shown in the run's header.

With Claude, the model **Auto** gives each step its own model: Opus to understand the task, build, hunt bugs and
fix them (where a mistake is expensive), Sonnet for the self-test subagent and for making the pull request ready.
Any other choice is used for every step.

Claude is the fully supported agent. opencode works too: its results are read from its own session record
(`opencode session export`). With any other agent the workflow reads results through Orca, skills are handed over as "read this file and follow it", token counts are not shown, and
"run tools without asking" has no effect.

### Keeping token use down

- The builder does not test in its own session. It hands the end-to-end test to a subagent with a short brief
  (what changed, how to start the app, what to check, what to send back), so test output never fills the session
  that holds the build.
- Each round of bug fixes runs in a new session that starts from the spec, the diff and the bugs. The builder's
  session, long by then, is closed.
- A run's total time leaves out the time it waited in manual testing, which is shown beside it.
- A run's progress line shows the tokens its agents and their subagents have used so far (input, cache writes and
  output; Claude only).

## Jira

Tickets assigned to you, newest change first. The selector switches between **Updated in the last 7 days** (the default, done tickets included) and **All open**. Click a row for the description.

**Start workflow** on a ticket starts a task workflow run of its own for it: the ticket's title and description are the task, the run carries the ticket key, and the agent is told to put the key in the pull request title. A ticket with a run in progress cannot start a second one.

Jira is read through its REST API. The site and login come from the `jira` CLI's config (`~/.config/.jira/.config.yml`, or `JIRA_SERVER` and `JIRA_LOGIN`), the token from `JIRA_API_TOKEN`. Nothing is written to Jira.

## Agents

![The Agents panel: totals, the price of AI use per day, and one line per agent](docs/screenshots/agents.png)

Totals first: how many agents are working and how many need you, the tokens they have used, and their memory and CPU.
Then one line per working agent with its own tokens, memory and CPU; idle agents are folded away underneath. Click a name to open that agent in Orca.

- **Tokens** are what the agent sent and wrote since its session began, read from Claude Code's session files in `~/.claude/projects`. Hover for what it wrote, what was re-read from the cache, and its context size now. A dash means the session file was not found (some resumed sessions).
- **Memory and CPU** come from `orca diagnostics memory`: the agent's terminal and everything it started. 100% CPU is one core. Chat agents have no terminal, so no figures.

The server still records each agent's state changes into `.data/lifecycle.jsonl` (kept 7 days).

Below the tiles: the price and tokens for **today**, the **last 7 days**, **a day, on average** and **this month**
(with its own daily average), and one bar per day. These count every Claude Code session on this machine, in every
project, by the day of each reply (tokens are input, cache writes and output; cache reads apart, in the bar's
tooltip). The average is over the days since the first use in the week.

The price is what the same use would cost at Anthropic's Claude API list prices, per model (`lib/prices.mjs`):
input, output, 5-minute and 1-hour cache writes and cache reads, twice the price in fast mode. A Claude
subscription is not billed per token, so take it as the value of the use, not the bill. Replies from a model with no
known price count in the tokens but not in the price.

Session files are read once and then only where they grew; the per-day totals are kept in `usage.json`.

## Refreshing

Each list has its own **Refresh** button and **Auto refresh** interval, remembered in the browser. The default is 1 minute.

| List | Intervals |
| --- | --- |
| Pull requests | 30 sec, 1 min, 2 min, 5 min, 15 min, off |
| Agents | 5 sec, 15 sec, 30 sec, 1 min, 5 min, off |
| Jira | 1 min, 5 min (default), 15 min, off |

Pull requests start at 30 seconds because one GitHub read takes about ten.

The browser tab's title counts what needs you, for example "(2) Quarterdeck": task runs that wait for you (questions, a plan or a split to approve, a manual test, reconsidering the approach, a cost limit, or a pull request that still needs fixing after 5 rounds) plus the pull requests in Review and Re-review.

While the browser tab is hidden, the title stays current: pull requests keep refreshing at the interval you chose (off stays off), and task runs are read about every 30 seconds. Browsers slow hidden tabs, so either can come up to about a minute late. Agents and Jira do not refresh then; they catch up when you return.

## Files

```
bin/quarterdeck.mjs   The quarterdeck command: start, stop, status, doctor, phone
scripts/            Builds the single executable
lib/home.mjs        Where data lives, and how shipped files are read
server.mjs          HTTP server and the three actions: approve, review with /review-pr, open in Orca
lib/orca.mjs        `orca ... --json` wrapper and the agent snapshot
lib/github.mjs      Pull request query and the status rules (classify)
lib/lifecycle.mjs   Records agent state changes
lib/stats.mjs       Tokens, memory and CPU per agent
lib/jira.mjs        Jira tickets assigned to you
lib/models.mjs      Model names to suggest for each agent
lib/workflow.mjs    The task workflow: steps, agent prompts, hand-offs
lib/orchestrator.mjs  The agent per workflow you talk to: its prompt, its chat, the `orchestrate` command
lib/record.mjs      Run records: a Markdown file per step and the agents' transcripts
lib/delivery.mjs    The delivery pipeline's rules: types of change, levels, settings, the classifier, measures
lib/pipeline.mjs    The delivery pipeline's engine: scheduling, limits, hidden acceptance tests, merge queue, hand-off, release, watch, revert
lib/board.mjs       The work board: claims, contract changes, findings, blocked and hand-off notes
lib/projects.mjs    Project settings, and what the agents are told about a project
lib/review-loop.mjs The review loop: the queue, the agent pool and the pass timer
lib/explain.mjs     The PR explainer: the agent's prompt, the file, posting it
lib/exec.mjs        Runs a command without a shell
lib/speech.mjs      Dictation: the pinned TinyASR files, their download, the streams and the worker's life
lib/speech-worker.mjs  Dictation: the worker thread that runs TinyASR's WebAssembly build
skills/             Skills the agents use, copied to ~/.claude/skills at start:
  fix-pr/             /fix-pr: conflicts, CI, review comments (kept up to date)
  review-pr/          /review-pr: review a pull request and post comments (added only if missing)
  karpathy-guidelines/  Coding guidelines: pasted into every workflow agent's prompt, and installed for /fix-pr
public/             The page: index.html, app.js, styles.css
public/speech.js    Dictation in the page: the microphone button, recording, resampling, inserting at the cursor
```

Environment variables: `PORT` (4517), `PR_MAX_AGE_DAYS` (7), `ORCA_POLL_MS` (3000), `WORKFLOW_REPO` (the project offered first when no project is marked as the default, as `github.com/owner/name`), `MAX_AGENTS` (6) and `MAX_MEMORY_PERCENT` (75) when `quarterdeck config` has not set them, `ORCA_BIN`, `GH_BIN`, `QUARTERDECK_HOME`, `DECK_HOSTS` (extra hostnames the page may be reached under).

## Security

The server listens on 127.0.0.1 only. Every API call needs a token generated at start and embedded in the page,
and requests under any other hostname are refused, so another website cannot drive your CLIs through it.
The only other accepted hostname is the Tailscale one that `quarterdeck phone` sets up; anyone on your Tailscale account
can then use the dashboard, including starting agents, so keep that account to your own devices.
