# Orchestration patterns for task workflows

A task workflow follows one of four orchestration patterns, or **Auto (Routing)**, where the first agent picks one from the task description. The patterns are defined as data in `lib/patterns.mjs`; the engine in `lib/workflow.mjs` reads its stage transitions from there, and the page draws each run's graph from its pattern's steps.

The names are the canonical ones from Anthropic's [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents). Other vendors use other names for the same ideas; they are listed as aliases.

Two findings shape every pattern:

- **Start simple.** Every source says to begin with a single-agent chain and add agents only when the task needs them. Prompt Chaining is therefore the router's default.
- **Every loop has a round cap and a fallback.** The bug-hunt loop stops after `MAX_ROUNDS` (3) rounds, and every parallel plan that cannot run falls back to Evaluator-Optimizer.

## Prompt Chaining

- **Id:** `prompt-chaining`
- **Aliases:** Sequential (Microsoft), Sequential pipeline (Google ADK).
- **Definition:** A task broken into a fixed sequence of steps, each one working on the output of the one before, with checks ("gates") between them.
- **When to use:** Small, well-specified changes in one area of the code. The default: the router picks it unless the task clearly needs more.
- **Steps in Orca Deck:** understand → set up → build → self-test → manual test → draft PR → ready. No bug hunt.
- **Cost and caveats:** The cheapest pattern: one builder session from start to the pull request, and a short finishing session. Nobody but the builder and the user looks at the code before the PR is ready, so it is a poor fit for risky changes.
- **Sources:** [Anthropic, Building effective agents](https://www.anthropic.com/engineering/building-effective-agents); [Microsoft, AI agent design patterns](https://learn.microsoft.com/en-us/azure/architecture/ai-ml/guide/ai-agent-design-patterns); [Google, Multi-agent patterns in ADK](https://developers.googleblog.com/en/developers-guide-to-multi-agent-patterns-in-adk/).

## Evaluator-Optimizer

- **Id:** `evaluator-optimizer`
- **Aliases:** Maker-checker (Microsoft), Generator and critic (Google ADK).
- **Definition:** One agent produces a result, another evaluates it and gives feedback, and the two loop until the evaluator is satisfied.
- **When to use:** Risky or user-facing changes, and wherever a separate reviewer is worth its cost.
- **Steps in Orca Deck:** understand → set up → build → self-test → manual test → draft PR → bug hunt ↔ fix (up to 3 rounds) → ready. This is the flow every run had before patterns existed, and runs saved before then load as this pattern.
- **Cost and caveats:** A reviewer and a fixer session per round. The reviewer is a fresh agent that never saw the build, as the sources advise; the fixer is a fresh session per round, so it starts from the spec, the diff and the bugs rather than the whole build history. The loop is capped at 3 rounds; when the cap is reached, the finisher says in the PR that the last fixes were not re-checked.
- **Sources:** [Anthropic, Building effective agents](https://www.anthropic.com/engineering/building-effective-agents); [Claude Code best practices](https://code.claude.com/docs/en/best-practices); [Microsoft, AI agent design patterns](https://learn.microsoft.com/en-us/azure/architecture/ai-ml/guide/ai-agent-design-patterns); [Google, Multi-agent patterns in ADK](https://developers.googleblog.com/en/developers-guide-to-multi-agent-patterns-in-adk/).

## Parallelization (best-of-N)

- **Id:** `parallelization`
- **Aliases:** Concurrent (Microsoft), Parallel fan-out (Google ADK). Anthropic splits it into *sectioning* (independent parts at once) and *voting* (the same task several times); best-of-N is voting.
- **Definition:** Several agents work at the same time, and their outputs are combined or the best one is chosen.
- **When to use:** Ambiguous tasks with several valid designs, where comparing finished attempts beats guessing up front.
- **Steps in Orca Deck:** understand → set up → 2 or 3 builders build the same spec, each in its own worktree and branch (`<run worktree>-a`, `-b`, `-c`) → a judge drops every candidate whose tests fail, then compares the diffs of the rest and picks one with a reason → the winner's session and worktree continue: self-test → manual test → draft PR → bug hunt → ready. If every candidate fails its tests, the judge reports blocked.
- **Cost and caveats:** About N times the tokens of one build, plus the judge. The losing worktrees are left in place (their sessions are closed, and the log lists them); nothing is deleted automatically. The test-then-judge order follows the Claude 3.7 Sonnet SWE-bench setup: drop the candidates whose tests fail first, then let a model choose among the rest.
- **Sources:** [Anthropic, Building effective agents](https://www.anthropic.com/engineering/building-effective-agents); [Anthropic, Claude 3.7 Sonnet](https://www.anthropic.com/news/claude-3-7-sonnet); [Microsoft, AI agent design patterns](https://learn.microsoft.com/en-us/azure/architecture/ai-ml/guide/ai-agent-design-patterns); [Google, Multi-agent patterns in ADK](https://developers.googleblog.com/en/developers-guide-to-multi-agent-patterns-in-adk/).

## Orchestrator-Workers

- **Id:** `orchestrator-workers`
- **Aliases:** Manager (OpenAI), Hierarchical decomposition (Google ADK), Subagents (LangChain).
- **Definition:** A central agent breaks the task into subtasks it decides on at run time, hands them to workers, and combines their results.
- **When to use:** Large changes that split cleanly by area, where each subtask touches its own files. The router picks it only then.
- **Steps in Orca Deck:** understand → set up → an orchestrator splits the spec into 2 or 3 subtasks, each with the files it owns → workers build them in parallel, each in its own worktree and branch from the run's base → an integrator in the run's worktree merges the worker branches into the run branch, resolving conflicts itself → self-test → manual test → draft PR → bug hunt → ready. If the plan has a single subtask, more than 3, or subtasks whose files overlap, the run continues as Evaluator-Optimizer and the log says why.
- **Cost and caveats:** The most expensive pattern: a planner, up to 3 workers and an integrator before the usual steps. Anthropic's multi-agent research post notes that coding has few truly parallel tasks and that a multi-agent run uses about 15 times the tokens of a chat, so this pattern is for clearly separable work only. Worker sessions are closed once their branches are merged.
- **Sources:** [Anthropic, Building effective agents](https://www.anthropic.com/engineering/building-effective-agents); [Anthropic, How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system); [OpenAI, A practical guide to building agents](https://cdn.openai.com/business-guides-and-resources/a-practical-guide-to-building-agents.pdf); [Google, Multi-agent patterns in ADK](https://developers.googleblog.com/en/developers-guide-to-multi-agent-patterns-in-adk/); [LangChain, Multi-agent](https://docs.langchain.com/oss/python/langchain/multi-agent).

## Auto (Routing)

- **Id:** `auto`
- **Aliases:** Router (LangChain), Coordinator/Dispatcher (Google ADK).
- **Definition:** An input is classified and sent to the specialised flow that fits it.
- **In Orca Deck:** the Understand agent is also the router. Its prompt lists the four patterns with their "when to use" text, tells it to prefer Prompt Chaining unless the task clearly needs more, and to pick Orchestrator-Workers only when the subtasks touch separate files. Its `understood` report gains `"pattern"` and `"patternReason"`. A missing or unknown pattern falls back to Evaluator-Optimizer, and the log says so. There is no extra approval step; the run header shows the pattern and the agent's reason.
- **Sources:** [Anthropic, Building effective agents](https://www.anthropic.com/engineering/building-effective-agents); [LangChain, Multi-agent](https://docs.langchain.com/oss/python/langchain/multi-agent); [Google, Multi-agent patterns in ADK](https://developers.googleblog.com/en/developers-guide-to-multi-agent-patterns-in-adk/).

## Rules that hold in every pattern

- **Manual testing** is a step of every pattern. A **Skip manual test** button, which only the user can press, goes on as if every item were ticked; it still respects "Ask me before the pull request is created".
- **Agent limits.** Parallel agents count against `max-agents` and the memory limit, one slot per agent. A parallel step starts min(3, free slots) agents and needs at least 2 (Orchestrator-Workers needs one per subtask); until then it waits and shows "Waiting for 2 free agent slots".
- **Changing pattern after start.** Before setup a run can change to any pattern. Between Prompt Chaining and Evaluator-Optimizer it can change at any stage before done: to Evaluator-Optimizer while finishing sends the run to the bug hunt, and to Prompt Chaining during the bug hunt ends the loop after the current round. After setup a run cannot change to or from Parallelization or Orchestrator-Workers, because its worktrees and agents are set up for the pattern it started with. Every change is logged.

## Considered and not built

- **Test-first ("TDD loop").** Not a recognised pattern name in any of the sources. It is Evaluator-Optimizer with the tests as the evaluator, which the builder already does inside its own step.
- **Handoff.** Agents pass control to each other mid-conversation (OpenAI's decentralised pattern, Microsoft's handoff). The workflow's steps are fixed hand-overs driven by the dashboard, so free handoffs would add nothing but unpredictability.
- **Group chat.** Several agents in one shared conversation, with a chat manager (Microsoft). Its value is in discussion and debate; a coding run here is driven by reports and a dashboard, and a shared chat would multiply tokens without a clear gain.
- **Swarm and magentic orchestration.** Open-ended, self-organising teams with a dynamic task ledger (Microsoft's magentic pattern). They suit research with no known plan; a task workflow has a known shape (build, test, review, PR) and needs to show it in a fixed graph.
- **Custom patterns and more than 3 parallel agents** are out of scope.

## Sources

- Anthropic, [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents)
- Anthropic, [How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)
- Anthropic, [Claude 3.7 Sonnet and Claude Code](https://www.anthropic.com/news/claude-3-7-sonnet)
- Anthropic, [Claude Code best practices](https://code.claude.com/docs/en/best-practices)
- Microsoft, [AI agent orchestration patterns](https://learn.microsoft.com/en-us/azure/architecture/ai-ml/guide/ai-agent-design-patterns)
- OpenAI, [A practical guide to building agents](https://cdn.openai.com/business-guides-and-resources/a-practical-guide-to-building-agents.pdf)
- Google, [Developer's guide to multi-agent patterns in ADK](https://developers.googleblog.com/en/developers-guide-to-multi-agent-patterns-in-adk/)
- LangChain, [Multi-agent](https://docs.langchain.com/oss/python/langchain/multi-agent)
