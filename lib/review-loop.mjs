// The pull request loop: a queue of jobs and a pool of agents that works through it.
// On a timer, a pass reads GitHub and queues a /review-pr job for each pull request
// waiting on the user's review and a /fix-pr job for each of the user's own pull
// requests with conflicts, failing CI or unresolved comments. The pool runs at most
// `maxSessions` of them at once and starts the next queued job as soon as one of its
// agents is done, without waiting for the next pass. A job waits while a session is
// active in its pull request's worktree. The same state of a pull request is never
// handled twice, and the deck-wide agent and memory limits still apply.
// Reviews and fixes started by hand from the page join the same queue, at the front,
// and every agent started from here counts toward the pool.
// When a review from here finds nothing on a pull request, it is approved as soon as its CI
// is green, it has no conflicts, every comment you left on it is resolved and the user's own
// approval rules (`approveRules`) allow it. Each pass also looks at the pull requests waiting on their author that a review from here already covered.
// Off until switched on from the page.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { SENSITIVE, sensitiveMatchers } from './workflow.mjs';

/**
 * The rules an automatic approval must meet, on top of the ones that always hold (see `approvable`).
 * A rule can only hold an approval back; none of them lifts a fixed one.
 */
export const APPROVE_RULES = Object.freeze({
  needCi: false, // a repository without CI is never approved; with CI it must be green either way
  allThreads: false, // every review thread resolved, not only the ones you started
  noChangesRequested: true, // nobody else's latest review asks for changes
  maxLines: null, // added plus deleted lines; null means any size
  maxFiles: null,
  authors: [], // only these GitHub logins; empty means anyone
  skipAuthors: [], // never these
  bases: [], // only into these branches, "*" allowed; empty means any
  sensitive: false, // changes to CI, sign-in, billing, secrets, migrations and the like are left to you
  paths: '', // so are changes to these paths, one per line, written like a project's sensitive paths
});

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
  autoApprove: true, // approve a pull request once a review from here found nothing and all is well
  approveRules: APPROVE_RULES,
});
export const STATUSES = ['needs_review', 're_review'];
export const FIX_KINDS = ['conflicts', 'comments', 'ci']; // the order /fix-pr works in
export const MAX_FIX_TRIES = 3; // loop fixes per pull request before it is left to you
export const MAX_REVIEW_RETRIES = 2; // a review that ends without being posted is queued again this often
export const LIMITS = { maxSessions: [1, 10], intervalMinutes: [5, 1440] };
const KEEP_LOG = 40;
const MODEL_ID = /^[\w.:/@[\]-]{1,100}$/;
const LOGIN = /^[\w-]{1,60}$/;
const BRANCH = /^[\w./*#+@-]{1,200}$/;
const PATHS_RETRY = 5 * 60_000; // how soon a list of changed files that could not be read is asked for again
const REPO = /^[\w.-]+\/[\w.-]+$/;

const bad = (message) => Object.assign(new Error(message), { status: 400 });
const list = (value) => (Array.isArray(value) ? value : String(value ?? '').split(/[\s,]+/)).map((item) => String(item).trim()).filter(Boolean);

/** A GitHub login as typed or as GitHub gives it: "@Ann", "dependabot[bot]" -> "ann", "dependabot". */
const login = (name) => String(name || '').replace(/^@/, '').replace(/\[bot\]$/i, '').toLowerCase();

/** Checks the approval rules sent from the page; the ones not given stay as they are. Throws a 400 on a bad value. */
export function cleanRules(input, current = APPROVE_RULES) {
  const next = { ...APPROVE_RULES, ...current };
  if (input == null || typeof input !== 'object' || Array.isArray(input)) throw bad('The approval rules must be an object');
  const unknown = Object.keys(input).find((name) => !(name in APPROVE_RULES));
  if (unknown) throw bad(`There is no approval rule "${unknown}"`);
  for (const name of ['needCi', 'allThreads', 'noChangesRequested', 'sensitive']) if (name in input) next[name] = !!input[name];
  for (const [name, what] of [['maxLines', 'Most changed lines'], ['maxFiles', 'Most changed files']]) {
    if (!(name in input)) continue;
    const empty = input[name] == null || input[name] === '';
    const value = empty ? null : Number(input[name]);
    if (!empty && (!Number.isInteger(value) || value < 1)) throw bad(`${what} must be a whole number from 1, or empty for no limit`);
    next[name] = value;
  }
  for (const name of ['authors', 'skipAuthors']) {
    if (!(name in input)) continue;
    const names = [...new Set(list(input[name]).map(login))];
    const wrong = names.find((item) => !LOGIN.test(item));
    if (wrong != null) throw bad(`"${wrong}" is not a GitHub login`);
    next[name] = names;
  }
  if ('bases' in input) {
    const bases = [...new Set(list(input.bases))];
    const wrong = bases.find((item) => !BRANCH.test(item));
    if (wrong) throw bad(`"${wrong}" is not a branch name`);
    next.bases = bases;
  }
  if ('paths' in input) {
    const lines = (Array.isArray(input.paths) ? input.paths : String(input.paths ?? '').split('\n')).map((line) => String(line).trim()).filter(Boolean);
    next.paths = lines.join('\n').slice(0, 4000);
  }
  return next;
}

/** Checks settings sent from the page and fills in what is missing. Throws a 400 on a bad value. */
export function cleanSettings(input, current = DEFAULTS) {
  const next = { ...DEFAULTS, ...current, approveRules: cleanRules(input.approveRules ?? {}, current.approveRules) };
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
  if ('autoApprove' in input) next.autoApprove = !!input.autoApprove;
  if ('fixKinds' in input) next.fixKinds = FIX_KINDS.filter((kind) => list(input.fixKinds).includes(kind));
  if (next.fixMine && !next.fixKinds.length) throw bad('Pick at least one thing to fix on your pull requests, or switch fixing off');
  return next;
}

/** What a fix job is about: the same head, the same problems and the same comment count are the same job. */
const fixSignature = (pr, needs) => `${pr.head}|${needs.join(',')}|${pr.fix?.comments || 0}`;

/**
 * The jobs for these pull requests, oldest first, and why each other one is left out.
 * A job is a review of someone else's pull request or a fix of one of yours. A job that
 * must wait (an agent is on it, or a session is active in its worktree) has `hold` set.
 * `seen` maps "review:<key>" to the head commit reviewed, and "fix:<key>" to the fix signature.
 */
export function pickJobs(prs, { settings, seen = {}, running = new Set(), discarded = new Set(), tries = {}, activeOn = () => null }) {
  const jobs = [];
  const left = [];
  for (const pr of prs) {
    let job = null;
    if (pr.role === 'reviewer' && settings.statuses.includes(pr.status)) {
      job = { kind: 'review', key: pr.key, mark: pr.head, seenKey: `review:${pr.key}` };
    } else if (pr.role === 'author' && settings.fixMine) {
      const needs = settings.fixKinds.filter((kind) => pr.fix?.[kind]);
      if (needs.length) job = { kind: 'fix', key: pr.key, needs, mark: fixSignature(pr, needs), seenKey: `fix:${pr.key}` };
    }
    if (!job) continue;
    const why =
      discarded.has(pr.key) ? 'discarded by you; restore it to include it'
      : pr.isDraft && !settings.includeDrafts ? 'draft'
      : settings.repos.length && !settings.repos.includes(pr.repo) ? 'repository not in the list'
      : job.kind === 'fix' && settings.dryRun ? 'dry run: a fix pushes code, so it is skipped'
      : seen[job.seenKey] === job.mark ? (job.kind === 'review' ? 'this commit was already reviewed by the loop' : 'nothing changed since the loop last fixed it')
      : job.kind === 'fix' && (tries[pr.key] || 0) >= MAX_FIX_TRIES ? `fixed ${MAX_FIX_TRIES} times by the loop already; left to you`
      : null;
    if (why) {
      left.push({ key: pr.key, kind: job.kind, why });
      continue;
    }
    job.hold = running.has(pr.key) ? 'an agent from here is already on it' : activeOn(pr) || null;
    job.pr = { key: pr.key, repo: pr.repo, number: pr.number, branch: pr.branch, title: pr.title, url: pr.url, updatedAt: pr.updatedAt };
    jobs.push(job);
  }
  // The one waiting longest goes first.
  jobs.sort((a, b) => Date.parse(a.pr.updatedAt) - Date.parse(b.pr.updatedAt));
  return { jobs, left };
}

/**
 * Whether a pull request someone else wrote can be approved now. `cleanAt` is the commit a review
 * from here found nothing on. Returns null when it can, else why not yet. `gone` means it never
 * will be on this commit, so it is no longer watched. `rule` means one of the user's own rules holds it back.
 * The rules about paths need the list of changed files, so they are checked apart, by `pathHold`.
 */
export function approvable(pr, cleanAt, rules = APPROVE_RULES) {
  if (!pr || pr.role !== 'reviewer') return { gone: true, why: 'not a pull request you review' };
  if (pr.approvedByMe) return { gone: true, why: 'already approved' };
  if (pr.head !== cleanAt) return { gone: true, why: 'new commits since the review; the next review decides' };
  if (pr.isDraft) return { why: 'still a draft' };
  if (pr.mergeable === 'CONFLICTING') return { why: 'has merge conflicts' };
  if (pr.mergeable !== 'MERGEABLE') return { why: 'GitHub has not worked out yet whether it merges cleanly' };
  if (pr.checks && pr.checks !== 'SUCCESS') return { why: ['FAILURE', 'ERROR'].includes(pr.checks) ? 'CI is failing' : 'CI is still running' };
  const open = (pr.threadStats?.open || 0) + (pr.threadStats?.replied || 0);
  if (open) return { why: `${open} of your comment${open === 1 ? ' is' : 's are'} not resolved yet` };
  const held = ruleHold(pr, { ...APPROVE_RULES, ...rules });
  return held ? { rule: true, why: held } : null;
}

const branchMatches = (pattern, branch) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test(branch || '');

/** Which of the user's rules holds the approval back, in words, or null. */
function ruleHold(pr, rules) {
  const author = login(pr.author);
  if (rules.authors.length && !rules.authors.includes(author)) return `your rules approve only some authors, not ${pr.author}`;
  if (rules.skipAuthors.includes(author)) return `your rules leave pull requests by ${pr.author} to you`;
  if (rules.bases.length && !rules.bases.some((base) => branchMatches(base, pr.base))) return `your rules approve only into ${rules.bases.join(', ')}, and this goes into ${pr.base}`;
  const lines = (pr.additions || 0) + (pr.deletions || 0);
  if (rules.maxLines && lines > rules.maxLines) return `${lines} changed lines, and your limit is ${rules.maxLines}`;
  if (rules.maxFiles && pr.files > rules.maxFiles) return `${pr.files} changed files, and your limit is ${rules.maxFiles}`;
  if (rules.needCi && !pr.checks) return 'it has no CI checks, and your rules ask for them';
  const against = (pr.otherReviews || []).filter((review) => review.state === 'CHANGES_REQUESTED').map((review) => review.author || 'someone');
  if (rules.noChangesRequested && against.length) return `${against.join(', ')} requested changes`;
  const threads = (pr.allThreads?.total || 0) - (pr.allThreads?.resolved || 0);
  if (rules.allThreads && threads > 0) return `${threads} review thread${threads === 1 ? ' is' : 's are'} not resolved yet`;
  return null;
}

const needsPaths = (rules) => !!(rules.sensitive || rules.paths);

/** Why the files a pull request changes need a person, or null. */
export function pathHold(paths, rules) {
  const matchers = [...(rules.sensitive ? SENSITIVE : []), ...sensitiveMatchers(rules.paths)];
  const touched = [...new Set(paths)].filter((path) => matchers.some((rule) => rule.test(path)));
  return touched.length ? `it changes ${touched.slice(0, 3).join(', ')}${touched.length > 3 ? ` and ${touched.length - 3} more` : ''}, which your rules leave to you` : null;
}

/** A review that found nothing: a plain comment review with no inline comments and nothing outside the diff. */
export const foundNothing = (found) => !!found?.oid && found.state === 'COMMENTED' && !found.inline && !found.outside;

/** The words posted with an approval, so the author knows how it came about. Only what was checked is said. */
export const approveBody = (pr, rules) =>
  `Approved automatically by the review loop: the latest review found nothing new, ${pr.checks ? 'CI is green' : 'the repository has no CI checks'}, there are no conflicts and ${rules.allThreads ? 'every review thread is' : 'earlier comments are'} resolved.`;

const LIMIT_ERROR = /limit is|Memory is/;

export class ReviewLoop {
  /**
   * @param file where settings, the queue and the log are kept
   * @param hooks.pullRequests reads GitHub and Orca again and returns { prs, discarded }
   * @param hooks.lookup the pull request as last read, by key, or null (no network)
   * @param hooks.running keys of pull requests an agent from here is on, and how many agents the pool has at work
   * @param hooks.start starts one job: ({ kind, key, runner, dryRun, needs }) => Promise
   * @param hooks.activeOn why a session is active in a pull request's worktree, or null
   * @param hooks.discarded keys of the pull requests the user discarded
   * @param hooks.findings what the latest review you posted on a pull request found: ({ key }) => { oid, inline, outside }
   * @param hooks.paths the paths a pull request changes, all of them: (pr) => Promise<string[]>; throws when it cannot tell
   * @param hooks.approve approves a pull request as you: (pr, body) => Promise
   */
  constructor(file, hooks) {
    this.file = file;
    this.hooks = { lookup: () => null, activeOn: () => null, discarded: () => new Set(), ...hooks };
    const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    this.settings = cleanSettings(saved.settings || {});
    this.seen = saved.seen || {};
    this.tries = saved.tries || {};
    this.retries = saved.retries || {};
    this.queue = saved.queue || [];
    this.log = saved.log || [];
    this.turn = saved.turn || 0;
    this.clean = saved.clean || {}; // pull request key -> the commit a review from here found nothing on
    this.looked = saved.looked || {}; // pull request key -> the commit whose review a pass already read
    this.approving = new Set();
    this.paths = {}; // pull request key -> { head, list } or { head, error, at }: the files it changes, read once per commit
    this.held = {}; // pull request key -> the commit and the rule last logged as holding its approval back
    // A pass a minute after every start, so the queue is filled again soon after an update or restart.
    this.nextAt = this.settings.enabled ? Date.now() + 60_000 : null;
    this.passing = false;
    this.busy = false;
  }

  save() {
    const { settings, seen, tries, retries, queue, log, turn, nextAt, clean, looked } = this;
    const text = JSON.stringify({ settings, seen, tries, retries, queue, log, turn, nextAt, clean, looked }, null, 2);
    // The pool looks every few seconds; the file is written only when something changed.
    if (text === this.written) return;
    writeFileSync(this.file, text);
    this.written = text;
  }

  note(entry) {
    this.log = [{ at: Date.now(), ...entry }, ...this.log].slice(0, KEEP_LOG);
  }

  /** Saves new settings. Switching on, or changing the timer, starts a pass right away; switching off empties the queue. */
  configure(input) {
    const before = this.settings;
    this.settings = cleanSettings(input, before);
    if (!this.settings.enabled) {
      this.nextAt = null;
      this.queue = [];
    } else if (!before.enabled || before.intervalMinutes !== this.settings.intervalMinutes) this.nextAt = Date.now();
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

  /** Takes a job out of the queue. It is not queued again until its pull request changes. */
  drop({ key, kind }) {
    const job = this.queue.find((item) => item.key === key && item.kind === kind);
    if (!job) throw bad('That job is not in the queue');
    this.queue = this.queue.filter((item) => item !== job);
    this.seen[job.seenKey] = job.mark;
    this.note({ type: 'drop', key, kind, text: 'taken out of the queue by you' });
    this.save();
    return this.status();
  }

  /** Called on every server poll: a pass when one is due, then the pool takes from the queue. */
  async tick(now = Date.now()) {
    if (!this.settings.enabled || this.busy) return;
    this.busy = true;
    try {
      if (this.nextAt != null && now >= this.nextAt) {
        this.passing = true;
        try {
          await this.pass(now);
        } finally {
          this.passing = false;
          this.nextAt = this.settings.enabled ? Date.now() + this.settings.intervalMinutes * 60_000 : null;
        }
      }
      if (this.queue.length) await this.dispatch();
      await this.approveReady();
    } finally {
      this.busy = false;
      this.save();
    }
  }

  /** Reads GitHub and fills the queue: jobs already queued keep their place, new ones go to the back. */
  async pass(now) {
    const settings = this.settings;
    try {
      const { prs, discarded } = await this.hooks.pullRequests();
      const { keys } = this.hooks.running();
      const { jobs, left } = pickJobs(prs, { settings, seen: this.seen, running: keys, discarded, tries: this.tries, activeOn: this.hooks.activeOn });
      const id = (job) => `${job.kind}:${job.key}`;
      const fresh = new Map(jobs.map((job) => [id(job), job]));
      // Jobs you asked for stay as they are and keep their place at the front.
      const manual = this.queue.filter((job) => job.manual);
      const kept = this.queue.filter((job) => !job.manual && fresh.has(id(job))).map((job) => ({ ...fresh.get(id(job)), queuedAt: job.queuedAt }));
      const known = new Set([...manual, ...kept].map(id));
      const added = jobs.filter((job) => !known.has(id(job))).map((job) => ({ ...job, queuedAt: now }));
      const gone = this.queue.length - manual.length - kept.length;
      this.queue = [...manual, ...kept, ...added];
      this.note({
        type: 'pass',
        text: `${added.length ? `queued ${added.length}` : 'nothing new to queue'}${gone ? `, ${gone} no longer needed` : ''}; ${this.queue.length} in the queue`,
        added: added.map((job) => ({ key: job.key, kind: job.kind, needs: job.needs })),
        left,
      });
      // A pull request of yours with nothing left to fix starts its fix count again.
      for (const pr of prs) if (pr.role === 'author' && !FIX_KINDS.some((kind) => pr.fix?.[kind])) delete this.tries[pr.key];
      // Forget pull requests that are no longer listed, so the file does not grow forever.
      const listed = new Set(prs.map((pr) => pr.key));
      for (const key of Object.keys(this.seen)) if (!listed.has(key.replace(/^(review|fix|explain):/, ''))) delete this.seen[key];
      for (const key of Object.keys(this.tries)) if (!listed.has(key)) delete this.tries[key];
      for (const key of Object.keys(this.clean)) if (!listed.has(key)) delete this.clean[key];
      for (const map of [this.looked, this.paths, this.held]) for (const key of Object.keys(map)) if (!listed.has(key)) delete map[key];
      await this.lookAtWaiting(prs, discarded);
      for (const key of Object.keys(this.retries)) if (!listed.has(key.replace(/^(review|fix|explain):/, ''))) delete this.retries[key];
    } catch (error) {
      this.note({ type: 'error', text: `Pass failed: ${error.message}` });
    }
  }

  /**
   * The pool: starts queued jobs, in order, while fewer than `maxSessions` of its agents run.
   * Each job is checked again against the pull request as last read, since time has passed.
   * A job that must wait keeps its place and does not hold up the ones behind it.
   */
  async dispatch() {
    const settings = this.settings;
    const { keys, mine } = this.hooks.running();
    let free = settings.maxSessions - mine;
    for (const job of [...this.queue]) {
      const now = job.manual ? null : this.hooks.lookup(job.key);
      if (now) {
        const check = pickJobs([now], { settings, seen: this.seen, running: keys, discarded: this.hooks.discarded(), tries: this.tries, activeOn: this.hooks.activeOn });
        const same = check.jobs.find((item) => item.kind === job.kind);
        if (!same) {
          this.queue = this.queue.filter((item) => item !== job);
          this.note({ type: 'drop', key: job.key, kind: job.kind, text: check.left.find((item) => item.kind === job.kind)?.why || 'no longer needs it' });
          continue;
        }
        Object.assign(job, { needs: same.needs, mark: same.mark, hold: same.hold, pr: same.pr });
      } else {
        job.hold = keys.has(job.key) ? 'an agent from here is already on it' : this.hooks.activeOn(job.pr) || null;
      }
      if (job.hold) continue;
      if (free <= 0) {
        job.hold = null;
        continue;
      }
      const model = job.manual ? job.runner?.model || null : settings.models.length ? settings.models[this.turn % settings.models.length] : null;
      try {
        if (job.manual) await this.hooks.start({ kind: job.kind, key: job.key, runner: job.runner, dryRun: job.dryRun, needs: job.needs, manual: true });
        else {
          await this.hooks.start({ kind: job.kind, key: job.key, runner: { agent: settings.agent, model }, dryRun: settings.dryRun, needs: job.needs });
          this.turn += 1;
        }
        this.seen[job.seenKey] = job.mark;
        if (job.kind === 'fix') this.tries[job.key] = (this.tries[job.key] || 0) + 1;
        this.queue = this.queue.filter((item) => item !== job);
        this.note({ type: 'start', key: job.key, kind: job.kind, needs: job.needs, model, manual: !!job.manual, text: `${job.manual ? 'asked for by you, ' : ''}started after ${Math.round((Date.now() - job.queuedAt) / 60_000)} min in the queue` });
        free -= 1;
      } catch (error) {
        if (LIMIT_ERROR.test(error.message)) {
          // The deck-wide agent or memory limit: the job keeps its place and the pool tries again shortly.
          job.hold = error.message;
          break;
        }
        this.queue = this.queue.filter((item) => item !== job);
        this.note({ type: 'error', key: job.key, kind: job.kind, text: error.message });
      }
    }
  }

  /**
   * A review or fix you started from the page, while the loop is on: it goes into the queue
   * ahead of the loop's own jobs (behind other ones you asked for) and the pool starts it
   * as soon as a slot is free. It keeps the agent, model and dry run you chose.
   * An explain (kind 'explain') is only ever queued this way, never by a pass.
   * Returns its place in the queue, from 1.
   */
  enqueue({ kind, pr, runner, dryRun = false, needs }) {
    if (this.queue.some((job) => job.manual && job.kind === kind && job.key === pr.key)) throw bad('It is already in the queue');
    const job = {
      kind,
      key: pr.key,
      needs: kind === 'fix' ? needs : undefined,
      mark: kind === 'fix' ? fixSignature(pr, needs) : pr.head,
      seenKey: `${kind}:${pr.key}`,
      manual: true,
      runner,
      dryRun: !!dryRun,
      queuedAt: Date.now(),
      hold: null,
      pr: { key: pr.key, repo: pr.repo, number: pr.number, branch: pr.branch, title: pr.title, url: pr.url, updatedAt: pr.updatedAt },
    };
    // The loop's own job for the same pull request is replaced by this one.
    this.queue = this.queue.filter((item) => !(item.kind === kind && item.key === pr.key));
    const at = this.queue.filter((item) => item.manual).length;
    this.queue.splice(at, 0, job);
    this.note({ type: 'queue', key: pr.key, kind, needs: job.needs, text: `asked for by you; #${at + 1} in the queue` });
    this.save();
    return at + 1;
  }

  /**
   * Told when a review or fix started from here ends. A review that ended without being posted
   * (it stopped or never started; not one whose session you closed) is forgotten, so the next pass queues
   * it again, up to MAX_REVIEW_RETRIES times for the same commit.
   */
  ended(review, message = '') {
    const kind = review.kind || 'review';
    const said = String(message).replace(/\s+/g, ' ').trim().slice(0, 300);
    if (kind === 'review' && ['stopped', 'nostart'].includes(review.status) && !review.dryRun) {
      const key = `review:${review.key}`;
      const tried = (this.retries[key] || 0) + 1;
      this.retries[key] = tried;
      if (tried <= MAX_REVIEW_RETRIES) delete this.seen[key];
      this.note({ type: 'error', key: review.key, kind, text: `ended without a posted review (${review.status})${tried <= MAX_REVIEW_RETRIES ? '; queued again at the next pass' : `; tried ${tried} times, left to you`}${said ? `. Last said: ${said}` : ''}` });
    } else if (kind === 'explain' || review.status === 'posted' || review.status === 'fixed') {
      delete this.retries[`${kind}:${review.key}`];
    } else return;
    this.save();
  }

  /**
   * Told when a review from here was posted. When it found nothing (no inline comments and no
   * findings outside the diff), its pull request is approved as soon as all is well.
   */
  async reviewed(review) {
    if (!this.settings.enabled || !this.settings.autoApprove || review.dryRun || (review.kind || 'review') !== 'review' || !this.hooks.findings) return;
    try {
      const found = await this.hooks.findings({ key: review.key });
      if (!found?.oid) return;
      this.looked[review.key] = found.oid;
      if (!foundNothing(found)) {
        delete this.clean[review.key];
        return;
      }
      this.clean[review.key] = found.oid;
      const pr = this.hooks.lookup(review.key);
      const wait = approvable(pr, found.oid, this.settings.approveRules);
      if (wait?.rule) this.held[review.key] = `${found.oid} ${wait.why}`;
      if (wait && !wait.gone) this.note({ type: 'approve-wait', key: review.key, text: `the review found nothing; it is approved once all is well (now: ${wait.why})` });
      await this.approveReady();
    } catch (error) {
      this.note({ type: 'error', key: review.key, kind: 'approve', text: `could not read what the review found: ${error.message}` });
    }
    this.save();
  }

  /**
   * Pull requests waiting on their author whose latest review, on their latest commit, came from
   * here: when that review found nothing, they are watched like a fresh one and approved once all is
   * well. Each commit's review is read once.
   */
  async lookAtWaiting(prs, discarded = new Set()) {
    const settings = this.settings;
    if (!settings.autoApprove || settings.dryRun || !this.hooks.findings) return;
    for (const pr of prs) {
      if (pr.role !== 'reviewer' || pr.status !== 'waiting_author' || pr.approvedByMe || pr.isDraft) continue;
      if (discarded.has(pr.key) || (settings.repos.length && !settings.repos.includes(pr.repo))) continue;
      // Only a review this loop ran on this very commit; a review you wrote yourself is yours to judge.
      if (pr.myReview?.oid !== pr.head || this.seen[`review:${pr.key}`] !== pr.head) continue;
      if (this.clean[pr.key] === pr.head || this.looked[pr.key] === pr.head) continue;
      try {
        const found = await this.hooks.findings({ key: pr.key });
        if (!found?.oid) continue;
        this.looked[pr.key] = found.oid;
        if (found.oid !== pr.head || !foundNothing(found)) continue;
        this.clean[pr.key] = found.oid;
        const wait = approvable(pr, found.oid, settings.approveRules);
        if (wait?.rule) this.held[pr.key] = `${found.oid} ${wait.why}`;
        this.note({ type: 'approve-wait', key: pr.key, text: `waiting on the author, and the loop's review found nothing${wait ? `; it is approved once all is well (now: ${wait.why})` : needsPaths(settings.approveRules) ? '; looking at the files it changes' : '; approving it'}` });
      } catch (error) {
        this.note({ type: 'error', key: pr.key, kind: 'approve', text: `could not read what the review found: ${error.message}` });
      }
    }
  }

  /** Logs which rule holds an approval back, once for each commit and reason. */
  holdBack(key, head, why) {
    const mark = `${head} ${why}`;
    if (this.held[key] === mark) return;
    this.held[key] = mark;
    this.note({ type: 'approve-wait', key, text: `the review found nothing, but it is not approved: ${why}` });
  }

  /** Why the files this pull request changes hold its approval back, or null. Unknown files hold it back too. */
  async checkPaths(pr) {
    let read = this.paths[pr.key];
    if (read?.head !== pr.head || (read.error && Date.now() - read.at > PATHS_RETRY)) {
      try {
        if (!this.hooks.paths) throw new Error('no way to list them');
        read = { head: pr.head, list: await this.hooks.paths(pr) };
      } catch (error) {
        read = { head: pr.head, error: error.message, at: Date.now() };
      }
      this.paths[pr.key] = read;
    }
    return read.error ? `the files it changes could not be read (${read.error})` : pathHold(read.list, this.settings.approveRules);
  }

  /** Approves each pull request a review from here found nothing on, once all is well. Uses GitHub as last read. */
  async approveReady() {
    for (const [key, cleanAt] of Object.entries(this.clean)) {
      // Looked at again for each one: reading files or approving the one before took time.
      const { enabled, autoApprove, dryRun } = this.settings;
      if (!enabled || !autoApprove || dryRun || !this.hooks.approve) return;
      if (this.approving.has(key)) continue;
      if (!this.hooks.lookup(key)) continue; // not read yet, or no longer listed: a pass forgets it
      this.approving.add(key);
      try {
        await this.approveOne(key, cleanAt);
      } finally {
        this.approving.delete(key);
      }
    }
  }

  async approveOne(key, cleanAt) {
    const check = () => {
      const wait = approvable(this.hooks.lookup(key), cleanAt, this.settings.approveRules);
      if (wait?.gone) delete this.clean[key];
      if (wait?.rule) this.holdBack(key, cleanAt, wait.why);
      return !wait;
    };
    if (!check()) return;
    if (needsPaths(this.settings.approveRules)) {
      const before = this.settings;
      const why = await this.checkPaths(this.hooks.lookup(key));
      if (this.settings !== before) return; // the rules changed meanwhile: the next look decides
      if (why) return this.holdBack(key, cleanAt, why);
      if (!check()) return;
    }
    const pr = this.hooks.lookup(key);
    const rules = this.settings.approveRules;
    try {
      await this.hooks.approve(pr, approveBody(pr, rules));
      this.note({ type: 'approve', key, text: `approved: the review found nothing, ${pr.checks ? 'CI is green' : 'no CI checks'}, no conflicts, ${rules.allThreads ? 'every thread is' : 'your comments are'} resolved, and your rules allow it` });
    } catch (error) {
      this.note({ type: 'error', key, kind: 'approve', text: `could not approve: ${error.message}` });
    } finally {
      delete this.clean[key];
      delete this.held[key];
    }
  }

  status() {
    const { mine } = this.hooks.running();
    return {
      settings: this.settings,
      nextAt: this.nextAt,
      passing: this.passing,
      running: mine,
      queue: this.queue.map(({ kind, key, needs, hold, queuedAt, pr, manual, runner, dryRun }) => ({ kind, key, needs, hold, queuedAt, manual: !!manual, model: manual ? runner?.model || null : undefined, dryRun: manual ? dryRun : undefined, title: pr?.title || '', url: pr?.url || '' })),
      log: this.log,
    };
  }
}
