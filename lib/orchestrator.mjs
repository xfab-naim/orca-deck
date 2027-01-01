// The orchestrator: one agent per task workflow that knows the whole workflow and that the user talks
// to. It builds nothing itself. It looks at the workflow's state, sends messages to the agents of its
// steps and gets stuck steps going again, all through one small command, `orchestrate` (see writeCommand),
// which this server answers. The agents of the steps are told it exists and can write to it.
//
// A split task has one orchestrator for the whole task and all its pieces. Its state is on the top run,
// in run.orchestrator; its terminal and session are kept like any other agent's, under the role "orchestrator".
//
// What only the user may decide (approving a plan, opening the pull request, ...) goes through when the
// orchestrator is acting on a message from the user; otherwise it is kept as a request for the user's click.
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isClaude, lastMessageOf, orca } from './orca.mjs';
import { lastMessageFromTranscript, questionText, turnEndedAt } from './workflow.mjs';
import { TB_WORDS } from '../public/task-board.js';

export const ROLE = 'orchestrator';
const ENDED = new Set(['done', 'cancelled']);
const CHAT_KEPT = 200; // messages kept per workflow
const CHAT_SHOWN = 40; // messages sent to the page
const MAX_WAKES = 3; // times one step's trouble is handed to the orchestrator before it is left to the user
const MAX_ASKS = 30; // messages the agents of one run may send it
const SETTLE_MS = 3000; // after a turn ends, before its last message is read
const MISSED_STOP_MS = 30_000; // how long a turn must have been over before the session file is trusted over Orca

const bad = (message) => Object.assign(new Error(message), { status: 400 });
const line = (text, most = 300) => {
  const one = String(text ?? '').replace(/\s+/g, ' ').trim();
  return one.length > most ? `${one.slice(0, most - 1)}…` : one;
};
const minutes = (since, now) => `${Math.max(Math.round((now - since) / 60_000), 0)} min`;

/**
 * What the orchestrator can do to a run besides sending messages. `type` is the dashboard action.
 * care: keeps agents going, always allowed. user: the user's decision. always: waits for the click even
 * when the user asked for it in the chat. `body` turns the text that came with it into the action's arguments.
 */
export const DO = {
  nudge: { type: 'workflow.nudge', kind: 'care', about: 'ask the current agent to send its result again' },
  resend: { type: 'workflow.resend', kind: 'care', about: "send the step's instructions to its agent again" },
  'ask-status': { type: 'workflow.askStatus', kind: 'care', about: 'ask a quiet agent to stop what hangs and report' },
  'more-time': { type: 'workflow.moreTime', kind: 'care', about: 'give the current agent 30 more minutes' },
  restart: { type: 'workflow.replace', kind: 'care', about: "close the step's agent and start a new one that continues from the worktree" },
  retry: { type: 'workflow.retry', kind: 'care', about: 'try a failed step again' },
  pause: { type: 'workflow.pause', kind: 'care', about: 'tell the current agent to stop, and hold the run; give the reason as text', body: (text) => ({ why: text }) },
  resume: { type: 'workflow.resume', kind: 'care', about: 'let a paused run go on' },
  'check-merge': { type: 'workflow.checkMerge', kind: 'care', about: 'look at a pull request that waits for its merge now' },
  answer: { type: 'workflow.answer', kind: 'user', about: 'answer the open questions; text has one line per question, like "1: the answer"', body: (text, run) => ({ answers: answersFrom(text, run.rounds?.at(-1)?.questions?.length || 0) }) },
  'plan-approve': { type: 'workflow.planApprove', kind: 'user', about: 'approve the plan; the build starts' },
  'plan-change': { type: 'workflow.planChange', kind: 'user', about: 'send back what to change in the plan', body: (text) => ({ change: text }) },
  'change-spec': { type: 'workflow.changeSpec', kind: 'user', about: 'replace the spec with the text, in full', body: (text) => ({ spec: text }) },
  'split-approve': { type: 'workflow.split', kind: 'user', about: 'accept the proposed split into pieces' },
  'keep-whole': { type: 'workflow.keepWhole', kind: 'user', about: 'turn the proposed split down and do it as one task' },
  'start-piece': { type: 'workflow.startPiece', kind: 'user', about: 'start a waiting piece now instead of after the ones it needs' },
  'report-problem': { type: 'workflow.reportProblem', kind: 'user', about: 'at manual testing: send a problem or question to the builder', body: (text) => ({ problem: text }) },
  'create-pr': { type: 'workflow.createPr', kind: 'user', about: 'every manual test is ticked: open the pull request' },
  'skip-manual': { type: 'workflow.skipManual', kind: 'user', about: 'skip manual testing and open the pull request' },
  'another-round': { type: 'workflow.reconsider', kind: 'user', about: 'after three bug hunts that found important bugs: one more', body: () => ({ choice: 'review' }) },
  'finish-as-is': { type: 'workflow.reconsider', kind: 'user', about: 'after three bug hunts that found important bugs: finish without another', body: () => ({ choice: 'finish' }) },
  cancel: { type: 'workflow.cancel', kind: 'always', about: 'cancel the run and close its agents' },
};
const NEEDS_TEXT = new Set(['answer', 'plan-change', 'change-spec', 'report-problem', 'pause']);

/** "1: yes\n2: no" as a list of `count` answers; a question without a line gets an empty one. Exported for tests. */
export function answersFrom(text, count) {
  const answers = Array.from({ length: count }, () => '');
  let at = -1;
  for (const row of String(text || '').split('\n')) {
    const match = row.match(/^\s*(\d+)\s*[:.)]\s*(.*)$/);
    if (match && Number(match[1]) >= 1 && Number(match[1]) <= count) answers[(at = Number(match[1]) - 1)] = match[2].trim();
    else if (at >= 0 && row.trim()) answers[at] = `${answers[at]}\n${row.trim()}`.trim();
  }
  // One question needs no number.
  if (count === 1 && at < 0) answers[0] = String(text || '').trim();
  return answers;
}

/**
 * Writes the `orchestrate` command agents run. It is written again at every start, so it always points at
 * the Node, the copy and the port in use. Returns its path.
 */
export function writeCommand({ home, root, execPath = process.execPath, port }) {
  const quote = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;
  const file = join(home, 'bin', 'orchestrate');
  mkdirSync(join(home, 'bin'), { recursive: true });
  const target = root ? `node=${quote(execPath)}\n[ -x "$node" ] || node=node\nPORT=${port} exec "$node" ${quote(join(root, 'bin', 'quarterdeck.mjs'))} orchestrate "$@"` : `PORT=${port} exec ${quote(execPath)} orchestrate "$@"`;
  writeFileSync(file, `#!/bin/sh\n# Written by Quarterdeck at every start. Its agents use it to talk to their workflow's orchestrator.\n${target}\n`);
  chmodSync(file, 0o755);
  return file;
}

export class Orchestrators {
  /**
   * @param {object} options
   * @param {import('./workflow.mjs').Workflows} options.workflows
   * @param {(type: string, body: object) => Promise<any>} options.perform runs a dashboard action, with its limits
   * @param {string} options.command path of the orchestrate command
   * @param {(id: string) => string} [options.recordOf] the folder with a run's record
   * @param {(handle: string, text: string) => Promise<any>} [options.send] types into a terminal; replaceable in tests
   */
  constructor({ workflows, perform, command, recordOf = () => null, send }) {
    Object.assign(this, { workflows, perform, command, recordOf });
    this.send = send || ((handle, text) => orca(['terminal', 'send', '--terminal', handle, '--text', text, '--enter']));
    this.starting = new Map(); // top run id -> the launch under way
    this.reading = new Set();
  }

  /** The run a workflow's orchestrator belongs to: the whole task for a piece, else the run itself. */
  topOf(run) {
    return (run.parent && this.workflows.runs.find((item) => item.id === run.parent.id)) || run;
  }
  familyOf(top) {
    return [top, ...this.workflows.piecesOf(top)];
  }
  stateOf(top) {
    top.orchestrator ??= {};
    top.orchestrator.key ??= randomBytes(6).toString('hex');
    top.orchestrator.chat ??= [];
    top.orchestrator.requests ??= [];
    return top.orchestrator;
  }
  agentOf(top) {
    const handle = top.agents?.[ROLE];
    return handle ? this.workflows.world().agents.find((agent) => agent.handle === handle) || null : null;
  }

  add(top, entry) {
    const state = this.stateOf(top);
    state.chat.push({ at: Date.now(), ...entry });
    state.chat = state.chat.slice(-CHAT_KEPT);
    this.workflows.save();
  }

  /** What the page shows of a run's orchestrator; null on a piece, whose task has it. */
  view(run) {
    if (run.parent && this.topOf(run) !== run) return null;
    const agent = this.agentOf(run);
    const { chat = [], requests = [], error = null } = run.orchestrator || {};
    return {
      chat: chat.slice(-CHAT_SHOWN),
      requests,
      error,
      starting: this.starting.has(run.id),
      agentId: agent?.id || null,
      state: agent ? (agent.wait || ['blocked', 'waiting'].includes(agent.state) ? 'needs-you' : agent.state === 'working' ? 'working' : 'idle') : 'asleep',
      tool: agent?.state === 'working' ? agent.tool : null,
    };
  }

  // ---- what agents are told ----

  /** Told to every agent of a step, ahead of its instructions. */
  noteFor(run, role) {
    const top = this.topOf(run);
    return `This workflow has an orchestrator agent. It knows the whole workflow, talks with the user and coordinates the agents of the steps.
- A message that starts with "From the orchestrator" comes from it. Follow it the way you would follow the user, then carry on with your step and report as your step asks.
- Tell it something the other agents or the user should know, or that is outside your step (a wrong assumption in the spec, a clash with another piece), with:
  ${this.shellCommand()} ${top.id} ask --run ${run.id} --from ${role} "<your message>"
  Do not wait for an answer; go on with your step. An answer arrives here as a message.
- When you cannot go on without an answer, end your turn with the "blocked" json block as usual. The orchestrator is told by itself.`;
  }

  shellCommand() {
    return /[^\w./-]/.test(this.command) ? `"${this.command}"` : this.command;
  }

  prompt(top, first) {
    const me = `${this.shellCommand()} ${top.id}.${this.stateOf(top).key}`;
    const list = (kind) => Object.entries(DO).filter(([, item]) => item.kind === kind).map(([name, item]) => `  ${name}: ${item.about}`).join('\n');
    const chat = this.stateOf(top).chat.slice(-12);
    return `You are the orchestrator of one development workflow in Quarterdeck, a dashboard that runs coding agents step by step: understand, build, self-test, manual test by the user, pull request, bug hunt and fixes, finish, merge. The dashboard moves the workflow from step to step and starts an agent for each step. You are the one agent the user talks to about the whole workflow: you know its state, tell its agents what to do, and get stuck ones going again.

You do not build. Do not edit files, commit, push or post anything, and do not do a step's work yourself: pass it to the agent of that step. You may read the repository, the worktrees and the pull requests.

Your command (run it in the shell; give longer text on standard input with <<'EOF'):
  ${me} status
      every run of this workflow: its step, its agents and what they do, what waits for the user, the latest history
  ${me} read <run> [role]
      the last report of a run's agent, in full
  ${me} message <run> [--to role] "<text>"
      send a message to the agent of the run's current step, or to another agent of it that is still open
  ${me} do <run> <action> ["<text>"]
      change the run's state
<run> is a run's id; "p2" means piece 2 of a split task, "." the task itself.

Actions you may take yourself when they help the work along:
${list('care')}
Actions that are the user's decisions. Take one only when the user asked for it in this conversation; otherwise say what you recommend. When you were not answering the user, the dashboard shows it to them as a request to accept:
${list('user')}
${list('always')} (always waits for the user's click)

How to work:
- Look at status before you answer or act; what you remember may be out of date.
- When the user says what an agent should do, write that agent clear instructions that stand on their own. It does not see this conversation.
- Messages come from the user, from agents of the steps and from the dashboard (a step is blocked or failed). For a blocked or failed step: find out why (status, read), then give its agent what it needs or take the fitting action. If it needs a decision from the user, say which one instead of guessing.
- Send a working agent a message only when it changes what it should do; each one costs it time.
- If the workflow has hidden acceptance tests, never tell the builder or fixer what is in them.
- End every turn with a short answer in plain words: what you found, what you did, what you need from the user. It is shown in the dashboard's chat. Do not wait or poll in a loop; you are written to when something happens.
${this.recordOf(top.id) ? `- The full record of a run (spec, plan, reports, transcripts) is in ${this.recordOf('<run>')}.` : ''}

The task, in the user's words:
"""
${top.task}
"""
${chat.length ? `\nAn earlier session of yours ended. The latest messages:\n${chat.map((entry) => `${this.nameOf(entry)}: ${line(entry.text, 600)}`).join('\n')}\n` : ''}
The workflow now:
${this.status(top)}

${first || 'Nothing is asked of you yet. Do not look around; answer in one sentence that you are ready.'}`;
  }

  nameOf(entry) {
    return entry.from === ROLE ? 'You' : entry.from === 'user' ? 'User' : entry.from === 'deck' ? 'Dashboard' : `${entry.from}${entry.run ? ` of ${entry.run}` : ''}`;
  }

  // ---- talking to it ----

  /** A message to a workflow's orchestrator. `from` is "user", "deck" (the dashboard) or the role of a step's agent. */
  async say({ id, text, from = 'user', about = null }) {
    const top = this.topOf(this.workflows.get(id));
    const body = String(text ?? '').trim().slice(0, 8000);
    if (!body) throw bad('Say something to the orchestrator first');
    if (ENDED.has(top.stage)) throw bad('This workflow has ended');
    const state = this.stateOf(top);
    const intro = from === 'user' ? 'From the user' : from === 'deck' ? 'From the dashboard' : `From the ${from} agent of run ${about || top.id}`;
    const message = `${intro}:\n\n${body}`;
    const entry = { from, text: body, ...(about && about !== top.id ? { run: about } : {}) };
    // A launch on its way: the message follows once its terminal is there.
    if (this.starting.has(top.id)) await this.starting.get(top.id).catch(() => null);
    this.reattach(top);
    if (this.agentOf(top)) {
      const before = { by: state.by, sentAt: state.sentAt };
      state.by = from;
      state.sentAt = Date.now();
      try {
        await this.send(top.agents[ROLE], message);
      } catch (error) {
        Object.assign(state, before);
        throw error;
      }
      state.sentAt = Date.now();
    } else {
      state.by = from;
      await this.start(top, message);
    }
    state.error = null;
    this.add(top, entry);
  }

  /** Starts its session, with the workflow's state and, when there is one, the message that woke it. */
  start(top, message = null) {
    const running = this.starting.get(top.id);
    if (running) return running;
    const launch = (async () => {
      const full = this.workflows.hooks.room?.();
      if (full) throw bad(full);
      const state = this.stateOf(top);
      const { worktrees } = this.workflows.world();
      const home = [top.home, top.worktree].find((item) => item && worktrees.some((worktree) => worktree.path === item.path));
      const selector = home?.selector || this.workflows.repo(top.project?.id).main.selector;
      const prompt = this.prompt(top, message); // before the launch: it reads the chat of the session it replaces
      await this.workflows.open(top, ROLE, selector, prompt);
      Object.assign(state, { startedAt: Date.now(), sentAt: Date.now(), readAt: 0, quiet: !message });
      this.workflows.note(top, 'The orchestrator started.');
      // Until Orca lists it, a second message would start a second one.
      for (let attempt = 0; attempt < 15 && !this.agentOf(top); attempt += 1) {
        if (attempt) await new Promise((resolve) => setTimeout(resolve, 1000));
        await this.workflows.refreshWorld();
      }
    })().finally(() => this.starting.delete(top.id));
    this.starting.set(top.id, launch);
    return launch;
  }

  /** Orca gives a reopened session a new terminal; find it again by its title in the same workspace. */
  reattach(top) {
    const session = top.sessions?.[ROLE];
    if (!top.agents?.[ROLE] || this.agentOf(top) || !session?.title || !session.cwd) return;
    const { agents, worktrees } = this.workflows.world();
    const place = worktrees.find((item) => item.path === session.cwd);
    const again = place && agents.find((agent) => agent.handle && agent.worktreeId === place.id && agent.title === session.title);
    if (!again) return;
    top.agents[ROLE] = again.handle;
    session.file = null;
  }

  /** Called on every tick: starts, reads, informs and closes the orchestrators. */
  async tick(now = Date.now()) {
    for (const top of this.workflows.runs.filter((run) => this.topOf(run) === run)) {
      const state = top.orchestrator;
      if (!state) continue;
      try {
        if (ENDED.has(top.stage)) {
          if (top.agents?.[ROLE]) {
            await this.workflows.close(top, ROLE);
            this.workflows.save();
          }
          continue;
        }
        this.reattach(top);
        // A new workflow's orchestrator starts with its worktree; before that, when it is written to.
        if (state.auto && !state.startedAt && !this.starting.has(top.id) && (top.home || top.worktree) && !this.workflows.hooks.room?.()) {
          state.by = 'deck';
          await this.start(top);
        }
        await this.readReply(top, now);
        await this.reportTrouble(top);
      } catch (error) {
        // Not tried over and over: the next message from the user starts it.
        state.auto = false;
        state.error = line(error.message);
        this.workflows.save();
        console.error(`orchestrator ${top.id}: ${error.message}`);
      }
    }
  }

  /** Puts what it said at the end of its turn into the chat. */
  async readReply(top, now = Date.now()) {
    const agent = this.agentOf(top);
    const state = top.orchestrator;
    const session = top.sessions?.[ROLE];
    if (!agent || !session || agent.wait || this.reading.has(top.id)) return;
    const claude = isClaude(top.options?.agent);
    let ended = null;
    if (agent.state === 'done') ended = now - agent.stateStartedAt >= SETTLE_MS ? agent.stateStartedAt : null;
    else if (agent.state === 'working' && claude && now - (state.sentAt || 0) > MISSED_STOP_MS) {
      // Orca can miss the end of a turn; the session file is the second opinion.
      session.file ||= lastMessageFromTranscript(session.cwd, session.marker, null, top.createdAt).file;
      const at = turnEndedAt(session.file);
      ended = at && now - at > MISSED_STOP_MS ? at : null;
    }
    if (!ended || ended <= (state.sentAt || 0) || ended <= (state.readAt || 0)) return;
    this.reading.add(top.id);
    try {
      let text;
      if (claude) {
        const found = lastMessageFromTranscript(session.cwd, session.marker, session.file, top.createdAt);
        session.file = found.file;
        text = found.text || agent.lastMessage; // Orca's shortened copy when the session file is not found
      } else text = (await lastMessageOf(agent, session)).text;
      state.readAt = Math.max(ended, state.sentAt || 0);
      // The "I am ready" of a session nobody wrote to yet is not news.
      if (text && !state.quiet) this.add(top, { from: ROLE, text: text.slice(0, 12_000) });
      state.quiet = false;
      this.workflows.save();
    } finally {
      this.reading.delete(top.id);
    }
  }

  /** A step that is blocked, stopped without a result or failed is handed to a running orchestrator, a few times at most. */
  async reportTrouble(top) {
    if (!this.agentOf(top)) return;
    const state = top.orchestrator;
    state.told ??= {};
    for (const run of this.familyOf(top)) {
      const told = (state.told[run.id] ??= { step: null, open: false, count: 0 });
      const trouble = run.stage === 'failed' || (run.stuck && !run.held);
      if (!trouble) {
        told.open = false;
        continue;
      }
      if (told.open) continue;
      told.open = true;
      const step = `${run.stage === 'failed' ? run.lastStage || 'failed' : run.stage}:${run.round || 0}`;
      if (told.step !== step) Object.assign(told, { step, count: 0 });
      told.count += 1;
      if (told.count > MAX_WAKES) {
        if (told.count === MAX_WAKES + 1) this.workflows.note(run, `The orchestrator was told ${MAX_WAKES} times about this step; it is left to you now.`);
        continue;
      }
      const what = run.stage === 'failed' ? `failed: ${line(run.error, 1500)}` : line(run.log?.at(-1)?.text, 1500) || 'stopped without a result';
      await this.say({ id: top.id, from: 'deck', about: run.id, text: `Run ${run.id} ("${run.title}") needs help at the "${TB_WORDS[step.split(':')[0]] || step.split(':')[0]}" step. ${what}` });
    }
  }

  // ---- the orchestrate command ----

  /** Answers one call of the command: text for the agent that ran it. */
  async run({ who, command, args = [], text = '', to = null, from = null, run: about = null }) {
    const [id, key] = String(who || '').split('.');
    const top = this.topOf(this.workflows.get(id));
    const state = this.stateOf(top);
    const body = String(text || '').trim();
    if (command === 'ask') {
      const run = about ? this.find(top, about) : top;
      const role = String(from || 'step').replace(/[^\w-]/g, '').slice(0, 30);
      // Not someone else's words: only the user's own messages open the user's decisions.
      if (!role || ['user', 'deck', ROLE].includes(role)) throw bad('Say which agent you are with --from, like --from builder');
      run.asks = (run.asks || 0) + 1;
      if (run.asks > MAX_ASKS) throw bad('Too many messages to the orchestrator from this run. Go on with your step, or end your turn with the "blocked" json block.');
      await this.say({ id: top.id, from: role, about: run.id, text: body });
      return 'Sent to the orchestrator. Go on with your step; an answer arrives as a message.';
    }
    if (key !== state.key) throw bad('Only the orchestrator of this workflow can do that. Agents of a step can use: ask');
    if (command === 'status') return this.status(top);
    if (command === 'read') return this.report(this.find(top, args[0]), args[1]);
    if (command === 'message') return this.message(this.find(top, args[0]), to, body);
    if (command === 'do') return this.act(top, this.find(top, args[0]), args[1], body);
    throw bad(`Unknown command "${command}". Use status, read, message or do.`);
  }

  /** A run of this workflow, by id, "p2" for piece 2, or "." for the task itself. */
  find(top, name) {
    const wanted = String(name || '.');
    const family = this.familyOf(top);
    const run = wanted === '.' ? top : family.find((item) => item.id === wanted || (item.parent && `p${item.parent.index}` === wanted));
    if (!run) throw bad(`No run "${wanted}" in this workflow. Its runs: ${family.map((item) => item.id).join(', ')}`);
    return run;
  }

  openAgents(run) {
    const { agents } = this.workflows.world();
    return Object.entries(run.agents || {})
      .filter(([role]) => role !== ROLE)
      .map(([role, handle]) => ({ role, agent: agents.find((item) => item.handle === handle) }))
      .filter((item) => item.agent);
  }

  async message(run, to, text) {
    if (!text) throw bad('Write the message after the run');
    const current = this.workflows.roleOf(run);
    const open = this.openAgents(run);
    const role = to || current;
    if (!open.some((item) => item.role === role)) {
      throw bad(`${role ? `The ${role} of ${run.id} is not open` : `${run.id} has no agent at work (${TB_WORDS[run.stage] || run.stage})`}. Open agents: ${open.map((item) => item.role).join(', ') || 'none'}.`);
    }
    if (run.held) throw bad(`${run.id} is stopped (${run.held.why}); resume it first`);
    if (role === current) await this.workflows.message({ id: run.id, text, from: ROLE });
    else {
      await this.send(run.agents[role], `From the orchestrator of this workflow:\n\n${text.slice(0, 4000)}`);
      this.workflows.note(run, `The orchestrator sent the ${role} a message: ${line(text, 160)}`);
    }
    return `Sent to the ${role} of ${run.id}.`;
  }

  async act(top, run, name, text) {
    const action = Object.hasOwn(DO, name || '') ? DO[name] : null;
    if (!action) throw bad(`Unknown action "${name || ''}". Actions: ${Object.keys(DO).join(', ')}`);
    if (NEEDS_TEXT.has(name) && !text) throw bad(`"${name}" needs text: ${action.about}`);
    const body = { id: run.id, ...(action.body ? action.body(text, run) : {}) };
    const state = this.stateOf(top);
    // Going on past a cost limit spends the user's money, so that is theirs to decide.
    const theirs = action.kind === 'user' || (name === 'resume' && run.held && !run.held.paused);
    if (action.kind === 'always' || (theirs && state.by !== 'user')) {
      if (!state.requests.some((item) => item.run === run.id && item.name === name)) {
        // The step it was asked at: by the time it is accepted, the run may have moved on.
        state.requests.push({ id: randomBytes(4).toString('hex'), run: run.id, title: run.title, name, type: action.type, body, text: line(text, 600), stage: run.stage, at: Date.now() });
        this.workflows.save();
      }
      return 'This is the user\'s decision, so it was not done. It is shown to them in the dashboard to accept or dismiss. Say in your answer why you suggest it.';
    }
    await this.perform(action.type, body);
    this.workflows.note(run, `The orchestrator did "${name}"${theirs ? ', as you asked' : ''}.`);
    return `Done: ${name} on ${run.id}. It is now at: ${TB_WORDS[run.stage] || run.stage}.`;
  }

  /** The user accepts or dismisses what the orchestrator asked for. */
  async decide({ id, request, accept }) {
    const top = this.topOf(this.workflows.get(id));
    const state = this.stateOf(top);
    const found = state.requests.find((item) => item.id === request);
    if (!found) throw bad('That request is no longer there');
    if (accept) {
      const run = this.workflows.get(found.run);
      if (run.stage !== found.stage) {
        state.requests = state.requests.filter((item) => item !== found);
        this.workflows.save();
        throw bad('The run has moved on since the orchestrator asked for this, so it was not done');
      }
      await this.perform(found.type, found.body);
    }
    // Filtered again after the wait: another request may have come in.
    state.requests = state.requests.filter((item) => item !== found);
    this.add(top, { from: 'deck', text: `You ${accept ? 'accepted' : 'dismissed'} "${found.name}" for ${found.title}.` });
  }

  /** The workflow in text: every run with its step, agents, what waits for the user and the latest history. */
  status(top, now = Date.now()) {
    const { agents } = this.workflows.world();
    const out = [`Workflow ${top.id}: ${top.title}${top.project?.name ? ` · project ${top.project.name}` : ''}${top.ticket ? ` · ${top.ticket.key}` : ''}`];
    for (const run of this.familyOf(top)) {
      const since = run.timeline?.at(-1)?.at;
      out.push(`\n${run.parent ? `Piece ${run.parent.index}, run ${run.id}: ${run.title}` : `Run ${run.id}`}`);
      out.push(`  step: ${run.stage === 'parent' ? 'split into pieces' : TB_WORDS[run.stage] || run.stage} (${run.stage})${since ? ` for ${minutes(since, now)}` : ''}${run.round ? ` · bug hunt round ${run.round}` : ''}`);
      if (run.held) out.push(`  stopped: ${run.held.why}`);
      if (run.stuck) out.push('  its agent stopped without finishing the step');
      if (run.error) out.push(`  error: ${line(run.error)}`);
      if (run.hold) out.push(`  waits: ${run.hold}`);
      if (run.queued?.reason) out.push(`  queued: ${run.queued.reason}`);
      const place = run.worktree || run.home;
      if (place) out.push(`  worktree: ${place.path} on ${place.branch}${run.stackOn ? `, stacked on piece ${run.stackOn.index}` : ''}`);
      if (run.pr?.url) out.push(`  pull request: ${run.pr.url}${run.pr.state ? ` (${run.pr.state})` : ''}${run.merge?.needs?.length ? `; needs: ${line(run.merge.needs.join(' '))}` : ''}`);
      if (run.stage === 'questions') (run.rounds?.at(-1)?.questions || []).forEach((question, index) => out.push(`  question ${index + 1} for the user: ${line(questionText(question), 500)}${question.options?.length ? ` [${question.options.map((option) => `${option.label}${option.recommended ? ' (recommended)' : ''}`).join(' | ')}]` : ''}`));
      if (run.stage === 'manual') out.push(`  manual tests ticked by the user: ${(run.checklist || []).filter((item) => item.done).length} of ${(run.checklist || []).length}`);
      if (run.stage === 'split') (run.split?.pieces || []).forEach((piece, index) => out.push(`  proposed piece ${index + 1}: ${line(piece.title)}${piece.after?.length ? ` (after ${piece.after.join(', ')})` : ''}`));
      for (const [role, handle] of Object.entries(run.agents || {}).filter(([name]) => name !== ROLE)) {
        const agent = agents.find((item) => item.handle === handle);
        const current = this.workflows.roleOf(run) === role ? ', current step' : '';
        out.push(`  agent ${role}${current}: ${agent ? `${agent.wait ? 'waits for a permission from the user' : agent.state}${agent.state === 'working' && agent.tool ? ` · ${agent.tool}` : ''} for ${minutes(agent.stateStartedAt, now)}${agent.lastMessage ? ` · said: ${line(agent.lastMessage, 240)}` : ''}` : 'not open in Orca'}`);
      }
      for (const entry of (run.log || []).slice(-4)) out.push(`  ${new Date(entry.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })} ${line(entry.text, 240)}`);
    }
    for (const item of top.orchestrator?.requests || []) out.push(`\nWaiting for the user to accept: ${item.name} on ${item.run}`);
    return out.join('\n');
  }

  /** What an agent of a run last reported, in full. */
  async report(run, role) {
    const sessions = Object.entries(run.sessions || {}).filter(([name]) => name !== ROLE);
    const name = role || this.workflows.roleOf(run) || sessions.at(-1)?.[0];
    const session = run.sessions?.[name];
    if (!session || name === ROLE) throw bad(`${run.id} has no ${name || 'agent'} yet. It has: ${sessions.map(([item]) => item).join(', ') || 'none'}`);
    let text = null;
    if (isClaude(run.options?.agent) && session.cwd) text = lastMessageFromTranscript(session.cwd, session.marker, session.file, run.createdAt).text;
    text ||= session.lastReport || this.openAgents(run).find((item) => item.role === name)?.agent.lastMessage;
    return text ? `The ${name} of ${run.id} last said:\n\n${text.slice(-20_000)}` : `The ${name} of ${run.id} has said nothing yet.`;
  }
}
