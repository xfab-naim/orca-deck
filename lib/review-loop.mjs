// The pull request review loop: on a timer, starts /review-pr agents for the
// pull requests waiting on the user's review. Off until switched on from the page.
// It never reviews the same commit twice, never runs more than its own number of
// sessions at once, and the deck-wide agent and memory limits still apply.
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
});
export const STATUSES = ['needs_review', 're_review'];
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
  return next;
}

/**
 * The pull requests a pass would review, best first, and why each other one is left.
 * `seen` maps a pull request key to the head commit the loop already reviewed.
 */
export function pickPullRequests(prs, { settings, seen = {}, running = new Set(), discarded = new Set() }) {
  const picked = [];
  const left = [];
  for (const pr of prs) {
    if (pr.role !== 'reviewer' || !settings.statuses.includes(pr.status)) continue;
    const why =
      discarded.has(pr.key) ? 'discarded'
      : running.has(pr.key) ? 'an agent is already on it'
      : pr.isDraft && !settings.includeDrafts ? 'draft'
      : settings.repos.length && !settings.repos.includes(pr.repo) ? 'repository not in the list'
      : seen[pr.key] && seen[pr.key] === pr.head ? 'this commit was already reviewed by the loop'
      : null;
    if (why) left.push({ key: pr.key, why });
    else picked.push(pr);
  }
  // The one waiting longest goes first.
  picked.sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
  return { picked, left };
}

export class ReviewLoop {
  /**
   * @param file where settings and history are kept
   * @param hooks.pullRequests reads GitHub again and returns { prs, discarded }
   * @param hooks.running keys of pull requests an agent is working on now, and how many of those this loop started
   * @param hooks.start starts one review: ({ key, runner, dryRun }) => Promise
   */
  constructor(file, hooks) {
    this.file = file;
    this.hooks = hooks;
    const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    this.settings = cleanSettings(saved.settings || {});
    this.seen = saved.seen || {};
    this.passes = saved.passes || [];
    this.turn = saved.turn || 0;
    this.nextAt = this.settings.enabled ? Math.max(saved.nextAt || 0, Date.now() + 60_000) : null;
    this.passing = false;
  }

  save() {
    const { settings, seen, passes, turn, nextAt } = this;
    writeFileSync(this.file, JSON.stringify({ settings, seen, passes, turn, nextAt }, null, 2));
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
      const { picked, left } = pickPullRequests(prs, { settings, seen: this.seen, running: keys, discarded });
      record.left = left.filter((item) => item.why !== 'discarded');
      let free = settings.maxSessions - mine;
      if (!picked.length) record.note = 'Nothing new to review';
      else if (free <= 0) record.note = `All ${settings.maxSessions} sessions are busy`;
      for (const pr of picked) {
        if (free <= 0) {
          record.left.push({ key: pr.key, why: 'no free session; next pass' });
          continue;
        }
        const model = settings.models.length ? settings.models[this.turn % settings.models.length] : null;
        try {
          await this.hooks.start({ key: pr.key, runner: { agent: settings.agent, model }, dryRun: settings.dryRun });
          this.turn += 1;
          this.seen[pr.key] = pr.head;
          record.started.push({ key: pr.key, title: pr.title, model });
          free -= 1;
        } catch (error) {
          // The deck-wide agent or memory limit: nothing more can start in this pass.
          record.left.push({ key: pr.key, why: error.message });
          if (/limit is|Memory is/.test(error.message)) {
            record.note = 'Stopped early: the deck-wide limit was reached';
            free = 0;
          }
        }
      }
      // Forget pull requests that are no longer listed, so the file does not grow forever.
      const listed = new Set(prs.map((pr) => pr.key));
      for (const key of Object.keys(this.seen)) if (!listed.has(key)) delete this.seen[key];
    } catch (error) {
      record.note = `Pass failed: ${error.message}`;
    }
    return record;
  }

  status() {
    return { settings: this.settings, nextAt: this.nextAt, passing: this.passing, passes: this.passes, running: this.hooks.running().mine };
  }
}
