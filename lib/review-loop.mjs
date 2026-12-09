// The pull request loop: on a timer, starts /review-pr agents for the pull requests
// waiting on the user's review, and /fix-pr agents for the user's own pull requests
// that have conflicts, failing CI or unresolved comments. Off until switched on from
// the page. It never handles the same state of a pull request twice, never starts
// while a session is active in that pull request's worktree, never runs more than
// its own number of sessions at once, and the deck-wide limits still apply.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

export const DEFAULTS = Object.freeze({
  enabled: false,
  maxSessions: 2, // review agents this loop runs at the same time
  intervalMinutes: 30, // time between passes
  agent: null, // Orca's default agent when empty
  models: [], // taken in turn, one per review; empty means the agent's own default
  statuses: ['needs_review', 're_review'], // which pull requests: new ones, and ones changed since your review
  includeDrafts: false,
  repos: [], // "owner/repo" names; empty means every repository
  dryRun: false, // show the findings in the session, post nothing
  fixMine: true, // also run /fix-pr on your own pull requests
  fixKinds: ['conflicts', 'comments', 'ci'], // what to fix on them
});
export const STATUSES = ['needs_review', 're_review'];
export const FIX_KINDS = ['conflicts', 'comments', 'ci']; // the order /fix-pr works in
export const MAX_FIX_TRIES = 3; // loop fixes per pull request before it is left to you
export const LIMITS = { maxSessions: [1, 10], intervalMinutes: [5, 1440] };
const KEEP_PASSES = 20;
const MODEL_ID = /^[\w.:/@[\]-]{1,100}$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;

const bad = (message) => Object.assign(new Error(message), { status: 400 });
const list = (value) => (Array.isArray(value) ? value : String(value ?? '').split(/[\s,]+/)).map((item) => String(item).trim()).filter(Boolean);

/** Checks settings sent from the page and fills in what is missing. Throws a 400 on a bad value. */
export function cleanSettings(input, current = DEFAULTS) {
  const next = { ...DEFAULTS, ...current };
  if ('enabled' in input) next.enabled = !!input.enabled;
  for (const [name, [low, high]] of Object.entries(LIMITS)) {
    if (!(name in input)) continue;
    const value = Number(input[name]);
    if (!Number.isInteger(value) || value < low || value > high) throw bad(`${name === 'maxSessions' ? 'Sessions at once' : 'Minutes between passes'} must be a whole number from ${low} to ${high}`);
    next[name] = value;
  }
  if ('agent' in input) next.agent = String(input.agent || '').trim() || null;
  if ('models' in input) {
    const models = [...new Set(list(input.models))];
    const wrong = models.find((model) => !MODEL_ID.test(model) || model === 'auto');
    if (wrong) throw bad(`"${wrong}" is not a model id this loop can use`);
    next.models = models.slice(0, 10);
  }
  if ('statuses' in input) {
    const statuses = list(input.statuses).filter((status) => STATUSES.includes(status));
    if (!statuses.length) throw bad('Pick at least one kind of pull request to review');
    next.statuses = statuses;
  }
  if ('includeDrafts' in input) next.includeDrafts = !!input.includeDrafts;
  if ('repos' in input) {
    const repos = [...new Set(list(input.repos).map((repo) => repo.replace(/^(https?:\/\/)?github\.com\//, '').replace(/\.git$/, '')))];
    const wrong = repos.find((repo) => !REPO.test(repo));
    if (wrong) throw bad(`"${wrong}" is not an owner/repo name`);
    next.repos = repos;
  }
  if ('dryRun' in input) next.dryRun = !!input.dryRun;
  if ('fixMine' in input) next.fixMine = !!input.fixMine;
  if ('fixKinds' in input) next.fixKinds = FIX_KINDS.filter((kind) => list(input.fixKinds).includes(kind));
  if (next.fixMine && !next.fixKinds.length) throw bad('Pick at least one thing to fix on your pull requests, or switch fixing off');
  return next;
}

/** What a fix job is about: the same head, the same problems and the same comment count are the same job. */
const fixSignature = (pr, needs) => `${pr.head}|${needs.join(',')}|${pr.fix?.comments || 0}`;

/**
 * The jobs a pass would start, best first, and why each other pull request is left.
 * A job is a review of someone else's pull request or a fix of one of yours.
 * `seen` maps "review:<key>" to the head commit reviewed, and "fix:<key>" to the fix signature.
 * `activeOn(pr)` says why a session is active in the pull request's worktree, or null.
 */
export function pickJobs(prs, { settings, seen = {}, running = new Set(), discarded = new Set(), tries = {}, activeOn = () => null }) {
  const jobs = [];
  const left = [];
  for (const pr of prs) {
    let job = null;
    if (pr.role === 'reviewer' && settings.statuses.includes(pr.status)) {
      job = { kind: 'review', pr, mark: pr.head, seenKey: `review:${pr.key}` };
    } else if (pr.role === 'author' && settings.fixMine) {
      const needs = settings.fixKinds.filter((kind) => pr.fix?.[kind]);
      if (needs.length) job = { kind: 'fix', pr, needs, mark: fixSignature(pr, needs), seenKey: `fix:${pr.key}` };
    }
    if (!job) continue;
    const active = discarded.has(pr.key) || running.has(pr.key) ? null : activeOn(pr);
    const why =
      discarded.has(pr.key) ? 'discarded'
      : running.has(pr.key) ? 'an agent from here is already on it'
      : active ? active
      : pr.isDraft && !settings.includeDrafts ? 'draft'
      : settings.repos.length && !settings.repos.includes(pr.repo) ? 'repository not in the list'
      : job.kind === 'fix' && settings.dryRun ? 'dry run: a fix pushes code, so it is skipped'
      : seen[job.seenKey] === job.mark ? (job.kind === 'review' ? 'this commit was already reviewed by the loop' : 'nothing changed since the loop last fixed it')
      : job.kind === 'fix' && (tries[pr.key] || 0) >= MAX_FIX_TRIES ? `fixed ${MAX_FIX_TRIES} times by the loop already; left to you`
      : null;
    if (why) left.push({ key: pr.key, kind: job.kind, why });
    else jobs.push(job);
  }
  // The one waiting longest goes first.
  jobs.sort((a, b) => Date.parse(a.pr.updatedAt) - Date.parse(b.pr.updatedAt));
  return { jobs, left };
}

export class ReviewLoop {
  /**
   * @param file where settings and history are kept
   * @param hooks.pullRequests reads GitHub again and returns { prs, discarded }
   * @param hooks.running keys of pull requests an agent is working on now, and how many of those this loop started
   * @param hooks.start starts one job: ({ kind, key, runner, dryRun, needs }) => Promise
   * @param hooks.activeOn why a session is active in a pull request's worktree, or null
   */
  constructor(file, hooks) {
    this.file = file;
    this.hooks = hooks;
    const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    this.settings = cleanSettings(saved.settings || {});
    this.seen = saved.seen || {};
    this.tries = saved.tries || {};
    this.passes = saved.passes || [];
    this.turn = saved.turn || 0;
    this.nextAt = this.settings.enabled ? Math.max(saved.nextAt || 0, Date.now() + 60_000) : null;
    this.passing = false;
  }

  save() {
    const { settings, seen, tries, passes, turn, nextAt } = this;
    writeFileSync(this.file, JSON.stringify({ settings, seen, tries, passes, turn, nextAt }, null, 2));
  }

  /** Saves new settings. Switching on, or changing the timer, starts a pass right away. */
  configure(input) {
    const before = this.settings;
    this.settings = cleanSettings(input, before);
    if (!this.settings.enabled) this.nextAt = null;
    else if (!before.enabled || before.intervalMinutes !== this.settings.intervalMinutes) this.nextAt = Date.now();
    this.save();
    return this.status();
  }

  runNow() {
    if (!this.settings.enabled) throw bad('Switch the review loop on first');
    if (this.passing) throw bad('A pass is running now');
    this.nextAt = Date.now();
    this.save();
    return this.status();
  }

  /** Called on every server poll; starts a pass when one is due. */
  async tick(now = Date.now()) {
    if (!this.settings.enabled || this.passing || this.nextAt == null || now < this.nextAt) return;
    this.passing = true;
    try {
      await this.pass(now);
    } finally {
      this.passing = false;
      this.nextAt = this.settings.enabled ? Date.now() + this.settings.intervalMinutes * 60_000 : null;
      this.save();
    }
  }

  async pass(now) {
    const settings = this.settings;
    const record = { at: now, started: [], left: [], note: null };
    this.passes = [record, ...this.passes].slice(0, KEEP_PASSES);
    try {
      const { prs, discarded } = await this.hooks.pullRequests();
      const { keys, mine } = this.hooks.running();
      const { jobs, left } = pickJobs(prs, { settings, seen: this.seen, running: keys, discarded, tries: this.tries, activeOn: this.hooks.activeOn || (() => null) });
      record.left = left.filter((item) => item.why !== 'discarded');
      let free = settings.maxSessions - mine;
      if (!jobs.length) record.note = 'Nothing new to do';
      else if (free <= 0) record.note = `All ${settings.maxSessions} sessions are busy`;
      for (const job of jobs) {
        const { pr } = job;
        if (free <= 0) {
          record.left.push({ key: pr.key, kind: job.kind, why: 'no free session; next pass' });
          continue;
        }
        const model = settings.models.length ? settings.models[this.turn % settings.models.length] : null;
        try {
          await this.hooks.start({ kind: job.kind, key: pr.key, runner: { agent: settings.agent, model }, dryRun: settings.dryRun, needs: job.needs });
          this.turn += 1;
          this.seen[job.seenKey] = job.mark;
          if (job.kind === 'fix') this.tries[pr.key] = (this.tries[pr.key] || 0) + 1;
          record.started.push({ key: pr.key, kind: job.kind, needs: job.needs, title: pr.title, model });
          free -= 1;
        } catch (error) {
          // The deck-wide agent or memory limit: nothing more can start in this pass.
          record.left.push({ key: pr.key, kind: job.kind, why: error.message });
          if (/limit is|Memory is/.test(error.message)) {
            record.note = 'Stopped early: the deck-wide limit was reached';
            free = 0;
          }
        }
      }
      // A pull request of yours with nothing left to fix starts its fix count again.
      for (const pr of prs) if (pr.role === 'author' && !FIX_KINDS.some((kind) => pr.fix?.[kind])) delete this.tries[pr.key];
      // Forget pull requests that are no longer listed, so the file does not grow forever.
      const listed = new Set(prs.map((pr) => pr.key));
      for (const key of Object.keys(this.seen)) if (!listed.has(key.replace(/^(review|fix):/, ''))) delete this.seen[key];
      for (const key of Object.keys(this.tries)) if (!listed.has(key)) delete this.tries[key];
    } catch (error) {
      record.note = `Pass failed: ${error.message}`;
    }
    return record;
  }

  status() {
    return { settings: this.settings, nextAt: this.nextAt, passing: this.passing, passes: this.passes, running: this.hooks.running().mine };
  }
}
