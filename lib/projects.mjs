// Project settings: what the workflow needs to know about one repository, set by the user
// on the dashboard. Kept in projects.json in the data folder, keyed by the repository's
// GitHub remote ("github.com/owner/repo"), which stays the same when Orca adds a project again.
//
// Every field is optional. An empty field means the agents work it out from the repository
// (README, AGENTS.md / CLAUDE.md, package scripts, Makefile) with the generic rule below.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOME } from './home.mjs';

export const CHECKS = ['ui', 'terminal', 'api'];
export const SHOTS = ['none', 'light', 'both'];
const TEXTS = ['about', 'run', 'tests', 'browser', 'skills', 'review', 'sensitivePaths', 'rules'];
// The delivery pipeline's lanes a type of change can be set to (lib/delivery.mjs).
const LANE_CHOICES = ['auto', 'proof', 'person'];
const LIMIT = 4000;

/** What a project with no settings uses. */
export const GENERIC = {
  run: 'Work out from the repository (README, AGENTS.md / CLAUDE.md, package scripts, Makefile) how to start the app for development. Use a development profile or a throwaway data folder, never the user\'s everyday one.',
  tests: 'Run only the tests that cover what you changed. Never run the whole suite locally (no full test run, no full UI or end-to-end suite, no parallel shards); the complete run is CI\'s job. Quick static checks (types, lint, format) are fine.',
  browser: 'If a browser is needed, open a NEW browser window with its own remote debugging port and its own temporary user data directory, and drive that; never touch the user\'s existing browser windows or profile.',
};

export class Projects {
  constructor(file = join(HOME, 'projects.json')) {
    this.file = file;
    try {
      this.all = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    } catch {
      this.all = {};
    }
  }

  save() {
    writeFileSync(this.file, `${JSON.stringify(this.all, null, 2)}\n`);
  }

  /** The settings of one project by its remote; {} when it has none. */
  get(remote) {
    return (remote && this.all[remote]) || {};
  }

  /** The remote of the project the user marked as the default, if any. */
  defaultRemote() {
    return Object.keys(this.all).find((remote) => this.all[remote].default) || process.env.WORKFLOW_REPO || null;
  }

  /** The project a Jira ticket belongs to, from the Jira project keys each project lists. */
  forTicket(key) {
    const prefix = String(key || '').split('-')[0].toUpperCase();
    return prefix ? Object.keys(this.all).find((remote) => (this.all[remote].jiraKeys || []).includes(prefix)) || null : null;
  }

  /** Stores the settings the user entered for a project, cleaned. Making one the default unmarks the rest. */
  set(remote, input = {}) {
    if (!/^github\.com\/[\w.-]+\/[\w.-]+$/.test(remote || '')) throw Object.assign(new Error('A project needs a GitHub remote'), { status: 400 });
    const clean = { updatedAt: Date.now() };
    for (const field of TEXTS) {
      const value = typeof input[field] === 'string' ? input[field].trim().slice(0, LIMIT) : '';
      if (value) clean[field] = value;
    }
    if (CHECKS.includes(input.check)) clean.check = input.check;
    if (SHOTS.includes(input.screenshots)) clean.screenshots = input.screenshots;
    const prefix = typeof input.branchPrefix === 'string' ? input.branchPrefix.trim().replace(/[^\w./-]/g, '') : '';
    if (prefix) clean.branchPrefix = prefix.endsWith('/') ? prefix : `${prefix}/`;
    const keys = (Array.isArray(input.jiraKeys) ? input.jiraKeys : String(input.jiraKeys || '').split(/[\s,]+/))
      .map((key) => String(key).trim().toUpperCase())
      .filter((key) => /^[A-Z][A-Z0-9_]+$/.test(key));
    if (keys.length) clean.jiraKeys = [...new Set(keys)];
    for (const flag of ['askBeforePr', 'skipManual', 'approvePlan']) if (input[flag]) clean[flag] = true;
    const level = Number(input.autonomyLevel);
    if (Number.isInteger(level) && level >= 1 && level <= 5) clean.autonomyLevel = level;
    const overrides = Object.fromEntries(Object.entries(input.laneOverrides && typeof input.laneOverrides === 'object' ? input.laneOverrides : {}).filter(([type, lane]) => /^[a-zA-Z]+$/.test(type) && LANE_CHOICES.includes(lane)));
    if (Object.keys(overrides).length) clean.laneOverrides = overrides;
    const pipeline = cleanPipeline(input.pipeline);
    if (Object.keys(pipeline).length) clean.pipeline = pipeline;
    if (input.default) {
      for (const other of Object.values(this.all)) delete other.default;
      clean.default = true;
    }
    this.all[remote] = clean;
    this.save();
    return clean;
  }

  remove(remote) {
    delete this.all[remote];
    this.save();
  }
}

/**
 * The block every agent of a run gets about its project: what the user wrote in the
 * project's settings, with the generic rule for whatever was left empty.
 */
export function projectBrief(settings = {}, name = '') {
  const lines = [`About this project${name ? ` (${name})` : ''}, from its settings on the dashboard. These come from the user and win over the general rules where they differ:`];
  if (settings.about) lines.push(`- What it is and how work is done here:\n${indent(settings.about)}`);
  lines.push(`- How to start the app for testing:\n${indent(settings.run || GENERIC.run)}`);
  lines.push(`- Tests:\n${indent(settings.tests || GENERIC.tests)}`);
  if (settings.skills) lines.push(`- Skills and tools to use:\n${indent(settings.skills)}`);
  return lines.join('\n');
}

/** How the self-test and the bug hunter check the change, by the project's setting. */
export function checkRule(settings = {}) {
  const shots = settings.screenshots === 'none' ? '' : ` Take a screenshot of each screen the change touches${settings.screenshots === 'both' ? ', in light and in dark mode' : ''}.`;
  if (settings.check === 'terminal') return 'in the terminal, as a user of the command line would: run the commands the change touches, with real input, and read their output. Show the commands and their output instead of screenshots.';
  if (settings.check === 'api') return 'by calling the API or service the way its clients do (real requests against a running instance), and reading the responses. Show the requests and responses instead of screenshots.';
  return `through the UI, as a user. Start the app, navigate to the feature the way a user would (from the app's first screen, through its menus, tabs and buttons, not by opening a deep link or calling the code or API directly), do each check by clicking and typing, and read the result on the screen.${shots} Only what has no UI (a CLI, a background job, an API with no screen) is checked another way, and the brief says so.`;
}

/**
 * The delivery pipeline's settings of a project, cleaned. Everything that acts outside the dashboard
 * (merging, comments and review requests, release commands) is off unless it is set here.
 */
export function cleanPipeline(input) {
  if (!input || typeof input !== 'object') return {};
  const out = {};
  for (const flag of ['enabled', 'autoMerge', 'notifyOwners', 'skipGates']) if (input[flag]) out[flag] = true;
  for (const field of ['testCommand', 'coverageCommand', 'mutationCommand', 'releaseCommand', 'promoteCommand', 'watchCommand']) {
    const value = typeof input[field] === 'string' ? input[field].trim().slice(0, 1000) : '';
    if (value) out[field] = value;
  }
  if (typeof input.domains === 'string' && input.domains.trim()) out.domains = input.domains.trim().slice(0, 4000);
  for (const field of ['owner', 'backupOwner']) {
    const login = typeof input[field] === 'string' ? input[field].trim().replace(/^@/, '') : '';
    if (/^[\w.-]+(\/[\w.-]+)?$/.test(login)) out[field] = login;
  }
  if (['squash', 'merge', 'rebase'].includes(input.mergeMethod)) out.mergeMethod = input.mergeMethod;
  if (['opus', 'sonnet', 'haiku', 'fable'].includes(input.reviewerModel)) out.reviewerModel = input.reviewerModel;
  for (const [field, most] of [['maxParallel', 50], ['maxPerDomain', 50], ['healthyDays', 60], ['costLimitTask', 10_000], ['costLimitMonth', 1_000_000]]) {
    const value = Number(input[field]);
    if (Number.isFinite(value) && value > 0) out[field] = Math.min(value, most);
  }
  const regression = Number(input.regression);
  if (Number.isFinite(regression) && regression > 0 && regression < 10) out.regression = regression;
  return out;
}

const indent = (text) => text.split('\n').map((line) => `  ${line}`).join('\n');
