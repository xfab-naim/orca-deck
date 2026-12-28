// The delivery pipeline after the classifier: scheduling, limits, the hidden acceptance tests and test
// strength, the merge queue, hand-off to a person, release, watch, revert and clean-up.
// See docs/delivery-pipeline.md. Everything that acts outside the dashboard (merging, comments, review
// requests, release commands, revert pull requests) is off until a project turns it on, and every
// decision is written to the run with its reason and the rules version.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { run as exec } from './exec.mjs';
import { estimateCost, gate, policyOf, resolveSettings, spotCheck } from './delivery.mjs';
import { priceOf } from './prices.mjs';

const GH = process.env.GH_BIN || 'gh';
/** How long a person has to answer before the backup owner is asked, in working hours. */
export const BACKUP_HOURS = 4;
/** A release reaches a small group first and moves on only after this many healthy days, by default. */
export const HEALTHY_DAYS = 3;
const WATCH_EVERY_MS = 60 * 60_000;
/** A rise of this share in errors, crashes or speed over the last healthy release is a clear regression, by default. */
export const REGRESSION = 0.2;
const PRIORITY = { incident: 0, bug: 1, feature: 2, story: 2, other: 3, chore: 3 };
const FRESH_MS = 15 * 60_000; // a classifier result older than this is not trusted to merge
const ACTIVE = new Set(['setup', 'build', 'selftest', 'manual', 'pr', 'review', 'fix', 'reconsider', 'finish', 'merge', 'prfix']);

// ---- small pure helpers, exported for tests -------------------------------------

/** Working milliseconds between two times: Monday to Friday, 9:00 to 17:00 local time. */
export function workingMs(from, to) {
  let total = 0;
  let at = new Date(from);
  const end = new Date(to);
  while (at < end) {
    const day = at.getDay();
    const open = new Date(at);
    open.setHours(9, 0, 0, 0);
    const close = new Date(at);
    close.setHours(17, 0, 0, 0);
    if (day !== 0 && day !== 6) {
      const start = Math.max(at.getTime(), open.getTime());
      const stop = Math.min(end.getTime(), close.getTime());
      if (stop > start) total += stop - start;
    }
    at = new Date(at);
    at.setDate(at.getDate() + 1);
    at.setHours(0, 0, 0, 0);
  }
  return total;
}

/** The numbers a watch command printed: JSON ({"errors":3,"crashes":0,"latency":120}) or "errors=3 crashes=0 latency=120". */
export function parseWatch(text) {
  const out = {};
  const raw = String(text || '').trim();
  try {
    const json = JSON.parse(raw.split('\n').filter((line) => line.trim().startsWith('{')).pop() || '');
    for (const key of ['errors', 'crashes', 'latency']) if (Number.isFinite(Number(json[key]))) out[key] = Number(json[key]);
  } catch {
    for (const [, key, value] of raw.matchAll(/\b(errors|crashes|latency)\s*[=:]\s*([\d.]+)/gi)) out[key.toLowerCase()] = Number(value);
  }
  return out;
}

/** What got clearly worse since the baseline: a rise over the threshold share (and at least 1 for counts). */
export function regressions(base, now, threshold = REGRESSION) {
  if (!base) return [];
  const worse = [];
  for (const key of ['errors', 'crashes', 'latency']) {
    if (!Number.isFinite(now[key]) || !Number.isFinite(base[key])) continue;
    const rise = now[key] - base[key];
    const floor = key === 'latency' ? 0 : 1;
    if (rise > floor && rise > base[key] * threshold) worse.push(`${key} ${base[key]} → ${now[key]}`);
  }
  return worse;
}

/** The order queued tasks start in: incidents first, then bugs, features, chores; waiting raises a task one step per 2 hours. */
export function startOrder(runs, now = Date.now()) {
  const score = (run) => (PRIORITY[run.priority || run.kind] ?? 3) - (now - (run.queued?.at || now)) / (2 * 3600_000);
  return [...runs].sort((a, b) => score(a) - score(b));
}

/** A one-page summary of a change for its owner, Markdown. */
export function handoffSummary(run) {
  const r = run.delivery.result;
  return `### Needs a person: ${run.title}

The delivery pipeline could not settle this pull request with evidence, so it asks you. Commit \`${String(r.commit || '').slice(0, 9)}\`, rules version \`${r.ruleVersion}\`, autonomy level ${r.level}.

**Why a person:**
${r.reasons.map((reason) => `- ${reason}`).join('\n')}

**Checks:**
${r.checks.map((check) => `- ${{ pass: '✅', fail: '❌', pending: '⏳', unavailable: '❔' }[check.status] || '➖'} ${check.name}: ${check.detail}`).join('\n')}
${r.proof?.length ? `\n**Proof:**\n${r.proof.map((item) => `- ${item.passed ? '✅' : '❔'} ${item.type}: ${item.needs}${item.passed ? '' : ` (${item.missing})`}`).join('\n')}\n` : ''}
**Spec:** ${String(run.spec || run.task || '').split('\n').find((line) => line.trim()) || '(none)'}

**To undo after merging:** ${r.undo}.

_Approve or request changes here; the pipeline reads your review._`;
}

/** The files a run's plan says it will touch, as paths. */
export function plannedFiles(run) {
  const files = (run.plan?.files || []).map((item) => String(item).split(/:\s/)[0].trim().replace(/^`|`$/g, '')).filter((path) => path && !path.includes(' '));
  return files.length ? files : (run.parent ? run.pieceFiles || [] : []);
}

/** Tasks that share files with a merged task and merged after it: they are reverted first, newest first. */
export function dependents(target, runs) {
  const files = new Set((target.delivery?.input?.files || []).map((file) => file.path));
  const mergedAt = target.delivery?.mergedAt || 0;
  return runs
    .filter((run) => run.id !== target.id && run.project?.remote === target.project?.remote && run.pr?.state === 'MERGED' && (run.delivery?.mergedAt || 0) > mergedAt && !run.release?.revert)
    .filter((run) => run.stackOn?.pr === target.pr?.url || (run.delivery?.input?.files || []).some((file) => files.has(file.path)))
    .sort((a, b) => (b.delivery?.mergedAt || 0) - (a.delivery?.mergedAt || 0));
}

// ---- the engine ------------------------------------------------------------------

export class Pipeline {
  /**
   * @param {object} parts
   * @param parts.workflows the workflow engine (lib/workflow.mjs)
   * @param parts.delivery the pipeline's state (DeliveryState)
   * @param parts.board the work board (lib/board.mjs)
   * @param parts.projects project settings (lib/projects.mjs)
   * @param parts.home the data folder (hidden acceptance tests are kept under acceptance/)
   * @param parts.hooks gh(args), git(cwd, args), sh(command, cwd, env): replaceable in tests
   */
  constructor({ workflows, delivery, board, projects, home, hooks = {} }) {
    this.workflows = workflows;
    this.delivery = delivery;
    this.board = board;
    this.projects = projects;
    this.home = home;
    this.hooks = {
      gh: (args, cwd) => exec(GH, args, { timeout: 120_000, cwd }),
      git: (cwd, args, timeout = 120_000) => exec('git', ['-C', cwd, ...args], { timeout }),
      sh: (command, cwd, env = {}, timeout = 20 * 60_000) => shell(command, cwd, env, timeout),
      ...hooks,
    };
    this.jobs = new Map(); // run id + commit: a running check job
    this.busy = false;
  }

  /** A project's pipeline settings ({} when it has none). */
  settings(run) {
    return this.projects.get(run.project?.remote).pipeline || {};
  }

  on(run) {
    return !!this.settings(run).enabled;
  }

  decide(run, action, why, extra = {}) {
    (run.delivery ??= {}).decisions ??= [];
    run.delivery.decisions.push({ at: Date.now(), action, why, commit: run.delivery.result?.commit || null, ruleVersion: run.delivery.result?.ruleVersion || null, ...extra });
    run.delivery.decisions = run.delivery.decisions.slice(-60);
    this.workflows.note(run, `Pipeline: ${why}`);
  }

  async tick(now = Date.now()) {
    // GitHub and the project's commands are asked at most every half minute.
    if (this.busy || now - (this.tickedAt || 0) < 30_000) return;
    this.tickedAt = now;
    this.busy = true;
    try {
      for (const step of ['limits', 'schedule', 'mergeQueue', 'handoffs', 'releases']) await this[step]().catch((error) => console.error(`pipeline ${step}: ${error.message}`));
    } finally {
      this.busy = false;
    }
  }

  // ---- 3. schedule ----

  /** The settings' limits for one more task in a project: why it can't start now, or null. */
  canStart(run) {
    if (!this.on(run)) return null;
    const settings = this.settings(run);
    const files = plannedFiles(run);
    const clash = this.board.collisions({ remote: run.project?.remote, task: run.id, files });
    if (clash.length) return `another task is editing the same files (${clash[0].files.filter((file) => files.some((mine) => file === mine || file.startsWith(mine) || mine.startsWith(file))).slice(0, 3).join(', ') || clash[0].files[0]}): ${this.titleOf(clash[0].task)}`;
    // Tasks with agents at work count; one waiting for its review and merge does not.
    const active = this.workflows.runs.filter((item) => item.id !== run.id && item.project?.remote === run.project?.remote && ACTIVE.has(item.stage) && item.stage !== 'merge');
    const most = Number(settings.maxParallel) || 0;
    if (most && active.length >= most && run.priority !== 'incident') return `${active.length} tasks are already at work in this project, and its limit is ${most}`;
    const domains = policyOf(this.projects.get(run.project?.remote)).domains.filter((domain) => files.some((file) => domain.matchers.some((rule) => rule.test(file))));
    const perDomain = Number(settings.maxPerDomain) || 0;
    for (const domain of perDomain ? domains : []) {
      const busy = active.filter((item) => plannedFiles(item).some((file) => domain.matchers.some((rule) => rule.test(file)))).length;
      if (busy >= perDomain && run.priority !== 'incident') return `${busy} tasks are already at work in ${domain.name}, and its limit is ${perDomain}`;
    }
    const month = Number(settings.costLimitMonth) || 0;
    if (month && this.monthCost(run.project?.remote) >= month) return `this month's cost limit of $${month} is reached`;
    return null;
  }

  titleOf(id) {
    return this.workflows.runs.find((run) => run.id === id)?.title || id;
  }

  /** Claims a task's files on the board when its build starts; the claim ends with the task. */
  claim(run) {
    if (!this.on(run)) return;
    const files = plannedFiles(run);
    if (!files.length) return;
    const domains = policyOf(this.projects.get(run.project?.remote)).domains.filter((domain) => files.some((file) => domain.matchers.some((rule) => rule.test(file))));
    this.board.add({ type: 'claim', author: 'pipeline', task: run.id, remote: run.project?.remote, domain: domains.length === 1 ? domains[0].name : null, content: `${run.title}: editing ${files.slice(0, 6).join(', ')}${files.length > 6 ? ` and ${files.length - 6} more` : ''}`, files });
    if (files.some((file) => /\.(proto|graphql|gql|avsc)$|(^|\/)(openapi|swagger)[^/]*\.(ya?ml|json)$|(^|\/)(contracts?|schemas?)\//i.test(file))) {
      this.board.add({ type: 'contract', author: 'pipeline', task: run.id, remote: run.project?.remote, content: `${run.title} plans to change a contract: ${files.filter((file) => /\.(proto|graphql|gql|avsc)$|openapi|swagger|contract|schema/i.test(file)).slice(0, 4).join(', ')}` });
    }
  }

  /** Queued tasks start in priority order when the limits leave room. */
  async schedule() {
    const queued = startOrder(this.workflows.runs.filter((run) => run.stage === 'queued'));
    for (const run of queued) {
      const why = this.canStart(run);
      if (why) {
        if (run.queued.reason !== why) {
          run.queued.reason = why;
          this.workflows.save();
        }
        continue;
      }
      await this.workflows.dequeue(run);
    }
  }

  // ---- 4. build limits ----

  /** The estimated cost of a run so far, in dollars. */
  costOf(run) {
    return Object.values(run.sessions || {}).reduce((sum, session) => sum + estimateCost(session.tokens || 0, priceOf(session.model) || priceOf(`claude-${session.model}`) || priceOf('claude-opus-5-5')), 0) + (run.spentCost || 0);
  }

  monthCost(remote, now = new Date()) {
    const start = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    return this.workflows.runs.filter((run) => run.project?.remote === remote && run.createdAt >= start).reduce((sum, run) => sum + this.costOf(run), 0);
  }

  /** A task over its cost limit stops with notes and goes to a person; unrelated tasks continue. */
  async limits() {
    for (const run of this.workflows.runs.filter((item) => ACTIVE.has(item.stage) && !item.held && !['merge', 'manual', 'reconsider'].includes(item.stage) && this.on(item))) {
      const limit = (Number(this.settings(run).costLimitTask) || 0) + (run.costAllowance || 0);
      if (!limit) continue;
      const cost = this.costOf(run);
      if (cost < limit) continue;
      await this.workflows.hold(run, `it reached its cost limit (about $${cost.toFixed(2)} of $${limit.toFixed(2)})`);
      this.board.add({ type: 'blocked', author: 'pipeline', task: run.id, remote: run.project?.remote, content: `${run.title} stopped at its cost limit` });
    }
  }

  // ---- 2 and 6. hidden acceptance tests and test strength ----

  /** Where a run's hidden acceptance tests are kept: outside every worktree, so the builder never sees them. */
  acceptanceDir(run) {
    return join(this.home, 'acceptance', run.id);
  }

  acceptanceFiles(run) {
    try {
      return JSON.parse(readFileSync(join(this.acceptanceDir(run), 'manifest.json'), 'utf8')).files || [];
    } catch {
      return [];
    }
  }

  /**
   * The classifier's extra checks for one commit: hidden acceptance tests, coverage and mutation testing.
   * Results are kept per commit; a missing one starts a job and reads as pending until it is done.
   */
  checks(run, head) {
    const settings = this.settings(run);
    if (!this.on(run) || !head || !run.worktree?.path) return {};
    const done = run.delivery?.checks?.[head];
    if (done) return done;
    const key = `${run.id}:${head}`;
    const want = { acceptance: !!(settings.testCommand && this.acceptanceFiles(run).length), coverage: !!settings.coverageCommand, mutation: !!settings.mutationCommand };
    if (!want.acceptance && !want.coverage && !want.mutation) return {};
    if (!this.jobs.has(key)) {
      this.jobs.set(key, this.runChecks(run, head, want).then((result) => {
        run.delivery ??= {};
        run.delivery.checks = { [head]: result }; // only the newest commit's results are kept
        if (run.merge) run.merge.checkedAt = 0; // the classifier looks again at once
        this.workflows.save();
      }).catch((error) => {
        run.delivery ??= {};
        run.delivery.checks = { [head]: { acceptance: want.acceptance ? { error: error.message } : null, coverage: want.coverage ? { error: error.message } : null, mutation: want.mutation ? { error: error.message } : null } };
        this.workflows.save();
      }).finally(() => this.jobs.delete(key)));
    }
    return { acceptance: want.acceptance ? { pending: true } : null, coverage: want.coverage ? { pending: true } : null, mutation: want.mutation ? { pending: true } : null };
  }

  async runChecks(run, head, want) {
    const settings = this.settings(run);
    const base = run.stackOn?.branch || run.base || 'main';
    const out = { acceptance: null, coverage: null, mutation: null };
    const env = { ORCA_BASE: `origin/${base}`, ORCA_COMMIT: head };
    if (want.acceptance) {
      const files = this.acceptanceFiles(run);
      const mergeBase = (await this.hooks.git(run.worktree.path, ['merge-base', `origin/${base}`, head])).stdout.trim();
      const one = async (commit) => {
        const dir = mkdtempSync(join(tmpdir(), 'deck-accept-'));
        try {
          const added = await this.hooks.git(run.worktree.path, ['worktree', 'add', '--detach', dir, commit]);
          if (!added.ok) throw new Error(`could not check out ${commit.slice(0, 9)}: ${added.stderr.trim().split('\n')[0]}`);
          for (const file of files) {
            mkdirSync(dirname(join(dir, file)), { recursive: true });
            cpSync(join(this.acceptanceDir(run), 'files', file), join(dir, file));
          }
          const result = await this.hooks.sh(settings.testCommand.replace('{files}', files.map(quote).join(' ')), dir, env);
          return { code: result.code, output: `${result.stdout}\n${result.stderr}`.trim().slice(-2000) };
        } finally {
          await this.hooks.git(run.worktree.path, ['worktree', 'remove', '--force', dir]).catch(() => null);
          rmSync(dir, { recursive: true, force: true });
        }
      };
      const old = await one(mergeBase || `origin/${base}`);
      const now = await one(head);
      out.acceptance = { base: old.code, head: now.code, files: files.length, output: now.output || old.output };
    }
    const changed = (await this.hooks.git(run.worktree.path, ['diff', '--name-only', `origin/${base}...${head}`])).stdout.trim().split('\n').filter(Boolean);
    const withFiles = { ...env, ORCA_CHANGED_FILES: changed.join('\n') };
    if (want.coverage) {
      const result = await this.hooks.sh(settings.coverageCommand, run.worktree.path, withFiles);
      const found = [...`${result.stdout}\n${result.stderr}`.matchAll(/(\d+(?:\.\d+)?)\s*%/g)].pop();
      out.coverage = found ? { percent: Math.round(Number(found[1])) } : { error: `the coverage command printed no percentage (exit ${result.code})` };
    }
    if (want.mutation) {
      const result = await this.hooks.sh(settings.mutationCommand, run.worktree.path, withFiles);
      out.mutation = { ok: result.code === 0, output: `${result.stdout}\n${result.stderr}`.trim().slice(-1000) };
    }
    return out;
  }

  /** Saves the tester agent's hidden acceptance tests: copies them out of its scratch folder into the data folder. */
  keepAcceptance(run, files) {
    const dir = this.acceptanceDir(run);
    const kept = [];
    for (const file of (files || []).map(String)) {
      if (file.startsWith('/') || file.includes('..')) continue;
      if (existsSync(join(dir, 'files', file))) kept.push(file);
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify({ files: kept, at: Date.now() }, null, 2)}\n`);
    return kept;
  }

  // ---- 7. merge ----

  /** Changes rated auto or proof go to the merge queue, if the project allows automatic merging and its record does. */
  async mergeQueue() {
    for (const run of this.workflows.runs.filter((item) => item.stage === 'merge' && item.pr?.url && item.delivery?.result)) {
      const settings = this.settings(run);
      const r = run.delivery.result;
      if (!this.on(run) || !settings.autoMerge || !['auto', 'proof'].includes(r.lane)) continue;
      if (run.delivery.merge?.commit === r.commit && ['queued', 'merged', 'failed'].includes(run.delivery.merge.outcome)) continue;
      if (this.delivery.stopped) continue;
      if (Date.now() - (r.at || 0) > FRESH_MS) continue; // the classifier is not answering: nothing merges
      const project = this.workflows.runs.filter((item) => item.project?.remote === run.project?.remote);
      const open = gate(project, r.lane, !!settings.skipGates);
      if (!open.open) {
        if (run.delivery.gateNote !== open.why) {
          run.delivery.gateNote = open.why;
          this.decide(run, 'gate', `would merge by itself, but the record does not allow it yet: ${open.why}`);
        }
        continue;
      }
      const status = await this.workflows.hooks.prStatus(run.pr.url).catch(() => null);
      if (!status || status.head !== r.commit) continue; // a new commit needs a new result first
      if (status.checks !== 'SUCCESS') continue;
      const method = ['merge', 'rebase'].includes(settings.mergeMethod) ? settings.mergeMethod : 'squash';
      // --auto: GitHub merges once its own rules are met, through the repository's merge queue when it has one,
      // which tests changes together. --match-head-commit: only the commit that was classified is merged.
      const result = await this.hooks.gh(['pr', 'merge', run.pr.url, `--${method}`, '--auto', '--match-head-commit', r.commit]);
      run.delivery.merge = { commit: r.commit, method, at: Date.now(), outcome: result.ok ? 'queued' : 'failed', error: result.ok ? null : `${result.stderr || result.stdout}`.trim().split('\n')[0].slice(0, 300), lane: r.lane, ruleVersion: r.ruleVersion, agents: Object.fromEntries(Object.entries(run.sessions || {}).map(([role, session]) => [role, session.model || null])) };
      this.decide(run, 'merge', result.ok ? `rated ${r.lane === 'proof' ? 'safe with proof' : 'safe'}, so it went to the merge queue (${method}, commit ${r.commit.slice(0, 9)}, ${open.why})` : `could not be queued to merge: ${run.delivery.merge.error}. A person merges it.`);
    }
  }

  // ---- 6. a person: one named owner gets a one-page summary ----

  async handoffs() {
    for (const run of this.workflows.runs.filter((item) => item.stage === 'merge' && item.pr?.url && item.delivery?.result?.lane === 'person' && this.on(item))) {
      const settings = this.settings(run);
      const r = run.delivery.result;
      const owner = r.owner || settings.owner;
      const backup = r.backup || settings.backupOwner;
      const handoff = run.delivery.handoff;
      if (!owner) continue;
      if (!settings.notifyOwners) continue;
      if (!handoff || handoff.commit !== r.commit) {
        await this.hooks.gh(['pr', 'comment', run.pr.url, '--body', handoffSummary(run)]);
        const asked = await this.hooks.gh(['pr', 'edit', run.pr.url, '--add-reviewer', owner]);
        run.delivery.handoff = { commit: r.commit, owner, at: Date.now(), backupAt: null, error: asked.ok ? null : asked.stderr.trim().split('\n')[0] };
        this.board.add({ type: 'handoff', author: 'pipeline', task: run.id, remote: run.project?.remote, domain: r.domains?.length === 1 ? r.domains[0] : null, content: `${run.title} handed to ${owner}: ${r.reasons[0]}` });
        this.decide(run, 'handoff', `needs a person: ${owner} got a one-page summary on the pull request${asked.ok ? ' and a review request' : ` (the review request failed: ${run.delivery.handoff.error})`}`);
        continue;
      }
      const answered = run.merge?.status?.approved || (run.merge?.status?.changesRequestedAt || 0) > handoff.at;
      if (backup && !handoff.backupAt && !answered && workingMs(handoff.at, Date.now()) >= BACKUP_HOURS * 3600_000) {
        await this.hooks.gh(['pr', 'edit', run.pr.url, '--add-reviewer', backup]);
        await this.hooks.gh(['pr', 'comment', run.pr.url, '--body', `@${owner} has not answered in ${BACKUP_HOURS} working hours, so @${backup} is asked as the backup owner.`]);
        handoff.backupAt = Date.now();
        this.decide(run, 'backup', `${owner} did not answer in ${BACKUP_HOURS} working hours; asked ${backup}, the backup owner`);
      }
    }
  }

  // ---- 8 and 9. release and watch ----

  /** Called when a run's pull request merged: it goes to release when the project has a release command. */
  merged(run) {
    if (!this.on(run) || !this.settings(run).releaseCommand) return false;
    run.release = { state: 'pending', at: Date.now() };
    return true;
  }

  mainPath(run) {
    return this.workflows.repo(run.project?.id).main.path;
  }

  async releases() {
    for (const run of this.workflows.runs.filter((item) => item.stage === 'release' && item.release)) {
      const settings = this.settings(run);
      const release = run.release;
      const env = { ORCA_PR: run.pr?.url || '', ORCA_TITLE: run.title };
      if (release.state === 'pending') {
        const merged = await this.hooks.gh(['pr', 'view', run.pr.url, '--json', 'mergeCommit', '--jq', '.mergeCommit.oid']);
        release.commit = merged.ok ? merged.stdout.trim() : null;
        if (!release.commit) continue;
        const cwd = this.mainPath(run);
        await this.hooks.git(cwd, ['fetch', 'origin']);
        const result = await this.hooks.sh(settings.releaseCommand, cwd, { ...env, ORCA_COMMIT: release.commit, ORCA_STAGE: 'canary' });
        if (!result.ok) {
          release.state = 'failed';
          release.error = `${result.stderr || result.stdout}`.trim().split('\n').slice(-3).join(' ').slice(0, 400);
          this.decide(run, 'release', `the release command failed: ${release.error}. A person looks at it.`);
          continue;
        }
        release.state = 'canary';
        release.startedAt = Date.now();
        this.decide(run, 'release', `released to the small group first (commit ${release.commit.slice(0, 9)}); it moves on after ${Number(settings.healthyDays) || HEALTHY_DAYS} healthy days`);
        continue;
      }
      if (release.state !== 'canary') continue;
      if (settings.watchCommand && Date.now() - (release.watchedAt || 0) >= WATCH_EVERY_MS) {
        release.watchedAt = Date.now();
        const result = await this.hooks.sh(settings.watchCommand, this.mainPath(run), { ...env, ORCA_COMMIT: release.commit });
        const numbers = parseWatch(result.stdout);
        release.last = numbers;
        const worse = result.code === 2 ? ['the watch command reported a regression'] : regressions(this.delivery.baseline(run.project?.remote), numbers, Number(settings.regression) || REGRESSION);
        if (worse.length) {
          release.state = 'regressed';
          release.why = worse.join(', ');
          this.decide(run, 'revert', `a clear regression after the release (${release.why}): the release stops and the change is reverted without waiting for a person`);
          await this.revert(run, `release regression: ${release.why}`);
          continue;
        }
        this.workflows.save();
      }
      const days = Number(settings.healthyDays) || HEALTHY_DAYS;
      if (Date.now() - release.startedAt >= days * 86_400_000) {
        const promote = settings.promoteCommand ? await this.hooks.sh(settings.promoteCommand, this.mainPath(run), { ...env, ORCA_COMMIT: release.commit, ORCA_STAGE: 'everyone' }) : { ok: true };
        if (!promote.ok) {
          release.state = 'failed';
          release.error = `${promote.stderr || promote.stdout}`.trim().split('\n').slice(-3).join(' ').slice(0, 400);
          this.decide(run, 'release', `releasing to everyone failed: ${release.error}. A person looks at it.`);
          continue;
        }
        if (release.last) this.delivery.setBaseline(run.project?.remote, release.last);
        release.state = 'released';
        release.doneAt = Date.now();
        run.stage = 'done';
        this.board.endTask(run.id);
        this.decide(run, 'release', `healthy for ${days} days: released to everyone`);
      }
    }
  }

  // ---- reverting ----

  /**
   * Reverts a merged change with a pull request of its own, reverting the changes that depend on it first,
   * newest to oldest. The revert merges by itself when the project allows automatic merging.
   */
  async revert(run, why, seen = new Set()) {
    if (seen.has(run.id) || run.release?.revert) return;
    seen.add(run.id);
    for (const later of dependents(run, this.workflows.runs)) await this.revert(later, `it depends on "${run.title}", which is being reverted`, seen);
    run.release ??= { state: 'regressed', at: Date.now() };
    const commit = run.release.commit || (await this.hooks.gh(['pr', 'view', run.pr.url, '--json', 'mergeCommit', '--jq', '.mergeCommit.oid'])).stdout.trim();
    if (!commit) return this.decide(run, 'revert', 'could not find the merge commit to revert. A person reverts it.');
    const cwd = this.mainPath(run);
    const base = run.base || 'main';
    const branch = `revert/${(run.worktree?.branch || run.id).replace(/^[^/]+\//, '')}-${Date.now().toString(36).slice(-4)}`;
    const dir = mkdtempSync(join(tmpdir(), 'deck-revert-'));
    try {
      await this.hooks.git(cwd, ['fetch', 'origin', base]);
      const added = await this.hooks.git(cwd, ['worktree', 'add', '-b', branch, dir, `origin/${base}`]);
      if (!added.ok) throw new Error(added.stderr.trim().split('\n')[0]);
      const parents = (await this.hooks.git(dir, ['rev-list', '--parents', '-n', '1', commit])).stdout.trim().split(' ').length - 1;
      const reverted = await this.hooks.git(dir, ['revert', '--no-edit', ...(parents > 1 ? ['-m', '1'] : []), commit]);
      if (!reverted.ok) throw new Error(`git revert did not apply cleanly: ${reverted.stderr.trim().split('\n')[0]}`);
      const pushed = await this.hooks.git(dir, ['push', '-u', 'origin', branch]);
      if (!pushed.ok) throw new Error(`push failed: ${pushed.stderr.trim().split('\n')[0]}`);
      const made = await this.hooks.gh(['pr', 'create', '--base', base, '--head', branch, '--title', `Revert "${run.title}"`, '--body', `Reverts ${run.pr.url} (commit ${commit.slice(0, 9)}).\n\nWhy: ${why}\n\nOpened by the delivery pipeline.`], dir);
      if (!made.ok) throw new Error(`could not open the revert pull request: ${made.stderr.trim().split('\n')[0]}`);
      const url = made.stdout.trim().split('\n').pop();
      run.release.revert = { pr: url, at: Date.now(), why };
      if (this.settings(run).autoMerge && !this.delivery.stopped) await this.hooks.gh(['pr', 'merge', url, '--squash', '--auto']);
      if (['auto', 'proof'].includes(run.delivery?.result?.lane) && !run.delivery.escape) {
        run.delivery.escape = { at: Date.now(), note: why, auto: true };
      }
      run.stage = 'done';
      this.board.endTask(run.id);
      this.decide(run, 'revert', `reverted with ${url}: ${why}`);
    } catch (error) {
      this.decide(run, 'revert', `could not revert: ${error.message}. A person reverts it.`);
    } finally {
      await this.hooks.git(cwd, ['worktree', 'remove', '--force', dir]).catch(() => null);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** A cancelled request: open tasks stop, and its merged parts are removed by revert pull requests. */
  async cleanUp(parent) {
    const pieces = this.workflows.runs.filter((run) => run.parent?.id === parent.id);
    for (const piece of pieces) if (!['done', 'cancelled', 'failed', 'release'].includes(piece.stage)) await this.workflows.cancel({ id: piece.id }).catch(() => null);
    const merged = pieces.filter((piece) => piece.pr?.state === 'MERGED' && !piece.release?.revert).sort((a, b) => (b.delivery?.mergedAt || 0) - (a.delivery?.mergedAt || 0));
    for (const piece of merged) await this.revert(piece, `the request "${parent.title}" was cancelled`);
    return merged.length;
  }

  /** The 5% spot check of automatically merged changes. */
  spot(run) {
    return spotCheck(run.id);
  }

  /** The settings a run is judged by, with the organisation's and the run's own. */
  resolved(run) {
    return resolveSettings(this.delivery.org, this.projects.get(run.project?.remote), run.options?.delivery || {});
  }
}

/** Runs a project's own command (a release, watch, test or coverage command) in a shell. */
function shell(command, cwd, env, timeout) {
  return exec('/bin/sh', ['-c', command], { cwd, timeout, env: { ...process.env, ...env } });
}

const quote = (text) => `'${String(text).replace(/'/g, "'\\''")}'`;
