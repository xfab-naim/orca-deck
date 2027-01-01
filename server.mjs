#!/usr/bin/env node
// Quarterdeck: one local page showing the pull requests waiting on you and the
// agents Orca is running. Reads through the `orca` and `gh` CLIs. No dependencies.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join, normalize } from 'node:path';
import { HOME, ROOT, VERSION, config, saveConfig, shipped } from './lib/home.mjs';
import { run } from './lib/exec.mjs';
import { Projects } from './lib/projects.mjs';
import { closeSession, harnesses, launchArgs, orca, runnerFrom, skillPrompt, snapshot } from './lib/orca.mjs';
import { DeliveryState, LEVELS, TYPES, gate, isLooser, measures, policyOf, preview } from './lib/delivery.mjs';
import { Board } from './lib/board.mjs';
import { Pipeline } from './lib/pipeline.mjs';
import { GH, approve, changedPaths, latestReviewFindings, lookupPullRequest, myLatestReview, pullRequests, reviewsSince } from './lib/github.mjs';
import { Lifecycle } from './lib/lifecycle.mjs';
import { Workflows } from './lib/workflow.mjs';
import { Orchestrators, writeCommand } from './lib/orchestrator.mjs';
import { Records } from './lib/record.mjs';
import { DEFAULTS as LOOP_DEFAULTS, ReviewLoop } from './lib/review-loop.mjs';
import { explainPrompt, explainerPath, postExplainer, readExplainer, stampHead } from './lib/explain.mjs';
import { agentStats } from './lib/stats.mjs';
import { createSubtask, RANGES as JIRA_RANGES, tickets as jiraTickets } from './lib/jira.mjs';
import { ask as askAssistant, carryOut } from './lib/assistant.mjs';
import { safePictures, translate } from './lib/translate.mjs';
import { createSpeech } from './lib/speech.mjs';

const SETTINGS = config();
const PORT = Number(process.env.PORT || SETTINGS.port || 4517);
const HOST = '127.0.0.1';
// Extra hostnames the page may be reached under, for a private proxy such as `tailscale serve`.
const EXTRA_HOSTS = new Set([...(process.env.DECK_HOSTS || '').split(','), ...(SETTINGS.hosts || [])].map((name) => name.trim()).filter(Boolean));
const ORCA_POLL_MS = Number(process.env.ORCA_POLL_MS || 3000);
// Too many agents at once filled this machine's memory and hung Orca, so both are limited.
// The limits are read each time, so "quarterdeck config" takes effect without a restart.
// Dictation: read on each request, so `quarterdeck config speech off` needs no restart.
const speechOn = () => config().speech !== false;
const speech = createSpeech({ enabled: speechOn });
const maxAgents = () => Number(config().maxAgents || process.env.MAX_AGENTS || 6);
const maxMemoryPercent = () => Number(config().maxMemory || process.env.MAX_MEMORY_PERCENT || 75);

const AGENT_AT_WORK = ['setup', 'understand', 'build', 'selftest', 'pr', 'review', 'fix', 'finish', 'prfix'];

/** Refuses to put one more agent to work when the limit is reached. */
function needSlot() {
  // Counted: every review or fix started here that still runs, and every workflow run whose current step has an agent at work.
  const running = reviews.filter((review) => review.status === 'running').length + workflows.list().filter((run) => AGENT_AT_WORK.includes(run.stage)).length;
  const most = maxAgents();
  need(running < most, `${running} agents started from here are already at work, and the limit is ${most}. Wait for one to finish, or raise it with: quarterdeck config max-agents <number>`);
}

/** Refuses to start another agent when the limit is reached or the machine has no memory left for it. */
function needRoom() {
  needSlot();
  const used = slices.orca.stats?.host.memoryUsedPercent;
  need(!(used > maxMemoryPercent()), `Memory is ${Math.round(used)}% used. Starting another agent now risks freezing the machine; wait for running work to finish.`);
}
// Every request must carry this token, so no other web page can drive the CLIs.
const TOKEN = randomBytes(24).toString('hex');

const lifecycle = new Lifecycle(join(HOME, 'lifecycle.jsonl'));
const slices = {
  orca: { ok: false, error: null, at: 0, agents: [], worktrees: [], repos: [] },
  github: { ok: false, error: null, at: 0, viewer: null, prs: [] },
  jira: { ok: false, error: null, at: 0, tickets: [], range: 'week', site: null },
};
let jiraRange = 'week'; // which tickets the page last asked for
let installedAgents = [];
let harnessesAt = Date.now();

// Pull requests the user discarded. They stay hidden until restored.
const DISCARDED_FILE = join(HOME, 'discarded.json');
const discarded = new Set(existsSync(DISCARDED_FILE) ? JSON.parse(readFileSync(DISCARDED_FILE, 'utf8')) : []);
function saveDiscarded() {
  writeFileSync(DISCARDED_FILE, JSON.stringify([...discarded], null, 2));
  return { discarded: [...discarded] };
}

// Review sessions this server started. Each is closed once its review is on GitHub.
const REVIEWS_FILE = join(HOME, 'reviews.json');
let reviews = existsSync(REVIEWS_FILE) ? JSON.parse(readFileSync(REVIEWS_FILE, 'utf8')) : [];
const saveReviews = () => writeFileSync(REVIEWS_FILE, JSON.stringify(reviews, null, 2));
const REVIEW_CHECKS = 4; // how often to look for the posted review before leaving the session open
let settling = false;

const REVIEW_KEEP_MS = 10 * 60_000; // how long a finished review stays on its pull request row

/**
 * Follows each running review to its end. A posted review closes its session:
 * the Orca tab, and with it the Claude process. A session is closed only when its
 * agent has stopped and GitHub shows a review from the user newer than the launch.
 * Otherwise it is left open, because the agent stopped for another reason
 * (a question, an error) and needs a look. A dry run is always left open.
 */
async function settleReviews(agents) {
  if (settling || !reviews.length) return;
  settling = true;
  try {
    const end = (review, status) => {
      Object.assign(review, { status, endedAt: Date.now() });
      reviewLoop.ended(review, agents.find((item) => item.handle === review.handle)?.lastMessage || review.shell || '');
      // A posted review that found nothing may let the loop approve its pull request.
      if (status === 'posted') reviewLoop.reviewed(review).catch((error) => console.error(`Review loop: ${error.message}`));
      return review;
    };
    for (const review of reviews.filter((item) => item.status === 'running')) {
      const agent = agents.find((item) => item.handle === review.handle);
      if (!agent) {
        // Not listed yet right after launch. Later, an open terminal means the agent never started
        // (something in the shell took its command); no terminal means the user closed it.
        if (Date.now() - review.startedAt > 60_000) {
          const screen = await orca(['terminal', 'read', '--terminal', review.handle, '--limit', '15']).catch(() => null);
          const lines = (screen?.terminal?.tail || []).map((line) => String(line).trim()).filter(Boolean);
          if (lines.length) end(review, 'nostart').shell = lines.slice(-4).join('\n').slice(0, 600);
          else end(review, 'closed');
        }
        continue;
      }
      if (agent.state !== 'done' || agent.wait) {
        review.checks = 0;
        // A review that is on GitHub while its agent still shows as working (a background command
        // that hangs keeps it so, once for hours) is closed ten minutes after it was posted.
        if ((review.kind || 'review') === 'review' && !review.dryRun && agent.state === 'working' && Date.now() - review.startedAt > 20 * 60_000 && Date.now() - (review.postCheckAt || 0) > 5 * 60_000) {
          review.postCheckAt = Date.now();
          const posted = findPr(review.key)?.myReview || (await myLatestReview(review.key).catch(() => null));
          if (posted && Date.parse(posted.at) > review.startedAt && Date.now() - Date.parse(posted.at) > 10 * 60_000) {
            await closeSession(review.handle).catch((error) => console.error(`Could not close ${review.handle}: ${error.message}`));
            end(review, 'posted');
          }
        }
        continue;
      }
      // "Done" must be this run's own, and a fix is given time: GitHub takes a while to see a push.
      if (!(agent.stateStartedAt > review.startedAt)) continue;
      if (review.kind === 'fix' && Date.now() - (review.checkedAt || 0) < 30_000) continue;
      review.checkedAt = Date.now();
      if (review.kind === 'explain') {
        // Done when this run wrote the file; otherwise the session stays open for a look.
        const file = explainerPath(HOME, review.key);
        if (existsSync(file) && statSync(file).mtimeMs > review.startedAt) {
          stampHead(file, review.head);
          await closeSession(review.handle).catch((error) => console.error(`Could not close ${review.handle}: ${error.message}`));
          end(review, 'explained');
        } else if (++review.checks >= REVIEW_CHECKS) end(review, 'failed');
        continue;
      }
      if (review.dryRun) {
        end(review, 'finished');
        continue;
      }
      await refresh('github');
      if (review.kind === 'fix') {
        // Closed only when nothing it was asked to fix is left; otherwise the agent's report needs a read.
        const left = findPr(review.key)?.fix;
        if (left && !review.needs.some((need) => left[need])) {
          await closeSession(review.handle).catch((error) => console.error(`Could not close ${review.handle}: ${error.message}`));
          end(review, 'fixed');
        } else if (++review.checks >= REVIEW_CHECKS) {
          end(review, 'unfixed');
        }
        continue;
      }
      // A pull request that is not on the lists is asked about directly.
      const listed = findPr(review.key);
      const posted = listed ? listed.myReview : await myLatestReview(review.key).catch(() => null);
      if (posted && Date.parse(posted.at) > review.startedAt) {
        await closeSession(review.handle).catch((error) => console.error(`Could not close ${review.handle}: ${error.message}`));
        end(review, 'posted');
      } else if (++review.checks >= REVIEW_CHECKS) {
        // The loop queues a review that stopped without posting again, so its session is closed
        // here; its last message is kept in the loop's log. One asked for by hand stays open for a look.
        if (review.loop) await closeSession(review.handle).catch((error) => console.error(`Could not close ${review.handle}: ${error.message}`));
        end(review, 'stopped');
      }
    }
    reviews = reviews.filter((review) => review.status === 'running' || Date.now() - review.endedAt < REVIEW_KEEP_MS);
    saveReviews();
  } finally {
    settling = false;
  }
}

/** Each tracked review with what its agent is doing now, for the pull request rows. */
function reviewProgress() {
  return reviews.map((review) => {
    const agent = slices.orca.agents.find((item) => item.handle === review.handle);
    return {
      key: review.key,
      kind: review.kind || 'review',
      title: review.title || null,
      needs: review.needs || [],
      status: review.status,
      dryRun: review.dryRun,
      loop: !!review.loop,
      model: review.model || null,
      startedAt: review.startedAt,
      endedAt: review.endedAt || null,
      agentId: agent?.id || null,
      tool: agent?.state === 'working' ? agent.tool : null,
      message: agent?.lastMessage?.replace(/\s+/g, ' ').slice(0, 240) || null,
      children: agent?.children || [],
    };
  });
}

// ---- sources ---------------------------------------------------------------
// The page asks for each source on its own interval. Orca is also read in the
// background, so the agent timeline has no gaps while nobody is looking.

const READERS = {
  async orca() {
    const data = await snapshot();
    lifecycle.observe(data.agents);
    settleReviews(data.agents).catch((error) => console.error(error.message));
    data.harnesses = installedAgents;
    data.projects = workflows.projects(data);
    // Installed agents and their model names change rarely; look again every minute.
    if (Date.now() - harnessesAt > 60_000) {
      harnessesAt = Date.now();
      harnesses().then((list) => (installedAgents = list)).catch(() => {});
    }
    data.stats = await agentStats(data.agents, data.worktrees).catch((error) => (console.error(`stats: ${error.message}`), null));
    return data;
  },
  async github() {
    const data = await pullRequests();
    // The review history changes slowly and costs extra calls, so it is read every ten minutes at most.
    if (Date.now() - reviewHistory.at > 10 * 60_000) {
      reviewHistory.at = Date.now();
      // From the earlier of the month's start and 30 days ago: enough for this month and the 30-day average.
      const monthStart = new Date();
      monthStart.setDate(1);
      monthStart.setHours(0, 0, 0, 0);
      reviewsSince(Math.min(monthStart.getTime(), Date.now() - 30 * 86_400_000))
        .then((list) => (reviewHistory.list = list))
        .catch((error) => console.error(`review history: ${error.message}`));
    }
    return { ...data, reviewed: reviewHistory.list, explainers: explainersOf(data.prs || []) };
  },
  jira: () => jiraTickets(jiraRange),
};
/** The explainers of these pull requests, by key: { head, at }. A pasted-link pull request asks with pr.explainer. */
function explainersOf(prs) {
  const found = {};
  for (const pr of prs) {
    const explainer = readExplainer(HOME, pr.key);
    if (explainer) found[pr.key] = { head: explainer.head, at: explainer.at };
  }
  return found;
}
const inFlight = {};
const reviewHistory = { at: 0, list: null };

/** Reads one source into its slice. Concurrent callers share one read. */
function refresh(name) {
  inFlight[name] ??= (async () => {
    try {
      slices[name] = { ok: true, error: null, at: Date.now(), ...(await READERS[name]()) };
    } catch (error) {
      slices[name] = { ...slices[name], ok: false, error: error.message, at: Date.now() };
    } finally {
      delete inFlight[name];
    }
  })();
  return inFlight[name];
}

const projects = new Projects(join(HOME, 'projects.json'));
// Every run's step files and agent transcripts, kept after the run is removed (lib/record.mjs).
const records = new Records(join(HOME, 'runs'));
// The delivery pipeline's stop switch and escape tightening (lib/delivery.mjs).
const delivery = new DeliveryState(join(HOME, 'delivery.json'));
// The work board: typed notes tasks share (lib/board.mjs).
const board = new Board(join(HOME, 'board.json'));
const workflows = new Workflows(join(HOME, 'workflows.json'), () => slices.orca, () => refresh('orca'), {
  projects,
  delivery,
  board,
  record: records,
  // A piece of a split task starts only when the limits leave room for one more agent.
  room() {
    try {
      needRoom();
      return null;
    } catch (error) {
      return error.message;
    }
  },
  subtask: createSubtask,
  // A review or fix started from the dashboard on the same pull request goes first.
  prBusy(url) {
    const pr = slices.github.prs.find((item) => item.url === url);
    return pr && reviews.some((review) => review.key === pr.key && review.status === 'running') ? 'an agent started from the dashboard is working on this pull request' : null;
  },
});

// The delivery pipeline after the classifier: queue, limits, merge queue, hand-off, release, watch, revert.
const pipeline = new Pipeline({ workflows, delivery, board, projects, home: HOME });
workflows.hooks.pipeline = pipeline;

// One orchestrator agent per workflow: the user talks to it, and it steers the agents of the steps.
const orchestrators = new Orchestrators({
  workflows,
  perform: (type, body) => actions[type](body),
  command: writeCommand({ home: HOME, root: ROOT, port: PORT }),
  recordOf: (id) => join(HOME, 'runs', id),
});
workflows.hooks.orchestrator = orchestrators;

/**
 * Saves settings, holding back what makes them looser: that waits for a second admin. scope: "org" or a
 * project's remote. Returns what was saved and what waits.
 */
function saveDelivery(scope, before, after, by, apply) {
  if (!isLooser(before, after)) return { saved: apply(after), pending: null };
  const kept = { ...after, autonomyLevel: before.autonomyLevel, laneOverrides: before.laneOverrides, rules: before.rules };
  if (scope !== 'org') kept.pipeline = { ...(after.pipeline || {}), autoMerge: !!before.pipeline?.autoMerge, skipGates: !!before.pipeline?.skipGates };
  const saved = apply(kept);
  return { saved, pending: delivery.propose(scope, after, by) };
}

// ---- actions ---------------------------------------------------------------

function need(value, message) {
  if (!value) throw Object.assign(new Error(message), { status: 400 });
  return value;
}
const findWorktree = (id) => slices.orca.worktrees.find((worktree) => worktree.id === id);
const findPr = (key) => slices.github.prs.find((pr) => pr.key === key);
/** A pull request from the lists, or any other one asked for by "owner/repo#number". */
async function prFor(key) {
  const pr = findPr(key) || (await lookupPullRequest(key));
  need(!pr.state || pr.state === 'OPEN', `#${pr.number} is ${String(pr.state).toLowerCase()}, so there is nothing to review`);
  return pr;
}

/** Orca's agents, each with what started it here (a workflow step, a review, a fix), for the assistant. */
function agentsWithOwners() {
  const owners = new Map();
  for (const run of workflows.list()) {
    for (const [role, handle] of Object.entries(run.agents || {})) owners.set(handle, `${role} of workflow run ${run.id}${workflows.roleOf(run) === role ? ' (its current step)' : ''}`);
  }
  for (const review of reviews.filter((item) => item.status === 'running')) owners.set(review.handle, `${review.kind === 'fix' ? 'fix' : review.dryRun ? 'dry-run review' : 'review'} of ${review.key}${review.loop ? ', started by the review loop' : ''}`);
  return slices.orca.agents.map((agent) => (agent.handle && owners.has(agent.handle) ? { ...agent, owner: owners.get(agent.handle) } : agent));
}

const actions = {
  /** Shows an agent in the Orca app. */
  async 'agent.focus'({ id }) {
    const agent = need(slices.orca.agents.find((item) => item.id === id), 'Unknown agent');
    if (agent.handle) return orca(['terminal', 'switch', '--terminal', agent.handle]);
    const worktree = need(findWorktree(agent.worktreeId), 'Agent has no open workspace');
    return orca(['worktree', 'activate', '--worktree', worktree.selector]);
  },
  async 'pr.approve'({ key, body }) {
    const pr = need(findPr(key), 'Unknown pull request');
    return approve(pr.repo, pr.number, typeof body === 'string' ? body.trim() : '');
  },
  'workflow.start': ({ task, askBeforePr, skipManual, approvePlan, skipPermissions, runner, project, priority, autonomyLevel }) => (needRoom(), workflows.start({ task, askBeforePr, skipManual, approvePlan, skipPermissions, project, priority, autonomyLevel, runner: runnerFrom(runner, installedAgents) })),
  /**
   * The real host behind each SSH host alias, chosen on the Projects page: { alias: host }. An empty
   * host goes back to what ~/.ssh/config says. Orca's projects are read again at once.
   */
  async 'gitHosts.save'({ hosts }) {
    const next = {};
    for (const [alias, host] of Object.entries(hosts || {})) {
      const a = String(alias).trim().toLowerCase();
      const h = String(host || '').trim().toLowerCase();
      need(/^[\w.-]+$/.test(a), `Not a host alias: ${alias}`);
      if (h) next[a] = (need(/^[\w.-]+$/.test(h), `Not a host name: ${host}`), h);
    }
    saveConfig({ gitHosts: next });
    await refresh('orca');
    return { gitHosts: next };
  },
  /** Saves what the user set for a project (by its GitHub remote); the workflow's agents read it at every step. */
  'project.save'({ remote, settings, by }) {
    need(workflows.projects(slices.orca).some((item) => item.remote === remote), 'Orca has no project with that remote');
    // Looser pipeline settings wait for a second admin; the rest is saved at once.
    const { saved, pending } = saveDelivery(remote, projects.get(remote), settings, by || slices.github.viewer, (value) => projects.set(remote, value));
    slices.orca.projects = workflows.projects(slices.orca);
    return pending ? { ...saved, pending: true } : saved;
  },
  'project.forget'({ remote }) {
    projects.remove(remote);
    slices.orca.projects = workflows.projects(slices.orca);
  },
  /** A workflow run of its own for one Jira ticket: the ticket's text is the task. */
  'workflow.startFromTicket'({ key, askBeforePr, skipManual, approvePlan, skipPermissions, runner, project, priority, autonomyLevel }) {
    const ticket = need(slices.jira.tickets.find((item) => item.key === key), 'Unknown ticket; refresh the Jira list');
    need(!workflows.list().some((run) => run.ticket?.key === key && !['done', 'cancelled', 'failed'].includes(run.stage)), `A workflow for ${key} is already running`);
    needRoom();
    const task = [
      `Jira ticket ${ticket.key}: ${ticket.title}`,
      `${ticket.url}`,
      `Type: ${ticket.type}${ticket.priority ? ` · Priority: ${ticket.priority}` : ''}${ticket.parent ? ` · Part of ${ticket.parent.key}${ticket.parent.title ? ` (${ticket.parent.title})` : ''}` : ''}`,
      '',
      ticket.description || '(The ticket has no description.)',
      '',
      `Put the ticket key ${ticket.key} in the pull request title.`,
    ].join('\n');
    return workflows.start({ task, askBeforePr, skipManual, approvePlan, skipPermissions, project, priority, autonomyLevel, runner: runnerFrom(runner, installedAgents), title: `${ticket.key} ${ticket.title}`, ticket: { key: ticket.key, url: ticket.url } });
  },
  // These put a waiting run's agent back to work, so they need a free place too.
  'workflow.answer': (body) => (needSlot(), workflows.answer(body)),
  'workflow.planApprove': (body) => (needSlot(), workflows.planApprove(body)),
  'workflow.planChange': (body) => (needSlot(), workflows.planChange(body)),
  'workflow.reconsider': (body) => (needSlot(), workflows.reconsider(body)),
  'workflow.check'(body) {
    const run = workflows.list().find((each) => each.id === body.id);
    // Without the "ask me" option the last tick starts the pull request step.
    if (body.done && run?.stage === 'manual' && !run.options?.askBeforePr && run.checklist?.every((item, index) => item.done || index === body.index)) needSlot();
    return workflows.check(body);
  },
  'workflow.createPr': (body) => (needSlot(), workflows.createPr({ id: body.id })),
  'workflow.retry': (body) => (needSlot(), workflows.retry(body)),
  'workflow.skipManual': (body) => (needSlot(), workflows.createPr({ id: body.id, skip: true })),
  'workflow.reportProblem': (body) => (needSlot(), workflows.reportProblem(body)),
  'workflow.rewriteTests': (body) => (needSlot(), workflows.rewriteTests(body)),
  'workflow.nudge': (body) => workflows.nudge(body),
  'workflow.message': (body) => workflows.message(body),
  'workflow.checkMerge': (body) => workflows.checkMerge(body),
  /** Types a message into an agent's terminal and presses Enter. A workflow step's agent goes through its run, so the run keeps track. */
  async 'agent.message'({ id, text }) {
    const agent = need(slices.orca.agents.find((item) => item.id === id), 'Unknown agent');
    const body = need(String(text ?? '').trim().slice(0, 4000), 'Say what to tell the agent');
    const conducted = workflows.list().find((each) => each.agents.orchestrator && each.agents.orchestrator === agent.handle);
    if (conducted) return orchestrators.say({ id: conducted.id, text: body });
    const run = workflows.list().find((each) => each.agents[workflows.roleOf(each)] && each.agents[workflows.roleOf(each)] === agent.handle);
    if (run) return workflows.message({ id: run.id, text: body });
    need(agent.handle, 'That agent has no terminal to send to');
    return orca(['terminal', 'send', '--terminal', agent.handle, '--text', body, '--enter']);
  },
  'workflow.moreTime': (body) => workflows.moreTime(body),
  'workflow.resend': (body) => workflows.resend(body),
  'workflow.askStatus': (body) => workflows.askStatus(body),
  'workflow.restart': (body) => workflows.restart(body),
  'workflow.replace': (body) => workflows.replace(body),
  'workflow.pause': (body) => workflows.pause(body),
  /** The user writes to a workflow's orchestrator; it is started when it is not running. */
  'orchestrator.say': ({ id, text }) => orchestrators.say({ id, text }),
  'orchestrator.decide': ({ id, request, accept }) => orchestrators.decide({ id, request, accept: accept === true }),
  /** Shows a worktree in the Orca app. */
  'worktree.open'({ id }) {
    const worktree = need(findWorktree(id), 'Orca no longer has that worktree');
    return orca(['worktree', 'activate', '--worktree', worktree.selector]);
  },
  'workflow.split': (body) => workflows.splitApprove(body).then((run) => ({ id: run.id })),
  'workflow.keepWhole': (body) => (needSlot(), workflows.splitDecline(body)),
  'workflow.startPiece': (body) => workflows.startPiece(body),
  'workflow.cancel': async (body) => {
    await workflows.cancel(body);
    board.endTask(body.id);
  },
  'workflow.resume': (body) => workflows.resume(body),
  'workflow.changeSpec': (body) => workflows.changeSpec(body),
  'workflow.remove': (body) => workflows.remove(body),
  // The delivery pipeline, report only: what the classifier decided, the measures, the stop switch.
  'delivery.status'() {
    const runs = workflows.list();
    const remotes = [...new Set(runs.map((run) => run.project?.remote).filter(Boolean))];
    return {
      ...delivery.status(),
      levels: LEVELS,
      types: TYPES,
      overall: measures(runs),
      projects: remotes.map((remote) => ({ remote, measures: measures(runs.filter((run) => run.project?.remote === remote)) })),
      escapes: runs.filter((run) => run.delivery?.escape).map((run) => ({ id: run.id, title: run.title, pr: run.pr?.url || null, at: run.delivery.escape.at, note: run.delivery.escape.note, lane: run.delivery.result?.lane })),
      spotChecks: runs.filter((run) => run.delivery?.spotCheck && !run.delivery.spotChecked && !run.delivery.escape).map((run) => ({ id: run.id, title: run.title, pr: run.pr?.url || null })),
      queued: runs.filter((run) => run.stage === 'queued').map((run) => ({ id: run.id, title: run.title, priority: run.priority || run.kind || null, reason: run.queued?.reason, at: run.queued?.at })),
      held: runs.filter((run) => run.held).map((run) => ({ id: run.id, title: run.title, why: run.held.why })),
      merging: runs.filter((run) => run.delivery?.merge && run.stage === 'merge').map((run) => ({ id: run.id, title: run.title, pr: run.pr?.url, ...run.delivery.merge })),
      releases: runs.filter((run) => run.release && (run.stage === 'release' || Date.now() - (run.release.at || 0) < 14 * 86_400_000)).map((run) => ({ id: run.id, title: run.title, pr: run.pr?.url, ...run.release })),
      board: board.list(),
      gates: remotes.map((remote) => {
        const own = runs.filter((run) => run.project?.remote === remote);
        const skip = !!projects.get(remote).pipeline?.skipGates;
        return { remote, enabled: !!projects.get(remote).pipeline?.enabled, autoMerge: !!projects.get(remote).pipeline?.autoMerge, auto: gate(own, 'auto', skip), proof: gate(own, 'proof', skip), month: pipeline.monthCost(remote), monthLimit: projects.get(remote).pipeline?.costLimitMonth || null };
      }),
      cost: (() => {
        const merged = runs.filter((run) => run.pr?.state === 'MERGED');
        const total = merged.reduce((sum, run) => sum + pipeline.costOf(run), 0);
        return { perMerged: merged.length ? total / merged.length : null, merged: merged.length };
      })(),
      collisions: runs.filter((run) => (run.log || []).some((entry) => /^Queued: another task is editing the same files/.test(entry.text))).length,
    };
  },
  /** The organisation's settings, the default for every project. Looser ones wait for a second admin. */
  'delivery.org'({ settings, by }) {
    return saveDelivery('org', delivery.org, settings || {}, by || slices.github.viewer, (value) => delivery.setOrg(value));
  },
  /** A second admin approves looser settings someone else proposed. */
  'delivery.approve'({ id, approver }) {
    const change = delivery.approve(id, approver);
    if (change.scope === 'org') delivery.setOrg(change.settings);
    else {
      projects.set(change.scope, change.settings);
      slices.orca.projects = workflows.projects(slices.orca);
    }
    return delivery.status();
  },
  'delivery.reject'({ id }) {
    delivery.reject(id);
    return delivery.status();
  },
  'delivery.noteConfirm': ({ id }) => board.confirm(id),
  'delivery.noteClose': ({ id }) => board.close(id),
  /** A person reverts a merged change (and what depends on it) with revert pull requests. */
  async 'delivery.revert'({ id, why }) {
    const run = need(workflows.list().find((item) => item.id === id), 'Unknown workflow run');
    need(run.pr?.state === 'MERGED', 'Only a merged change can be reverted');
    await pipeline.revert(workflows.get(id), typeof why === 'string' && why.trim() ? why.trim().slice(0, 300) : 'reverted by a person');
    return workflows.get(id).release?.revert || null;
  },
  /** A cancelled request: its open pieces stop and its merged pieces are reverted. */
  async 'delivery.cleanup'({ id }) {
    const run = workflows.get(id);
    need(run.stage === 'parent' || workflows.piecesOf(run).length, 'Only a split request has pieces to clean up');
    const reverted = await pipeline.cleanUp(run);
    await workflows.cancel({ id }).catch(() => null);
    return { reverted };
  },
  'delivery.stop'({ stopped, why }) {
    delivery.setStopped(!!stopped, typeof why === 'string' ? why.trim().slice(0, 300) : '');
    return delivery.status();
  },
  'delivery.escape': (body) => workflows.markEscape(body),
  'delivery.spotChecked': (body) => workflows.markSpotChecked(body),
  /** Moves a type of change back to its setting after escapes made it stricter. Only a person does this. */
  'delivery.untighten'({ remote, type }) {
    const now = { ...delivery.tightened(remote) };
    need(now[type], 'That type of change was not made stricter');
    delete now[type];
    delivery.setTightened(remote, now);
    delivery.note(`${remote}: ${type} moved back to its setting by a person`);
    return delivery.status();
  },
  /** What other settings would have decided for the project's past changes, before they are saved. */
  'delivery.preview'({ remote, settings }) {
    const runs = workflows.list().filter((run) => run.project?.remote === remote);
    const tightened = delivery.tightened(remote);
    return preview(runs, policyOf(projects.get(remote), { tightened }), policyOf({ ...projects.get(remote), ...settings }, { tightened }));
  },
  // The record of a run: its step files, also for runs removed from the list.
  'record.list': () => records.list(),
  'record.files': ({ id }) => records.files(id),
  'record.read': ({ id, path }) => {
    const { file, ...found } = records.read(id, path);
    return found;
  },
  async 'pr.discard'({ key }) {
    discarded.add(need(findPr(key), 'Unknown pull request').key);
    return saveDiscarded();
  },
  async 'pr.restore'({ key }) {
    need(discarded.delete(key), 'That pull request is not discarded');
    return saveDiscarded();
  },
  /** Starts an Orca agent that runs the /review-pr skill on the pull request. */
  // While the review loop is on, a review or fix asked for here joins its queue, at the front.
  async 'pr.review'({ key, dryRun, runner }) {
    if (!reviewLoop.settings.enabled) return startReview({ key, dryRun, runner });
    need(!reviews.some((review) => review.key === key && review.status === 'running'), 'A review of this pull request is already running');
    const pr = await prFor(key);
    reviewPlan(pr, !!dryRun); // refuses now, not later, when no workspace has the skill
    return { queued: reviewLoop.enqueue({ kind: 'review', pr, runner: runnerFrom(runner, installedAgents), dryRun }) };
  },
  'reviewLoop.save'({ settings = {} }) {
    if (settings.agent) runnerFrom({ agent: settings.agent }, installedAgents);
    return reviewLoop.configure(settings);
  },
  'reviewLoop.runNow': () => reviewLoop.runNow(),
  'reviewLoop.drop': (body) => reviewLoop.drop(body),
  /** Starts an agent on the pull request's own branch that runs /fix-pr for whatever is wrong with it. */
  'pr.fix'({ key, runner }) {
    if (!reviewLoop.settings.enabled) return startFix({ key, runner });
    need(!reviews.some((review) => review.key === key && review.status === 'running'), 'An agent is already working on this pull request');
    const pr = need(findPr(key), 'Unknown pull request');
    need(pr.role === 'author', 'Only your own pull requests can be fixed from here');
    const needs = FIX_FLAGS.filter((flag) => pr.fix[flag]);
    need(needs.length, 'Nothing to fix on this pull request');
    return { queued: reviewLoop.enqueue({ kind: 'fix', pr, needs, runner: runnerFrom(runner, installedAgents) }) };
  },
  /** Starts an agent in the pull request's worktree that writes its explainer. */
  async 'pr.explain'({ key, runner }) {
    if (!reviewLoop.settings.enabled) return startExplain({ key, runner });
    need(!reviews.some((review) => review.key === key && review.status === 'running'), 'An agent is already working on this pull request');
    const pr = await prFor(key);
    return { queued: reviewLoop.enqueue({ kind: 'explain', pr, runner: runnerFrom(runner, installedAgents) }) };
  },
  /** The explainer of a pull request, and whether the pull request has moved on since. */
  async 'pr.explainer'({ key }) {
    const explainer = need(readExplainer(HOME, key), 'This pull request has no explainer yet');
    const pr = findPr(key) || (await lookupPullRequest(key));
    return { ...explainer, title: pr.title, stale: explainer.head !== pr.head };
  },
  'pr.explainPost': ({ key, confirm }) => postExplainer({ key, confirm, home: HOME, gh: (args) => run(GH, args) }),
};

const FIX_FLAGS = ['conflicts', 'comments', 'ci']; // the order /fix-pr works in

/** Starts an Orca agent that runs /review-pr on a pull request. `loop` marks one the review loop started. */
async function startReview({ key, dryRun, runner, loop = false }) {
  need(!reviews.some((review) => review.key === key && review.status === 'running'), 'A review of this pull request is already running');
  const pr = await prFor(key);
  const plan = reviewPlan(pr, !!dryRun);
  needRoom();
  const chosen = runnerFrom(runner, installedAgents);
  if (!existsSync(join(homedir(), SKILL))) need(chosen.agent.startsWith('claude'), 'Only Claude can use a review-pr skill that lives in a project; restart Quarterdeck to install the skill for every agent.');
  // A terminal agent, so there is a tab that can be closed when the review is done.
  const startedAt = Date.now();
  const result = await orca(launchArgs(chosen, plan.worktree.selector, skillPrompt(chosen, 'review-pr', plan.prompt.replace(/^\/review-pr /, ''))));
  if (result.outcome?.handle) {
    reviews = reviews.filter((review) => review.key !== key);
    reviews.push({ key, title: pr.title, handle: result.outcome.handle, startedAt, checks: 0, dryRun: !!dryRun, status: 'running', ...(loop ? { loop: true, model: chosen.model } : {}) });
    saveReviews();
  }
  return result;
}

/**
 * Starts an agent on the pull request's own branch that runs /fix-pr. `needs` limits what it fixes;
 * `loop` marks one the review loop started.
 */
async function startFix({ key, runner, needs: only, loop = false }) {
  need(!reviews.some((review) => review.key === key && review.status === 'running'), 'An agent is already working on this pull request');
  const pr = need(findPr(key), 'Unknown pull request');
  need(pr.role === 'author', 'Only your own pull requests can be fixed from here');
  const needs = FIX_FLAGS.filter((flag) => pr.fix[flag] && (!only || only.includes(flag)));
  need(needs.length, 'Nothing to fix on this pull request');
  needRoom();
  installFixSkill();
  const chosen = runnerFrom(runner, installedAgents);
  const worktree = await workspaceFor(pr);
  const startedAt = Date.now();
  const result = await orca(launchArgs(chosen, worktree.selector, skillPrompt(chosen, 'fix-pr', `${pr.url} ${needs.map((flag) => `--${flag}`).join(' ')}`)));
  if (result.outcome?.handle) {
    reviews = reviews.filter((review) => review.key !== key);
    reviews.push({ key, title: pr.title, kind: 'fix', needs, handle: result.outcome.handle, startedAt, checks: 0, dryRun: false, status: 'running', ...(loop ? { loop: true, model: chosen.model } : {}) });
    saveReviews();
  }
  return { ...result, worktree: worktree.name };
}

/** Starts an agent in the pull request's worktree that writes its explainer. `loop` marks one the review loop started. */
async function startExplain({ key, runner, loop = false }) {
  need(!reviews.some((review) => review.key === key && review.status === 'running'), 'An agent is already working on this pull request');
  const pr = await prFor(key);
  needRoom();
  const chosen = runnerFrom(runner, installedAgents);
  const worktree = await workspaceFor(pr, { name: 'explain', comment: `Explain pull request #${pr.number}` });
  const file = explainerPath(HOME, key);
  mkdirSync(dirname(file), { recursive: true });
  const startedAt = Date.now();
  const result = await orca(launchArgs(chosen, worktree.selector, explainPrompt(pr, file)));
  if (result.outcome?.handle) {
    reviews = reviews.filter((review) => review.key !== key);
    reviews.push({ key, title: pr.title, kind: 'explain', head: pr.head, handle: result.outcome.handle, startedAt, checks: 0, dryRun: false, status: 'running', ...(loop ? { loop: true, model: chosen.model } : {}) });
    saveReviews();
  }
  return { ...result, worktree: worktree.name };
}

/** Orca worktrees that hold a pull request: linked to it, or on its branch in its repository. */
function worktreesOf(pr) {
  const repoIds = new Set(slices.orca.repos.filter((repo) => repo.remote === `github.com/${pr.repo}`).map((repo) => repo.id));
  return slices.orca.worktrees.filter((worktree) => repoIds.has(worktree.repoId) && (worktree.pr?.number === pr.number || (pr.branch && worktree.branch === pr.branch)));
}

/**
 * Why a session counts as active in a pull request's worktree, or null. Active means an agent
 * there is working, waiting on someone or blocked; a finished agent left open does not count.
 */
function activeSessionOn(pr) {
  const ids = new Set(worktreesOf(pr).map((worktree) => worktree.id));
  if (!ids.size) return null;
  const busy = slices.orca.agents.find((agent) => ids.has(agent.worktreeId) && !agent.isSubagent && (agent.state !== 'done' || agent.wait));
  if (!busy) return null;
  const where = slices.orca.worktrees.find((worktree) => worktree.id === busy.worktreeId)?.name || 'its worktree';
  return `a session is active in ${where} (${busy.state === 'working' ? 'working' : 'waiting'})`;
}

// The review loop: off until switched on from the page. Its reviews are ordinary reviews,
// so they show on their pull requests, close themselves, and count toward every limit.
const reviewLoop = new ReviewLoop(join(HOME, 'review-loop.json'), {
  async pullRequests() {
    // Orca too: whether a worktree has an active session must be known now, not guessed.
    await Promise.all([refresh('github'), refresh('orca')]);
    if (!slices.github.ok) throw new Error(slices.github.error || 'GitHub could not be read');
    if (!slices.orca.ok) throw new Error(slices.orca.error || 'Orca could not be read, so active sessions are unknown');
    return { prs: slices.github.prs, discarded };
  },
  running() {
    const busy = reviews.filter((review) => review.status === 'running');
    // Every review and fix agent started from here is in the pool, the loop's and the ones asked for by hand.
    return { keys: new Set(busy.map((review) => review.key)), mine: busy.length };
  },
  start: ({ kind, manual, ...choice }) => (kind === 'fix' ? startFix({ ...choice, loop: !manual }) : kind === 'explain' ? startExplain({ ...choice, loop: !manual }) : startReview({ ...choice, loop: !manual })),
  // A pull request a task workflow is seeing through to its merge is fixed by that workflow, not the loop.
  activeOn: (pr) => (workflows.list().some((run) => ['merge', 'prfix'].includes(run.stage) && run.pr?.url === pr.url) ? 'a task workflow is seeing it through to its merge' : activeSessionOn(pr)),
  lookup: (key) => findPr(key) || null,
  discarded: () => discarded,
  findings: ({ key }) => latestReviewFindings(key),
  paths: (pr) => changedPaths(pr.repo, pr.number, pr.files),
  async approve(pr, body) {
    if (delivery.stopped) throw new Error('all automatic merging and approving is stopped on the Pipeline page');
    await approve(pr.repo, pr.number, body);
    await refresh('github');
  },
});

/** Copies this project's fix-pr skill into ~/.claude/skills, where Claude Code loads it in any checkout. */
function installFixSkill() {
  installSkill('fix-pr', ['SKILL.md'], true);
}

/**
 * Copies a skill shipped with Quarterdeck into ~/.claude/skills. `own` skills are
 * kept up to date; the others are only added when missing, so a copy the user
 * already has (or has changed) is never replaced.
 */
function installSkill(name, files, own) {
  const folder = join(homedir(), '.claude', 'skills', name);
  if (!own && existsSync(folder)) return;
  for (const file of files) {
    const body = shipped(`skills/${name}/${file}`);
    const target = join(folder, file);
    if (existsSync(target) && readFileSync(target).equals(body)) continue;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
  }
}

/** The skills the workflow and review agents are told to use. */
function installSkills() {
  try {
    installSkill('fix-pr', ['SKILL.md'], true);
    installSkill('review-pr', ['SKILL.md', 'scripts/post_review.py'], false);
    // This repository's copy of the coding guidelines; /fix-pr reads it from there. Workflow agents get the text in their prompt.
    installSkill('karpathy-guidelines', ['SKILL.md'], true);
  } catch (error) {
    console.error(`skills: ${error.message}`);
  }
}

/**
 * The Orca workspace on the pull request's branch; one is created when there is none.
 * `label` names a created one: its name prefix and comment (a fix's by default).
 */
/** Says which remotes Orca does have, so a remote that didn't match (an SSH alias, say) is easy to spot. */
function noProject(repo) {
  const remotes = [...new Set(slices.orca.repos.map((item) => item.remote).filter(Boolean))];
  return `Orca has no project for ${repo}. ${remotes.length ? `The remotes Orca has: ${remotes.join(', ')}.` : 'Orca lists no projects.'} A remote with an SSH host alias (git@github-work:…) is matched through ssh -G, or set its host under Projects → Git hosts.`;
}

async function workspaceFor(pr, label = { name: 'fix', comment: `Fix pull request #${pr.number}` }) {
  const repo = need(slices.orca.repos.find((item) => item.remote === `github.com/${pr.repo}`), noProject(pr.repo));
  const onBranch = () => slices.orca.worktrees.find((item) => item.repoId === repo.id && (item.branch || '').replace('refs/heads/', '') === pr.branch);
  if (onBranch()) return onBranch();
  const fetched = await run('git', ['-C', repo.path, 'fetch', 'origin', pr.branch], { timeout: 120_000 });
  need(fetched.ok, `git fetch failed: ${fetched.stderr.trim().split('\n')[0]}`);
  const name = `${label.name}-${pr.number}-${pr.branch.replace(/[^a-zA-Z0-9]+/g, '-').slice(0, 40)}`;
  await orca(['worktree', 'create', '--name', name, '--repo', `id:${repo.id}`, '--base-branch', `origin/${pr.branch}`, '--branch', pr.branch, '--pr', String(pr.number), '--no-parent', '--comment', label.comment]);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await refresh('orca');
    const worktree = onBranch() || slices.orca.worktrees.find((item) => item.repoId === repo.id && item.name === name);
    if (worktree) return worktree;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw new Error('The worktree was created but Orca does not list it');
}

const SKILL = join('.claude', 'skills', 'review-pr', 'SKILL.md');

/**
 * Works out how a pull request gets reviewed: the /review-pr prompt, and a
 * workspace that has the skill. A project skill only loads in its own checkout,
 * so the agent must start there; a skill in ~/.claude loads anywhere.
 */
function reviewPlan(pr, dryRun) {
  const repoIds = new Set(slices.orca.repos.filter((repo) => repo.remote === `github.com/${pr.repo}`).map((repo) => repo.id));
  const everywhere = existsSync(join(homedir(), SKILL));
  const candidates = slices.orca.worktrees
    .filter((worktree) => everywhere || existsSync(join(worktree.path, SKILL)))
    // Best first: a checkout of the pull request's own repo, then a main checkout.
    .sort((a, b) => repoIds.has(b.repoId) - repoIds.has(a.repoId) || b.isMain - a.isMain);
  const worktree = need(candidates[0], 'No Orca workspace has the review-pr skill (.claude/skills/review-pr). Add it to a project or to ~/.claude/skills.');
  const prompt = `/review-pr ${pr.url} --repo ${pr.repo}${dryRun ? ' --dry-run' : ''}`;
  return { prompt, worktree, sameRepo: repoIds.has(worktree.repoId) };
}

// ---- http ------------------------------------------------------------------

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

async function readJson(req, limit = 1_000_000) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > limit) throw Object.assign(new Error('Body too large'), { status: 413 });
  }
  return raw ? JSON.parse(raw) : {};
}

async function api(req, res, url) {
  if (req.headers['x-deck-token'] !== TOKEN) return send(res, 403, { error: 'Bad or missing token. Reload the page.' });
  if (req.method !== 'POST') return send(res, 405, { error: 'Use POST' });
  const body = await readJson(req, url.pathname === '/api/attach' ? 20_000_000 : url.pathname === '/api/speech' ? 1_500_000 : undefined);

  if (url.pathname === '/api/refresh') {
    // `eventsFrom` is how many timeline events the page already has, so only new ones are sent.
    const name = need(Object.hasOwn(READERS, body.source) && body.source, `Unknown source: ${body.source}`);
    if (name === 'jira' && Object.hasOwn(JIRA_RANGES, body.range)) jiraRange = body.range;
    await refresh(name);
    const reply = { [name]: slices[name] };
    if (name === 'orca') reply.events = lifecycle.events.slice(Number(body.eventsFrom) || 0);
    if (name === 'github') reply.discarded = [...discarded];
    return send(res, 200, reply);
  }
  // A picture pasted into an answer. It is saved here and the agent is given its path to open.
  if (url.pathname === '/api/attach') {
    const kind = need(/^image\/(png|jpeg|gif|webp)$/.exec(body.type || ''), 'Only PNG, JPEG, GIF and WebP pictures can be attached')[1];
    const bytes = Buffer.from(String(body.data || ''), 'base64');
    need(bytes.length > 0 && bytes.length <= 12_000_000, 'The picture is empty or larger than 12 MB');
    const folder = join(HOME, 'attachments');
    mkdirSync(folder, { recursive: true });
    const file = join(folder, `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}.${kind === 'jpeg' ? 'jpg' : kind}`);
    writeFileSync(file, bytes);
    return send(res, 200, { path: file });
  }
  // Everything that changes by the second: running reviews and workflow runs.
  if (url.pathname === '/api/live') return send(res, 200, { reviews: reviewProgress(), workflows: workflows.list(), delivery: { stopped: delivery.stopped }, reviewLoop: { ...reviewLoop.status(), maxAgents: maxAgents() }, speech: { enabled: speechOn() } });
  // Dictation: sound from the page, recognised here by TinyASR. The sound is never saved or logged.
  if (url.pathname === '/api/speech') return send(res, 200, await speech.request(body));
  if (url.pathname === '/api/review-plan') {
    // What the Review button would run, shown in its confirmation.
    const pr = await prFor(body.key);
    const plan = reviewPlan(pr, !!body.dryRun);
    return send(res, 200, { prompt: plan.prompt, workspace: `${plan.worktree.repo} / ${plan.worktree.name}`, sameRepo: plan.sameRepo, title: pr.title, author: pr.author, url: pr.url, isDraft: !!pr.isDraft });
  }
  // The assistant: what the user said, answered with a reply and actions for them to press.
  if (url.pathname === '/api/assistant') {
    const board = {
      projects: workflows.projects(slices.orca),
      runs: workflows.list(),
      prs: slices.github.prs.filter((pr) => !discarded.has(pr.key)),
      tickets: slices.jira.tickets,
      agents: agentsWithOwners(),
      viewer: slices.github.viewer,
      discarded: [...discarded],
      loop: { ...reviewLoop.status(), defaults: LOOP_DEFAULTS },
    };
    const history = Array.isArray(body.history) ? body.history.filter((turn) => turn && typeof turn.text === 'string') : [];
    const answer = await askAssistant({ message: body.message, history, board, model: config().assistantModel || 'sonnet' });
    // What the user asked for is done now, with the agent and model they last chose on the page
    // and each project's own run options.
    await carryOut(answer.suggestions, (type, args) => {
      const extra = {};
      if (type === 'workflow.start' || type === 'workflow.startFromTicket') {
        const settings = board.projects.find((item) => item.id === args.project)?.settings || {};
        // Same as the page: a project that was never set up asks before its pull request.
        const setUp = Object.keys(settings).some((key) => key !== 'updatedAt');
        Object.assign(extra, { askBeforePr: setUp ? !!settings.askBeforePr : true, skipManual: !!settings.skipManual });
      }
      if (['workflow.start', 'workflow.startFromTicket', 'pr.review', 'pr.fix', 'pr.explain'].includes(type)) extra.runner = body.runner;
      // Only the fields named change; the rest of a project's settings stay as they are.
      if (type === 'project.save') extra.settings = { ...board.projects.find((item) => item.remote === args.remote)?.settings, ...args.settings };
      return actions[type]({ ...args, ...extra });
    });
    return send(res, 200, answer);
  }
  if (url.pathname === '/api/translate') {
    // A rough task description turned into a brief, read against the project's CLAUDE.md / AGENTS.md.
    const { repo, main } = workflows.repo(body.project || null);
    const about = workflows.projects(slices.orca).find((item) => item.id === repo.id)?.settings?.about || '';
    const answer = await translate({ task: body.task, draft: body.draft, change: body.change, dir: main.path, about, pictures: safePictures(body.pictures, join(HOME, 'attachments')), model: config().translateModel || config().assistantModel || 'sonnet' });
    return send(res, 200, answer);
  }
  // The `orchestrate` command, run by a workflow's agents.
  if (url.pathname === '/api/orchestrate') return send(res, 200, { text: await orchestrators.run(body) });
  if (url.pathname === '/api/action') {
    const action = need(Object.hasOwn(actions, body.type) && actions[body.type], `Unknown action: ${body.type}`);
    return send(res, 200, { ok: true, result: (await action(body)) ?? {} });
  }
  return send(res, 404, { error: 'Not found' });
}

const server = createServer(async (req, res) => {
  try {
    // Refuse requests that reached us under another hostname (DNS rebinding).
    const host = req.headers.host || '';
    if (host !== `${HOST}:${PORT}` && host !== `localhost:${PORT}` && !EXTRA_HOSTS.has(host)) return send(res, 403, { error: 'Bad host' });
    const url = new URL(req.url, `http://${host}`);
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);

    const relative = url.pathname === '/' ? 'index.html' : normalize(url.pathname).replace(/^[/\\]+/, '');
    if (relative.startsWith('..')) return send(res, 403, 'Forbidden', 'text/plain');
    let body = shipped(`public/${relative.replaceAll('\\', '/')}`);
    if (relative === 'index.html') body = body.toString().replace('__DECK_TOKEN__', TOKEN).replace('__DECK_VERSION__', VERSION);
    send(res, 200, body, MIME[extname(relative)] || 'application/octet-stream');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EISDIR') return send(res, 404, 'Not found', 'text/plain');
    send(res, error.status || 500, { error: error.message });
  }
});

server.on('error', (error) => {
  console.error(error.code === 'EADDRINUSE' ? `Port ${PORT} is in use. Set PORT=<other> and retry.` : error.message);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const address = `http://${HOST}:${PORT}`;
  console.log(`Quarterdeck  ${address}`);
  installSkills();
  harnesses().then((list) => (installedAgents = list)).catch(() => {});
  const loop = async () => {
    const began = Date.now();
    await refresh('orca');
    workflows.tick().catch((error) => console.error(`workflow: ${error.message}`));
    orchestrators.tick().catch((error) => console.error(`orchestrator: ${error.message}`));
    pipeline.tick().catch((error) => console.error(`pipeline: ${error.message}`));
    reviewLoop.tick().catch((error) => console.error(`review loop: ${error.message}`));
    // A slow answer means Orca is busy; ask it less often instead of piling on, but never wait
    // more than 30 s: one slow answer once put the next look minutes away and runs sat still.
    setTimeout(loop, Math.min(30_000, Math.max(ORCA_POLL_MS, (Date.now() - began) * 3))).unref();
  };
  loop();
  if (process.argv.includes('--open')) run('open', [address]);
});
