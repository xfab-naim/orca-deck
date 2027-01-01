import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Stand-ins for the two CLIs: one project with a worktree per branch, one listed pull request (#13), and any other by number.
const ORCA = `#!/usr/bin/env node
const command = process.argv.slice(2, 4).join(' ');
const result = {
  'agent installed': { agents: [{ id: 'claude', name: 'Claude', default: true }] },
  'agent list': { agents: [] },
  'repo list': { repos: [{ id: 'r1', displayName: 'shop-web', path: __dirname, gitRemoteIdentity: { canonicalKey: 'github.com/acme/shop-web' } }] },
  'worktree ps': { worktrees: ['b12', 'b13', 'b14'].map((branch) => ({ worktreeId: branch, path: __dirname, displayName: branch, repo: 'shop-web', repoId: 'r1', branch })) },
  'agent launch': { outcome: { handle: 'term_' + process.pid } },
}[command];
console.log(JSON.stringify(result ? { ok: true, result } : { ok: false, error: { message: 'not in the sample' } }));
`;
const GH = `#!/usr/bin/env node
const args = process.argv.slice(2);
const none = { totalCount: 0, nodes: [] };
const listed = { number: 13, title: 'Fix cart totals', url: 'https://github.com/acme/shop-web/pull/13', repository: { nameWithOwner: 'acme/shop-web' }, author: { login: 'sam' }, headRefName: 'b13', comments: none, reviewRequests: none, myReviews: none, latestReviews: none, commits: none, reviewThreads: none, head: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] } };
if (args[0] === 'pr') console.log(JSON.stringify({ number: Number(args[2]), title: 'Title of ' + args[2], state: 'OPEN', url: 'https://github.com/acme/shop-web/pull/' + args[2], headRefName: 'b' + args[2], headRefOid: 'c1' }));
else if (args[1] === 'user') console.log('sam');
else console.log(JSON.stringify({ data: { search: { nodes: / author:@me/.test(args.at(-1)) ? [listed] : [] } } }));
`;

const freePort = () => new Promise((resolve) => {
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

test('a review, fix and explain keep the title of their pull request, and older records have none', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'deck-title-'));
  writeFileSync(join(home, 'orca'), ORCA, { mode: 0o755 });
  writeFileSync(join(home, 'gh'), GH, { mode: 0o755 });
  writeFileSync(join(home, 'reviews.json'), JSON.stringify([{ key: 'acme/shop-web#9', handle: 'term_old', startedAt: Date.now(), checks: 0, dryRun: false, status: 'running' }]));
  const port = await freePort();
  // HOME too: starting a fix installs its skill in the home folder.
  const env = { ...process.env, HOME: home, QUARTERDECK_HOME: home, PORT: String(port), ORCA_BIN: join(home, 'orca'), GH_BIN: join(home, 'gh'), MAX_MEMORY_PERCENT: '100', MAX_AGENTS: '6' };
  const server = spawn(process.execPath, ['server.mjs', '--serve'], { cwd: new URL('..', import.meta.url), env, stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = new Promise((resolve) => server.once('exit', resolve));
  t.after(async () => {
    server.kill('SIGKILL');
    await exited;
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  await Promise.race([new Promise((resolve) => server.stdout.once('data', resolve)), exited.then(() => assert.fail('the server did not start'))]);

  const url = `http://127.0.0.1:${port}`;
  const token = /deck-token" content="([^"]+)"/.exec(await (await fetch(url)).text())[1];
  const post = async (path, body) => {
    const response = await fetch(url + path, { method: 'POST', headers: { 'x-deck-token': token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json();
    assert.equal(response.status, 200, data.error);
    return data;
  };
  await post('/api/refresh', { source: 'orca' });
  await post('/api/refresh', { source: 'github' });
  await post('/api/action', { type: 'pr.review', key: 'acme/shop-web#12', dryRun: true });
  await post('/api/action', { type: 'pr.fix', key: 'acme/shop-web#13' });
  await post('/api/action', { type: 'pr.explain', key: 'acme/shop-web#14' });

  const { reviews } = await post('/api/live', {});
  assert.deepEqual(reviews.map(({ key, kind, title }) => [key, kind, title]), [
    ['acme/shop-web#9', 'review', null],
    ['acme/shop-web#12', 'review', 'Title of 12'],
    ['acme/shop-web#13', 'fix', 'Fix cart totals'],
    ['acme/shop-web#14', 'explain', 'Title of 14'],
  ]);
});
