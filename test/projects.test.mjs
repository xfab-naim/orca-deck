import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkRule, GENERIC, projectBrief, Projects } from '../lib/projects.mjs';
import { PROMPTS, Workflows } from '../lib/workflow.mjs';

const file = () => join(mkdtempSync(join(tmpdir(), 'deck-')), 'projects.json');

test('project settings are cleaned, kept on disk, and one project is the default', () => {
  const path = file();
  const projects = new Projects(path);
  projects.set('github.com/acme/shop', { about: '  A shop.  ', check: 'nonsense', screenshots: 'both', branchPrefix: 'dana', jiraKeys: 'shop, web x-1', default: true, junk: 'no' });
  projects.set('github.com/acme/api', { tests: 'pytest only', default: true });
  const again = new Projects(path);
  const shop = again.get('github.com/acme/shop');
  assert.equal(shop.about, 'A shop.');
  assert.equal(shop.check, undefined, 'an unknown check is dropped');
  assert.equal(shop.screenshots, 'both');
  assert.equal(shop.branchPrefix, 'dana/');
  assert.deepEqual(shop.jiraKeys, ['SHOP', 'WEB']);
  assert.equal(shop.junk, undefined);
  assert.equal(shop.default, undefined, 'the newer default unmarks the old one');
  assert.equal(again.defaultRemote(), 'github.com/acme/api');
  assert.equal(again.forTicket('web-12'), 'github.com/acme/shop');
  assert.equal(again.forTicket('NOPE-1'), null);
  assert.throws(() => again.set('gitlab.com/x/y', {}), /GitHub remote/);
});

test('the agents get the project settings, and the generic rule where a field is empty', () => {
  const brief = projectBrief({ about: 'A shop.', run: 'npm run dev' }, 'shop');
  assert.match(brief, /A shop\./);
  assert.match(brief, /npm run dev/);
  assert.ok(brief.includes(GENERIC.tests.slice(0, 40)), 'tests fall back to the generic rule');
  assert.match(checkRule({ check: 'terminal' }), /in the terminal/);
  assert.match(checkRule({ screenshots: 'both' }), /light and in dark/);
  assert.doesNotMatch(checkRule({ screenshots: 'none' }), /screenshot/);
});

test("a run's prompts carry its project's settings, and its branches get the project's prefix", async () => {
  const projects = new Projects(file());
  projects.set('github.com/acme/shop', { run: 'make dev PROFILE=beta', branchPrefix: 'dana/' });
  const runs = new Workflows(join(mkdtempSync(join(tmpdir(), 'deck-')), 'runs.json'), () => ({ agents: [], worktrees: [] }), async () => {}, { projects });
  const run = { id: 'wf-a', title: 'task', task: 'the task', stage: 'understand', project: { id: 'r1', name: 'shop', remote: 'github.com/acme/shop' }, options: {}, agents: {}, sessions: {}, rounds: [], log: [] };
  runs.runs = [run];
  runs.setUp = async () => {};
  runs.handle(run, { event: 'understood', title: 'Export', branch: 'feat/export', spec: 'spec' });
  assert.equal(run.branchWanted, 'dana/export');
  assert.equal(runs.prefixed(run, 'dana/x'), 'dana/x', 'a prefix is not added twice');
  run.worktree = { branch: run.branchWanted };
  run.spec = 'spec';
  const build = PROMPTS.build(run);
  assert.match(build, /About this project \(shop\)/);
  assert.match(build, /make dev PROFILE=beta/);
  assert.doesNotMatch(build, /beta build dev profile|make check|pytest|Brave/, 'nothing left from one particular project');
  const other = { ...run, project: { name: 'api', remote: 'github.com/acme/api' } };
  assert.ok(PROMPTS.build(other).includes(GENERIC.run.slice(0, 40)), 'a project with no settings gets the generic rule');
});

test("the project's branch prefix takes the place of a kind prefix instead of doubling it", () => {
  const projects = new Projects(file());
  projects.set('github.com/acme/shop', { branchPrefix: 'feat/' });
  projects.set('github.com/acme/web', { branchPrefix: 'dana/' });
  const runs = new Workflows(join(mkdtempSync(join(tmpdir(), 'deck-')), 'runs.json'), () => ({ agents: [], worktrees: [] }), async () => {}, { projects });
  const named = (name, branch) => runs.prefixed({ project: { name, remote: `github.com/acme/${name}` } }, branch);
  assert.equal(named('shop', 'chore/github-tests'), 'feat/github-tests');
  for (const kind of ['fix', 'bugfix', 'hotfix', 'chore', 'docs', 'refactor', 'test', 'ci']) assert.equal(named('shop', `${kind}/login`), 'feat/login');
  assert.equal(named('web', 'feat/export'), 'dana/export', 'a personal prefix replaces it too');
  assert.equal(named('shop', 'feat/chore/x'), 'feat/chore/x', 'a name that has the project prefix is left alone');
  assert.equal(named('web', 'fix/chore/x'), 'dana/chore/x', 'only one kind prefix is replaced');
  assert.equal(named('shop', 'github-tests'), 'feat/github-tests');
  assert.equal(named('shop', 'feature-x'), 'feat/feature-x');
  assert.equal(named('shop', 'fixes/login'), 'feat/fixes/login');
  assert.equal(named('shop', 'login/fix/x'), 'feat/login/fix/x', 'only the start of the name counts');
  assert.equal(named('api', 'chore/github-tests'), 'chore/github-tests', 'no project prefix, no change');
  assert.equal(named('shop', undefined), undefined);
});

test('how to open the app is kept as url, start and notes, or as the text an older agent sent', async () => {
  const { cleanHowToRun } = await import('../lib/workflow.mjs');
  assert.deepEqual(cleanHowToRun({ url: ' http://127.0.0.1:4599 ', start: 'node server.mjs --serve', notes: '' }), { url: 'http://127.0.0.1:4599', start: 'node server.mjs --serve', notes: '' });
  assert.equal(cleanHowToRun({ url: 'javascript:alert(1)' }), '');
  assert.equal(cleanHowToRun({ url: 'javascript:alert(1)', notes: 'n' }).url, '');
  assert.equal(cleanHowToRun('  Open http://localhost:3000  '), 'Open http://localhost:3000');
  assert.equal(cleanHowToRun(undefined), '');
});
