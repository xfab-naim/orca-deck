# Changelog

What changed in each release of Quarterdeck. Versions follow [semantic versioning](https://semver.org):
the last number goes up for fixes, the middle one for new features, the first one for changes that need
you to do something when you update.

Between releases, `quarterdeck update` installs the newest commit of `main`; `quarterdeck version` shows the
version and the commit you have. Changes on `main` that are not released yet are listed under
**Unreleased** below.

## Unreleased

### Renamed
- **Orca Deck is now Quarterdeck.** The command is `quarterdeck`, the data is in `~/.quarterdeck`, the Mac app is Quarterdeck and the repository is `xfab-naim/quarterdeck`. `orca-deck update` cannot make this step, so do it once by hand: `npm uninstall -g orca-deck`, `npm install -g github:xfab-naim/quarterdeck`, then `quarterdeck start`. Your runs, settings and autostart come along, and the old app is replaced. macOS asks again for the permissions the old app had. A repository's `.orca-deck/rules` and the `ORCA_DECK_HOME` variable still work.
- A repository renamed on GitHub is shown under its new address: the dashboard now reads it from the checkout, not from what Orca saw when the project was added.

### Added
- **Auto-approve has its own switch and rules** in the Review loop's settings. Besides what always holds (a clean review of the latest commit, CI not failing, no conflicts, your comments resolved), you can limit it by size, author, target branch and paths, leave sensitive files to yourself, and ask for CI checks or for everyone's threads to be resolved. The dialog says in words when a pull request is approved, and the activity log names the rule that holds one back. One rule is on from the start and is new: a pull request on which someone else requested changes is no longer approved.
- **Control+M starts and stops dictation** in the box you are typing in, or in the assistant bar when you are not in one.
- **An orchestrator for every workflow.** One agent that knows the whole workflow, with a chat on the run's card (one for all pieces of a split task). Ask it how things are going or tell it which agent should do what: it messages the agents of the steps, gives them more time, restarts, pauses or resumes them. It is told when a step is blocked or fails and tries to get it going again. Every agent of a step knows it exists and can write to it. Your decisions stay yours: approving a plan, opening the pull request and the like happen only when you asked for them in the chat, otherwise they appear as a request to accept or dismiss, and cancelling always waits for your click. It starts with the task's worktree; for a workflow that was already running, it starts when you first write to it.
- **Worktrees**, a third view next to List and Board: every project's worktrees as a tree, each with its state, workflow step, pull request, checks and agents, and pieces under their task. Each worktree is one row, with status, session and pull request in columns. Shows the active ones; **All** shows the rest. Click a worktree or an agent to open it in Orca.
- **A landing page**, in the `landing/` folder of the repository: one page with a small animated demo of every feature, for people who have not used the dashboard yet. Open `landing/index.html` in a browser to see it. It is not part of the installed package.
- **Dictation**: a microphone button next to the new task box, the assistant box, the two feedback boxes of a run and the answers in the questions dialog. Press it and speak; each finished phrase goes in at the cursor, and nothing is sent for you. Recognition runs on your Mac with Telegram's TinyASR (Apache-2.0), downloaded once (about 36 MB) into the data folder and checked by SHA-256. Switch it off with `quarterdeck config speech off`.

- **Microphone in the Mac app.** The app may use the microphone for dictation: macOS asks once, the first time, and only the dashboard's own page gets it. `quarterdeck app` rebuilds an app made before this by itself.
- **Running now** above the pull request tabs: every review, fix and explain in progress, with its pull request and elapsed time, whichever tab is selected. **Show** opens the pull request's tab, scrolls to its row and highlights it; a pull request in no tab gets an **Open on GitHub** link.
- **Delivery pipeline** ([how it works](docs/delivery-pipeline.md)). When a task's pull request is ready for review, a classifier checks its exact commit and shows the lane it takes: merge by itself, merge with proof, needs a person, or back to the builder, with every check and reason. Every project gets this as a report; people still merge. Each project gets an autonomy level (1 to 5), a lane per type of change and its own rules (also from the repository's `.quarterdeck/rules`), with a preview of their effect on past pull requests before saving. **Pipeline** next to Records shows the measures, spot checks and escapes, and has a switch that stops all merging at once. **Mark as escape** on a merged run records a bad change that got through; two in 100 make that type of change stricter.
- **The whole delivery pipeline**, turned on per project (off by default): acceptance criteria and spec approval, hidden acceptance tests written by a separate agent, coverage and mutation checks, a work board where tasks claim files, queueing by priority with limits per project and domain, cost limits per task and month, hand-off to a domain owner with a backup after 4 working hours, merging by itself through GitHub's auto-merge once a project has a clean record, release to a small group, an hourly health watch, and automatic revert. Looser settings wait for a second admin. New command: `quarterdeck check`.
- **A step bar for delivery pipeline runs.** A run with the pipeline on is drawn with the pipeline's own ten steps, in two rows: Intake, Plan, Schedule, Build, Bug hunt and Fix, then Classify, Merge, Small group, Everyone and Watch. Each says what happened there (the lane and its reason, the queue, the release, a regression), steps the project has no command for show as skipped, and arrows show a change sent back to the builder or reverted. Pieces of a split task get the same ten steps. Runs without the pipeline look as before.
- **Run records.** Every task workflow run keeps a record in the data folder under `runs/<run id>/`: a Markdown file per step (understand, plan, build, self-test, manual tests, pull request, each bug-hunt round's findings and fixes, finish, merge), the history, and a copy of each agent's Claude Code transcript, so nothing is lost when an agent session is replaced or closed. Each file starts with a status line. **Record** on a run, and **Records** next to Projects, show them on the page, also after the run is done or removed from the list.
- The first agent's questions come with answers to pick, one or several per question, with the recommended ones tagged. You can still type your own answer, a line under each question shows what will be sent, and **Go with recommended options** accepts every recommendation in one click.
- The task workflow follows more of the AI-native development playbook ([plan](docs/sdlc-plan.md)):
  - **A plan before the build.** The first agent writes a plan with the spec: the files that change, the order of work, the risks and how the work will be proven. The builder follows it. Tick "Show me the plan before anything is built" (per task, or as a project default) and the run waits for **Approve plan and build** or **Ask for changes**.
  - **Bug fixes start with a failing test.** The builder commits a test that fails before fixing anything. If a later commit edits or removes that test's lines, the work goes back to fix the code instead.
  - **Evidence in the pull request.** The description gets Testing (the real test results), Risk and How to revert sections.
  - **Sharper bug hunts.** The bug hunter reads the repository's `REVIEW.md` when there is one (a sample is in `docs/REVIEW.sample.md`), runs two independent hunts and a check that drops findings that do not hold up, and tags each finding important, nit or pre-existing. Only important findings start a fixing round; nits are capped at 5 and the small ones are fixed at the end; pre-existing bugs are listed in the pull request instead of fixed. From round 2 it looks only at what changed and does not raise anything twice.
  - **Reconsider the approach.** After 3 rounds that still found important bugs, the run stops and asks you: review once more, or finish as it is.
  - **Risk tier.** Each pull request is rated low, medium or high risk from its changed paths and size; a project can list its own sensitive paths. High risk shows that it should get two approvals.
  - **Needs approval again.** When an agent pushes after the pull request was approved, the run says so.
- **Translate to a clear prompt** in the New task form. Write the task roughly and the translator turns it into a clear brief: goal, current and wanted behaviour, scope, where in the code, acceptance criteria, edge cases and testing. It reads the project's CLAUDE.md / AGENTS.md and looks through the code (read-only) first, and lists what it assumed and the questions still open. Edit the brief right there or ask for changes in plain words, then use it as the task. "Back to what I wrote" brings your own words back. It uses Claude Code (Sonnet by default; set `"translateModel"` in `~/.quarterdeck/config.json` for another) and takes about half a minute.
- A **Board** view of the task workflows, next to the list. Each run sits in one of five plain columns, Planning, In progress, Testing, In review and Done, instead of every workflow step. Cards show what is happening, flag runs that need you or failed, and a split task is one card with a dot per piece. Click a card to open the run in the list. The choice of view is remembered.
- **Cards on the Board show their moves.** Each card says which step it came from and which it is in now ("Building → Agent is testing"), says so when it went back ("Back to Building (from Your turn to test)"), and shows how long it has been in this step. A card that moves while you look is outlined and tagged "Just moved" for a minute. A split task also names the piece that moved last.
- **Explain** on a pull request: an agent writes a short Markdown explainer with diagrams, shown in a dialog and posted to the pull request as one comment only after you confirm. Once written, the pull request's Explain button becomes "Read explainer" and stays that way. When new commits arrive it still opens the previous explainer, with a note at the top and an "Update explainer" button; the previous one stays readable while the update runs.
- An assistant bar at the top of the page. Type what you want and it does it: start a task with a brief it writes, start one for a Jira ticket, review, fix or explain a pull request, send a message to any agent ("tell the review session to use the caveman skill"), get a stuck run moving again, answer a run's questions, tick manual tests, report a problem, nudge, retry, restart or cancel a run, switch the review loop on or change its settings, change a project's settings, restore a hidden pull request, show an agent or a run. When you only ask a question, such as "what needs me?", it answers and offers the fitting actions as buttons. Approving a pull request and cancelling a run always wait for your click. New tasks use the agent and model you last chose on the page and the project's own options. Press / anywhere to start typing. It uses Claude Code (Sonnet by default; set `"assistantModel"` in `~/.quarterdeck/config.json` for another) with no tools.
- The command runner now reports when a command was stopped for running past its timeout. Nothing on the page changes yet.
- **Tests run on GitHub** for every pull request and every push to `main`, on Node 20 and the current LTS, so the delivery pipeline can see "Build and tests".
- The pull request tabs show how much is running in each: "Waiting on others 4 · 1 running" means a review, fix or explain is in progress on one of its four pull requests. Tabs with nothing running look as before.

### Changed

- The plan to approve reads like a change to review, with a colour for each part: the spec (formatted, with acceptance criteria as a checklist) beside the plan, files tagged code, test, docs, style or config, numbered steps on a line, risks in amber and how the work will be proven in green, with counts at the top. Hover any item and click **Comment** to quote it into your feedback, then **Ask for changes**.
- The review loop approves a pull request when all is well: a review from the dashboard found nothing new on its latest commit, CI is green, there are no merge conflicts and every comment you left on it is resolved. If CI is still running or a comment is still open, it waits and approves once that changes. The approval is posted as you, with a line saying the review loop approved it. It also looks at pull requests waiting on their author ("Waiting on others") whose latest review was the loop's own, on their latest commit, and approves those the same way when that review found nothing. A review you wrote yourself, or one that asked for changes, never leads to an approval. It is on by default; switch it off in the review loop settings ("Approve a pull request when all is well"). Dry runs never approve.
- A task is done when its pull request is merged, not when it is ready for review. After "Ready for review" the run waits for the merge in a new step, Review & merge: it looks at the pull request on GitHub every 3 minutes, and when there are merge conflicts, failing checks, unresolved review threads or a new request for changes, an agent fixes them the way /fix-pr does, answers the comments and pushes, then the run waits again. After 5 fixing rounds it is left to you. A closed pull request cancels the run. Check now looks right away. The review loop leaves these pull requests to their workflow. Runs that finished before this change stay finished.
- "How to open the app" in the manual tests is clearer: an Open button for the address, the command that starts it again in a box with Copy, and the rest as a short note. Agents now send these as separate fields; older runs' single sentence is split up the same way.
- The browser tab's title counts what needs you: task runs that wait for you plus pull requests in Review and Re-review, for example "(2) Quarterdeck". Orca agents waiting on you no longer count there; the summary line still shows them. The title stays current while the tab is hidden: pull requests keep refreshing at the interval you chose, and task runs are read about every 30 seconds. Browsers slow hidden tabs, so either can come up to about a minute late.

### Fixed

- Scrolling no longer stops or stutters in the Mac app while a run is working. The run's card was redrawn every second to keep its clock moving, which replaced the part of the page under the pointer; now only what changed is updated, so open sections, scroll positions inside boxes and text you are typing stay as they are.
- Repositories cloned through an SSH host alias (`git@github-work:acme/shop.git`) are found again: their remote is matched through the alias's real host from `~/.ssh/config`, and **Git hosts** under Projects lets you pick the host yourself. "Orca has no project for …" now lists the remotes Orca has.
- A project's branch prefix now takes the place of a kind prefix such as `chore/` or `fix/` instead of being put in front of it: with `feat/`, `chore/github-tests` becomes `feat/github-tests`, not `feat/chore/github-tests`. Pieces of a split task whose branches would then be the same get their number at the end.
- Step titles in a run's steps no longer get cut off ("Ready for revi…"). Long titles wrap onto a second line, the steps are a little narrower, and on a medium-width window the last steps wrap to a second row instead of scrolling out of sight.
- A step whose agent is waiting for its own background agent (an end-to-end tester, say) now says so, with that agent's name and how long it has run, instead of "The agent is blocked" with buttons to push it. It carries on by itself when that agent finishes.
- An agent's result is no longer missed when its message mentions a code fence, for example a spec with a Mermaid diagram. Before, the dashboard said "The agent stopped without a result the dashboard can read".

## 0.2.0 - 2026-12-14

### Added

- "Review a pull request" takes a link: paste a GitHub pull request link and the project and number fill in. You can still pick the project and type the number yourself.
- Projects: a **Projects** button lists the Orca projects, and each one can be set up with what its agents should know: how to start the app, how to run tests, how to check the work (UI, terminal or API), screenshots, browser, skills, what the bug hunter looks at, a branch prefix, its Jira keys and default options. When workflows span several projects, the list can show one project's workflows at a time.
- Task runs are grouped into Ongoing, Finished and Cancelled. Each group folds and remembers whether it was open; Finished and Cancelled start folded. A group with more than six tasks shows the first six until you press Show more. Ongoing says how many runs need you.
- A split task gets a worktree of its own, and each piece's worktree is made under it in Orca, so the pieces sit together there and you can give instructions about the whole task from its worktree. On the dashboard, the pieces' cards sit indented under the task's card.

### Changed

- The workflow no longer has one company's project built in. The default project, the app's dev profile, the test commands and the browser rule now come from project settings, with general rules when a project has none.
- A cleaner look: panels are rounded cards with their titles inside, tags are soft pills, buttons no longer sit in brackets, the progress bar is one smooth line, and folded sections open with an arrow. Nothing moved and nothing was removed.

### Fixed

- Narrow panels no longer cut things off: the cost and count tiles shrink to fit, the usage chart moves under them, the pull request tabs wrap, and the review loop's buttons no longer squeeze its title.
- A run's total time no longer counts the time a piece waited for an earlier piece, and stops at done instead of growing while the dashboard checks the pull request.

## 0.1.0 - 2026-12-12

The first release: everything built so far.

### Dashboard

- Orca agents, open pull requests and Jira tickets on one page, refreshed on their own.
- Token use and the price of AI use: today, the last 7 days, the daily average and this month.
- Your reviews at the top of the pull requests: today, this week, this month and the daily average, with a bar a day for the last 14 days.
- System, Light and Dark looks, and selected text copied to the clipboard.
- Phone access through Tailscale (`orca-deck phone`), the dashboard as its own Mac app (`orca-deck app`), and autostart at login (`orca-deck autostart on`).

### Task workflows

- A task, or a Jira ticket, goes through understand, questions, build, self-test, manual test, a draft pull request, bug hunt and fix rounds, and ready for review.
- Choose the project, the agent (Claude Code, Codex, opencode) and the model for each run.
- The first agent can propose splitting a task into pieces. Each piece is a run of its own, with a Jira sub-task. Pieces that depend on others are stacked on their pull requests and start when those are ready, and the dashboard gives the order to merge them.
- The self-test runs in a subagent and goes through the app's UI as a user would.
- Manual tests come as separate tests, each with steps to reproduce, steps to test, the commands to paste (with a Copy button) and what passing and failing look like. Tests without both parts go back to the builder to be written out. Manual testing can be skipped, at the start of a run or from the manual step.
- Problems and questions from manual testing go back to the builder, which decides whether to change code and test again.
- Each step has a time budget; a stopped agent can be given more time, sent its instructions again, or replaced by a new agent that continues from the worktree. A failed run can be tried again from the step it failed in.

### Pull request review loop

- Off by default. When on, it reviews pull requests waiting on you and fixes your own, through a queue worked by a pool of agents.
- Review a pull request by hand, by project and number.
- At most six agents at work at once (`orca-deck config max-agents`), and nothing new starts when memory is low.
