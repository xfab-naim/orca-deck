import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULTS, ReviewLoop, cleanSettings, pickPullRequests } from '../lib/review-loop.mjs';

const pr = (number, extra = {}) => ({ key: `acme/web#${number}`, repo: 'acme/web', number, title: `PR ${number}`, role: 'reviewer', status: 'needs_review', isDraft: false, head: `sha${number}`, updatedAt: `2026-12-0${number}T10:00:00Z`, ...extra });
const file = () => join(mkdtempSync(join(tmpdir(), 'deck-loop-')), 'loop.json');

test('the loop is off until switched on', () => {
  assert.equal(DEFAULTS.enabled, false);
  assert.equal(new ReviewLoop(file(), { running: () => ({ keys: new Set(), mine: 0 }) }).nextAt, null);
});

test('settings are checked', () => {
  assert.throws(() => cleanSettings({ maxSessions: 0 }), /from 1 to 10/);
  assert.throws(() => cleanSettings({ intervalMinutes: 2 }), /from 5 to 1440/);
  assert.throws(() => cleanSettings({ models: 'opus; rm -rf' }), /not a model id/);
  assert.throws(() => cleanSettings({ statuses: [] }), /at least one/);
  assert.throws(() => cleanSettings({ repos: 'not a repo!' }), /owner\/repo/);
  const set = cleanSettings({ enabled: true, maxSessions: '3', models: 'opus, sonnet,opus', repos: 'https://github.com/acme/web.git' });
  assert.deepEqual([set.enabled, set.maxSessions, set.models, set.repos], [true, 3, ['opus', 'sonnet'], ['acme/web']]);
});

test('a pass picks only what still needs this loop, oldest first', () => {
  const settings = cleanSettings({ statuses: ['needs_review', 're_review'] });
  const prs = [
    pr(3),
    pr(1),
    pr(2, { isDraft: true }),
    pr(4, { role: 'author', status: 'mine_waiting' }),
    pr(5, { status: 'approved' }),
    pr(6, { status: 're_review' }),
    pr(7, { status: 're_review' }),
    pr(8),
  ];
  const { picked, left } = pickPullRequests(prs, { settings, seen: { 'acme/web#6': 'sha6', 'acme/web#7': 'old' }, running: new Set(['acme/web#8']) });
  assert.deepEqual(picked.map((item) => item.number), [1, 3, 7]);
  assert.deepEqual(Object.fromEntries(left.map((item) => [item.key, item.why])), {
    'acme/web#2': 'draft',
    'acme/web#6': 'this commit was already reviewed by the loop',
    'acme/web#8': 'an agent is already on it',
  });
});

test('a pass starts no more than the free sessions, takes models in turn, and never repeats a commit', async () => {
  let busy = 1;
  const started = [];
  const loop = new ReviewLoop(file(), {
    pullRequests: async () => ({ prs: [pr(1), pr(2), pr(3)], discarded: new Set() }),
    running: () => ({ keys: new Set(), mine: busy }),
    start: async (choice) => started.push(choice),
  });
  loop.configure({ enabled: true, maxSessions: 3, models: ['opus', 'sonnet'] });
  assert.ok(loop.nextAt <= Date.now(), 'switching on runs a pass now');
  await loop.tick();
  assert.deepEqual(started.map((item) => [item.key, item.runner.model]), [['acme/web#1', 'opus'], ['acme/web#2', 'sonnet']]);
  assert.match(loop.passes[0].left[0].why, /no free session/);
  assert.ok(loop.nextAt > Date.now() + 29 * 60_000, 'the next pass is one interval away');

  busy = 0;
  loop.runNow();
  await loop.tick();
  assert.deepEqual(started.slice(2).map((item) => [item.key, item.runner.model]), [['acme/web#3', 'opus']]);
});

test('the deck-wide limit stops a pass without marking the pull request reviewed', async () => {
  const loop = new ReviewLoop(file(), {
    pullRequests: async () => ({ prs: [pr(1), pr(2)], discarded: new Set() }),
    running: () => ({ keys: new Set(), mine: 0 }),
    start: async () => {
      throw new Error('6 agents started from here are already at work, and the limit is 6.');
    },
  });
  loop.configure({ enabled: true });
  await loop.tick();
  assert.equal(loop.seen['acme/web#1'], undefined);
  assert.match(loop.passes[0].note, /deck-wide limit/);
});

test('switching off clears the timer and keeps the choice on disk', () => {
  const path = file();
  const hooks = { running: () => ({ keys: new Set(), mine: 0 }) };
  const loop = new ReviewLoop(path, hooks);
  loop.configure({ enabled: true, intervalMinutes: 15 });
  loop.configure({ enabled: false });
  assert.equal(loop.nextAt, null);
  const again = new ReviewLoop(path, hooks);
  assert.deepEqual([again.settings.enabled, again.settings.intervalMinutes], [false, 15]);
  assert.throws(() => again.runNow(), /Switch the review loop on/);
});
