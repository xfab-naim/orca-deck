import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRemote, canonicalRemote } from '../lib/orca.mjs';

const ssh = (alias) => (alias === 'github-work' ? 'github.com' : null);

test('parseRemote reads SSH, scp-like and HTTPS remotes', () => {
  assert.deepEqual(parseRemote('git@github-work:my-org/my-repo.git'), { host: 'github-work', path: 'my-org/my-repo', ssh: true });
  assert.deepEqual(parseRemote('ssh://git@github-work:22/my-org/my-repo'), { host: 'github-work', path: 'my-org/my-repo', ssh: true });
  assert.deepEqual(parseRemote('https://github.com/acme/shop.git'), { host: 'github.com', path: 'acme/shop', ssh: false });
  assert.equal(parseRemote(''), null);
  assert.equal(parseRemote('not a remote'), null);
});

test('an SSH host alias is matched through its real host', () => {
  const identity = { canonicalKey: 'github-work/my-org/my-repo', remoteUrl: 'git@github-work:my-org/my-repo.git' };
  const result = canonicalRemote(identity, { resolve: ssh });
  assert.equal(result.remote, 'github.com/my-org/my-repo');
  assert.equal(result.alias, 'github-work');
  assert.equal(result.via, 'ssh');
});

test('the host picked in the settings wins over ~/.ssh/config', () => {
  const identity = { canonicalKey: 'github-work/my-org/my-repo', remoteUrl: 'git@github-work:my-org/my-repo.git' };
  assert.equal(canonicalRemote(identity, { hosts: { 'github-work': 'github.example.com' }, resolve: ssh }).remote, 'github.example.com/my-org/my-repo');
  assert.equal(canonicalRemote(identity, { hosts: { 'github-work': 'github-work' }, resolve: ssh }).remote, 'github-work/my-org/my-repo');
});

test('ordinary remotes are unchanged, and HTTPS hosts are never resolved', () => {
  let asked = 0;
  const resolve = () => { asked += 1; return 'elsewhere'; };
  assert.equal(canonicalRemote({ canonicalKey: 'github.com/acme/shop', remoteUrl: 'https://github.com/acme/shop.git' }, { resolve }).remote, 'github.com/acme/shop');
  assert.equal(asked, 0);
  assert.equal(canonicalRemote({ canonicalKey: 'github.com/acme/shop' }, { resolve }).remote, 'github.com/acme/shop');
});
