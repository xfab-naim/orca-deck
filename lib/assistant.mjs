// The assistant: the user says what they want in their own words, and it answers
// with a short reply and the dashboard actions that fit. Actions the user asked for
// are carried out right away; the others are offered as buttons. Approving a pull
// request and cancelling a run always wait for the user's click. It is Claude Code
// in print mode with no tools, given a summary of what is on the board and the list
// of actions it may take. Whatever it picks is checked against both here.
import { run } from './exec.mjs';
import { questionText } from './workflow.mjs';

/**
 * What the assistant may suggest. `args` names each argument and what it refers to,
 * so a suggestion pointing at something that is not on the board is dropped.
 * `ui` ones only change the page; the others go to /api/action as they are.
 */
export const ACTIONS = {
  'workflow.start': { about: 'Start a new task workflow: agents ask questions, build it, test it and open a pull request. Use for any feature or fix the user wants built. Write the task as a clear brief.', args: { task: 'text', project: 'project' } },
  'workflow.startFromTicket': { about: 'Start a task workflow for a Jira ticket; the ticket text is the task.', args: { key: 'ticket', project: 'project' } },
  'workflow.createPr': { about: 'For a run at the manual stage: the user is done testing; the builder opens the pull request.', args: { id: 'run' } },
  'workflow.skipManual': { about: 'For a run at the manual stage: skip manual testing and open the pull request now.', args: { id: 'run' } },
  'workflow.askStatus': { about: 'Ask the agent of a run to report what it is doing.', args: { id: 'run' } },
  'workflow.nudge': { about: 'Ask the agent of a run to send its result again, for one that finished without a result the dashboard could read.', args: { id: 'run' } },
  'workflow.message': { about: 'Send a message to the agent of a run\'s current step: instructions, a correction, an answer, a skill to use. Write it as clear instructions to the agent.', args: { id: 'run', text: 'text' } },
  'orchestrator.say': { about: 'Write to the orchestrator of a run: the one agent that knows the whole workflow and steers the agents of its steps. Use it when the user wants something for the workflow as a whole, for several of its agents or pieces, or names the orchestrator. Use the id of the whole task for a split one.', args: { id: 'run', text: 'text' } },
  'agent.message': { about: 'Send a message to any agent with a terminal (a review, a fix, or one the user started in Orca): it is typed into its terminal and sent. Write it as clear instructions to the agent. For an agent of a workflow run it goes through the run.', args: { id: 'agent', text: 'text' } },
  'workflow.checkMerge': { about: 'For a run waiting for its merge: look at its pull request on GitHub now instead of in a few minutes, and give the fixing agents another go if they gave up.', args: { id: 'run' } },
  'workflow.retry': { about: 'Try a failed run step again.', args: { id: 'run' } },
  'workflow.cancel': { about: 'Cancel a run and close its agents.', args: { id: 'run' }, confirm: true },
  'workflow.answer': { about: 'Answer the open questions of a run at the questions stage: one answer per question, in order, each the text of one of its options (several joined with "; " when they apply together) or the user\'s own words; an empty string leaves one to the agent\'s judgement.', args: { id: 'run', answers: 'list' } },
  'workflow.planApprove': { about: 'For a run at the plan stage: approve the spec and plan; the worktree is made and the builder starts.', args: { id: 'run' } },
  'workflow.planChange': { about: 'For a run at the plan stage: send what to change in the spec or plan back to the first agent.', args: { id: 'run', change: 'text' } },
  'workflow.reconsider': { about: 'For a run at the reconsider stage (the bug hunt used its 3 rounds and still found important bugs): choice "review" runs one more bug hunt round, "finish" makes the pull request ready as it is.', args: { id: 'run', choice: 'text' } },
  'workflow.check': { about: 'Tick (done true) or untick a manual test of a run at the manual stage, by its number from 0.', args: { id: 'run', index: 'number', done: 'flag' } },
  'workflow.reportProblem': { about: 'For a run at the manual stage: send what went wrong in testing back to the builder to fix.', args: { id: 'run', problem: 'text' } },
  'workflow.moreTime': { about: 'Give the agent of a run that is taking long 30 more minutes.', args: { id: 'run' } },
  'workflow.resend': { about: 'Send a run\'s agent its instructions again.', args: { id: 'run' } },
  'workflow.restart': { about: 'Close a run step\'s agent and start a new one for the same step.', args: { id: 'run' } },
  'workflow.keepWhole': { about: 'For a run waiting to be split: do not split it, build it as one.', args: { id: 'run' } },
  'workflow.startPiece': { about: 'Start a piece of a split task now instead of waiting for the pieces it needs.', args: { id: 'run' } },
  'workflow.remove': { about: 'Remove an ended run from the list.', args: { id: 'run' }, confirm: true },
  'pr.review': { about: 'Start an agent that reviews a pull request and posts comments. dryRun true reviews without posting.', args: { key: 'pr', dryRun: 'flag?' } },
  'pr.fix': { about: 'Start an agent that fixes the user\'s own pull request: conflicts, failing CI, open review comments.', args: { key: 'pr' } },
  'pr.explain': { about: 'Start an agent that writes a short explainer of a pull request with diagrams, to make a complex change easy to understand. It is posted only after the user confirms.', args: { key: 'pr' } },
  'pr.approve': { about: 'Approve a pull request on GitHub.', args: { key: 'pr', body: 'text?' }, confirm: true },
  'pr.discard': { about: 'Hide a pull request from the lists.', args: { key: 'pr' } },
  'pr.restore': { about: 'Show a hidden (discarded) pull request again.', args: { key: 'discarded' } },
  'reviewLoop.runNow': { about: 'Run a pass of the review loop now (reviews and fixes waiting pull requests). The loop must be on.', args: {} },
  'reviewLoop.save': { about: 'Change the review loop\'s settings; give only the fields to change. Fields: enabled (true switches the loop on), maxSessions (1-10 agents at once), intervalMinutes (5-1440), statuses (any of "needs_review", "re_review"), includeDrafts, repos ("owner/repo" list, empty for all), dryRun (post nothing), fixMine (also fix the user\'s own PRs), fixKinds (any of "conflicts", "comments", "ci"), autoApprove (approve a pull request once a review from here found nothing, CI is green, no conflicts, the user\'s comments are resolved and the approval rules allow it), approveRules (an object with only the rules to change; each can only hold an approval back: needCi (never approve without CI checks), allThreads (everyone\'s threads resolved, not only the user\'s), noChangesRequested (nobody else requested changes), maxLines and maxFiles (a number, or null for no limit), authors (only these logins, empty for anyone), skipAuthors (never these), bases (only into these branches, "release/*" works, empty for any), sensitive (leave changes to CI, sign-in, billing, secrets and migrations to the user), paths (paths left to the user, one per line, "*" and "**" work)); loosen or remove a rule only when the user asked for it, models (model ids taken in turn, empty for the default). "Set it up with the defaults" means the defaults shown on the board plus enabled true.', args: { settings: 'object' } },
  'reviewLoop.drop': { about: 'Take a job out of the review loop\'s queue. kind is "review" or "fix".', args: { key: 'queued', kind: 'text' } },
  'project.save': { about: 'Change a project\'s settings for the task workflow; give only the fields to change. Fields: about, run (how to start the app), tests (how to test), check ("ui", "terminal" or "api"), screenshots ("both", "light" or "none"), branchPrefix, jiraKeys (list), askBeforePr, skipManual, approvePlan (new tasks wait for the user to approve the plan), sensitivePaths (paths that make a change high risk, one per line), default (true makes it the default project).', args: { remote: 'remote', settings: 'object' } },
  'agent.focus': { about: 'Show an agent\'s terminal in the Orca app.', args: { id: 'agent' } },
  'ui.showRun': { about: 'Scroll the page to a workflow run, for example one that needs the user.', args: { id: 'run' }, ui: true },
  'ui.openPr': { about: 'Open a pull request on GitHub in a new tab.', args: { key: 'pr' }, ui: true },
};

const clip = (text, most) => {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim();
  return line.length > most ? `${line.slice(0, most - 1)}…` : line;
};

/** A question with the options it offers, in one line. */
function questionLine(question) {
  const options = (question.options || []).map((option) => `${option.label}${option.recommended ? ' (recommended)' : ''}`).join('; ');
  return `${clip(questionText(question), 300)}${options ? ` options: ${clip(options, 300)}` : ''}`;
}

/** What a run is waiting for, in a few words, when that is the user. */
function runNeeds(run) {
  if (run.stage === 'questions') return 'waiting for the user to answer questions';
  if (run.stage === 'manual') return 'waiting for the user to test it by hand';
  if (run.stage === 'split') return 'waiting for the user to approve a split into pieces';
  if (run.stage === 'plan') return 'waiting for the user to approve the plan';
  if (run.stage === 'reconsider') return 'used its 3 bug hunt rounds and still found important bugs; waiting for the user to review once more or finish';
  if (run.stage === 'failed') return 'failed';
  if (run.stage === 'merge') return run.merge?.gaveUp ? `ready for review, but still needs fixing after ${run.merge.fixes} rounds, left to the user: ${(run.merge.needs || []).join(' ')}` : 'ready for review, waiting for the merge (checked every 3 minutes, fixed by agents)';
  if (run.stuck) return 'its agent seems stuck';
  return '';
}

/** The board in short lines the model can read: each thing with the id a suggestion must use. */
export function boardText({ projects = [], runs = [], prs = [], tickets = [], agents = [], viewer = null, discarded = [], loop = null }) {
  const lines = [];
  lines.push(`Projects (id: name, repo):${projects.length ? '' : ' none'}`);
  for (const project of projects) lines.push(`- ${project.id}: ${project.name} (${project.remote})${project.default ? ' [default]' : ''}${Object.keys(project.settings || {}).length > 1 ? ` settings: ${clip(JSON.stringify(project.settings), 400)}` : ' (not set up)'}`);
  if (loop) {
    lines.push(`Review loop: ${loop.settings.enabled ? 'on' : 'off'}. Settings: ${JSON.stringify(loop.settings)}. Defaults: ${JSON.stringify(loop.defaults)}.`);
    if (loop.queue?.length) lines.push(`Review loop queue: ${loop.queue.map((job) => `${job.key} (${job.kind})`).join('; ')}`);
  }
  const live = runs.filter((each) => !['done', 'cancelled'].includes(each.stage)).slice(0, 25);
  lines.push(`Task workflow runs in progress (id: title · stage):${live.length ? '' : ' none'}`);
  for (const each of live) {
    const needs = runNeeds(each);
    const notes = (each.log || []).slice(-3).map((entry) => clip(entry.text, 160));
    lines.push(`- ${each.id}: ${clip(each.title, 80)} · ${each.stage}${each.project?.name ? ` · ${each.project.name}` : ''}${needs ? ` · ${needs}` : ''}${each.pr?.url ? ` · PR ${each.pr.url}` : ''}`);
    if (notes.length) lines.push(`    latest notes: ${notes.join(' | ')}`);
    if (each.stage === 'questions') (each.rounds?.at(-1)?.questions || []).forEach((question, index) => lines.push(`    question ${index + 1}: ${questionLine(question)}`));
    if (each.stage === 'manual') (each.checklist || []).forEach((item, index) => lines.push(`    manual test ${index} [${item.done ? 'done' : 'not done'}]: ${clip(item.text, 160)}`));
  }
  const done = runs.filter((each) => each.stage === 'done').slice(0, 5);
  if (done.length) lines.push(`Recently finished runs: ${done.map((each) => `${each.id} ${clip(each.title, 50)}`).join('; ')}`);
  lines.push(`Pull requests (key: title · role · status):${prs.length ? '' : ' none'}${viewer ? ` The user is ${viewer} on GitHub.` : ''}`);
  for (const pr of prs.slice(0, 40)) {
    const fix = pr.fix ? Object.entries(pr.fix).filter(([, value]) => value).map(([name]) => name) : [];
    lines.push(`- ${pr.key}: ${clip(pr.title, 80)} · ${pr.role} · ${pr.status}${pr.isDraft ? ' · draft' : ''}${pr.author ? ` · by ${pr.author}` : ''}${fix.length ? ` · needs fixing: ${fix.join(', ')}` : ''}`);
  }
  if (discarded.length) lines.push(`Hidden (discarded) pull requests: ${discarded.join(', ')}`);
  lines.push(`Jira tickets (key: title · status):${tickets.length ? '' : ' none'}`);
  for (const ticket of tickets.slice(0, 30)) lines.push(`- ${ticket.key}: ${clip(ticket.title, 80)} · ${ticket.status || ''}`);
  const busy = agents.filter((agent) => !agent.isSubagent).sort((a, b) => (b.state !== 'done') - (a.state !== 'done')).slice(0, 25);
  lines.push(`Agents (id: title · state):${busy.length ? '' : ' none'}`);
  for (const agent of busy) {
    lines.push(`- ${agent.id}: ${clip(agent.title, 70)} · ${agent.state}${agent.wait ? ' · waiting on the user' : ''}${agent.owner ? ` · ${agent.owner}` : ''}${agent.handle ? '' : ' · no terminal'}${agent.tool && agent.state === 'working' ? ` · using ${agent.tool}` : ''}`);
    if (agent.lastMessage && agent.state !== 'working') lines.push(`    last said: ${clip(agent.lastMessage, 240)}`);
  }
  return lines.join('\n');
}

const SYSTEM = `You are the assistant inside Quarterdeck, a local dashboard where a developer runs coding agents on their projects, watches their pull requests and Jira tickets.
The user tells you, in their own words, what they want or what is on their mind. Work out what would help and answer with:
- "reply": one to three short, plain sentences. Say what you suggest and why, or answer the question from the board. No markdown.
- "suggestions": up to 4 actions the dashboard can take, best first. Each has "type", "args", "label" (a short text such as "Review acme/shop#12"), "why" (one short sentence) and "now".

"now": true means the dashboard does it right away, as if the user clicked it. Set it only when the user asked for that action, in so many words or clearly ("review 1664", "start OF-453", "build X in shop", "cancel the dark mode run", "show me the run that needs me"). Set it false for anything you only recommend; those become buttons the user may press. A question such as "what needs me?" is answered with now false for everything except showing things.
In "reply", when you act, say what you did ("Started a review of acme/shop#12."); when you only offer, say what you suggest.

Rules:
- Only use action types from the list, with ids exactly as they appear on the board. Never make up an id, key or project.
- Approving a pull request and cancelling a run always wait for the user's click, whatever "now" says.
- If the user describes work to build or fix, suggest "workflow.start" with a clear task brief in "task" written from their words (what to do, where, how to tell it works). Pick the project the work belongs to; when unsure use the default and say so.
- If they mention a Jira ticket on the board, prefer "workflow.startFromTicket".
- If they ask what needs them, look for runs waiting on the user and pull requests waiting for their review, and suggest showing or acting on them.
- One of your main jobs is getting work moving again when something is wrong. Read the run's stage, its latest notes and its agent's state and last words, then pick the fix: a message to the agent with concrete instructions, nudge, resend, more time, restart or retry. Say in the reply what you think went wrong.
- When the user wants an agent told something ("tell the review session to use the caveman skill"), find the agent by what it works on and send it with workflow.message (an agent of a run's current step) or agent.message (any other). Write the message as instructions to the agent, e.g. "Use the caveman skill for the rest of this session."
- If nothing fits, or you need to know more, say so in the reply and give no suggestions.`;

/** The JSON shape the model must answer in. */
export const SCHEMA = {
  type: 'object',
  properties: {
    reply: { type: 'string' },
    suggestions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: Object.keys(ACTIONS) },
          args: { type: 'object' },
          label: { type: 'string' },
          why: { type: 'string' },
          now: { type: 'boolean' },
        },
        required: ['type', 'args', 'label'],
      },
    },
  },
  required: ['reply', 'suggestions'],
};

function actionList() {
  return Object.entries(ACTIONS)
    .map(([type, action]) => `- ${type}(${Object.entries(action.args).map(([name, kind]) => `${name}: ${kind}`).join(', ')}): ${action.about}`)
    .join('\n');
}

/** The prompt for one question: the actions, the board, the last few turns and what the user just said. */
export function promptFor({ message, history = [], board }) {
  const earlier = history.slice(-6).map((turn) => `${turn.role === 'user' ? 'User' : 'You'}: ${clip(turn.text, 600)}`).join('\n');
  return [
    `Actions you may suggest (argument: what it refers to; "?" means optional):\n${actionList()}`,
    `The board now:\n${boardText(board)}`,
    earlier ? `Earlier in this conversation:\n${earlier}` : '',
    `The user says: ${String(message).trim()}`,
  ].filter(Boolean).join('\n\n');
}

/**
 * Keeps only suggestions the dashboard can carry out: a known type, every needed argument,
 * and ids that are on the board. Arguments not in the action's list are dropped.
 */
export function cleanAnswer(answer, board) {
  const known = {
    project: new Set((board.projects || []).map((item) => item.id)),
    run: new Set((board.runs || []).map((item) => item.id)),
    pr: new Set((board.prs || []).map((item) => item.key)),
    ticket: new Set((board.tickets || []).map((item) => item.key)),
    agent: new Set((board.agents || []).map((item) => item.id)),
    remote: new Set((board.projects || []).map((item) => item.remote)),
    discarded: new Set(board.discarded || []),
    queued: new Set((board.loop?.queue || []).map((item) => item.key)),
  };
  const fallbackProject = (board.projects || []).find((item) => item.default)?.id || board.projects?.[0]?.id;
  const suggestions = [];
  for (const raw of Array.isArray(answer?.suggestions) ? answer.suggestions : []) {
    const action = ACTIONS[raw?.type];
    if (!action) continue;
    const given = raw.args && typeof raw.args === 'object' ? raw.args : {};
    const args = {};
    let ok = true;
    for (const [name, kind] of Object.entries(action.args)) {
      const optional = kind.endsWith('?');
      const sort = kind.replace('?', '');
      let value = given[name];
      if (sort === 'project' && !known.project.has(value)) value = fallbackProject;
      if (value == null || value === '') {
        if (!optional) ok = false;
        continue;
      }
      if (sort === 'text') value = String(value).trim().slice(0, 4000);
      else if (sort === 'flag') value = value === true || value === 'true';
      else if (sort === 'number') {
        value = Number(value);
        if (!Number.isInteger(value) || value < 0) ok = false;
      } else if (sort === 'list') {
        if (!Array.isArray(value)) ok = false;
        else value = value.slice(0, 30).map((item) => String(item ?? '').slice(0, 2000));
      } else if (sort === 'object') {
        if (typeof value !== 'object' || Array.isArray(value)) ok = false;
      }
      else if (!known[sort]?.has(value)) ok = false;
      if (sort === 'text' && !value && !optional) ok = false;
      args[name] = value;
    }
    if (!ok) continue;
    suggestions.push({ type: raw.type, args, label: clip(raw.label || raw.type, 80), why: clip(raw.why, 200), now: raw.now === true && !action.confirm, ...(action.confirm ? { confirm: true } : {}), ...(action.ui ? { ui: true } : {}) });
    if (suggestions.length === 4) break;
  }
  return { reply: clip(answer?.reply, 800) || (suggestions.length ? '' : 'I could not work out what to do. Say it another way?'), suggestions };
}

/**
 * Carries out the suggestions marked "now" that run on the server, one after another,
 * through `perform(type, args)`. Each gets `done` and a result, or `error`. Page-only
 * ones (`ui`) are left for the page to do.
 */
export async function carryOut(suggestions, perform) {
  for (const item of suggestions) {
    if (!item.now || item.ui || item.confirm) continue;
    try {
      const result = await perform(item.type, item.args);
      item.done = true;
      if (result?.id) item.result = { id: result.id };
      if (result?.queued) item.result = { queued: true };
    } catch (error) {
      item.error = clip(error.message, 300) || 'It failed';
    }
  }
  return suggestions;
}

/**
 * Asks Claude Code. `model` is a family name; a small fast one is enough here.
 * Runs with no tools, no settings, no MCP servers and no saved session.
 */
export async function ask({ message, history, board, model = 'sonnet', exec = run }) {
  if (typeof message !== 'string' || !message.trim()) throw Object.assign(new Error('Say what you want first'), { status: 400 });
  const args = [
    '-p', promptFor({ message: message.slice(0, 4000), history, board }),
    '--model', model,
    '--system-prompt', SYSTEM,
    '--tools', '',
    '--setting-sources', '',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--output-format', 'json',
    '--json-schema', JSON.stringify(SCHEMA),
  ];
  const result = await exec('claude', args, { timeout: 90_000 });
  if (result.missing) throw Object.assign(new Error('Claude Code (the claude command) is not installed, and the assistant needs it'), { status: 400 });
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error(clip(result.stderr || result.stdout, 300) || 'The assistant did not answer');
  }
  if (parsed.is_error) throw new Error(clip(parsed.result, 300) || 'The assistant failed');
  let answer = parsed.structured_output;
  if (!answer) {
    try {
      answer = JSON.parse(parsed.result);
    } catch {
      answer = { reply: parsed.result, suggestions: [] };
    }
  }
  return cleanAnswer(answer, board);
}
