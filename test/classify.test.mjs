import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classify } from '../lib/github.mjs';
import { Lifecycle } from '../lib/lifecycle.mjs';

const ME = 'me';
const commit = (oid, committedDate) => ({ commit: { oid, committedDate, messageHeadline: oid } });
const thread = (authors, extra = {}) => ({
  isResolved: false,
  isOutdated: false,
  path: 'a.js',
  line: 1,
  ...extra,
  comments: { totalCount: authors.length, nodes: authors.map((login) => ({ author: { login }, createdAt: '', url: 'u', bodyText: 'b' })) },
});

function pr(overrides = {}) {
  return {
    number: 7,
    title: 'T',
    url: 'https://github.com/o/r/pull/7',
    isDraft: false,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
    repository: { nameWithOwner: 'o/r' },
    author: { login: 'them' },
    headRefName: 'f',
    baseRefName: 'main',
    headRefOid: 'c3',
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    reviewDecision: null,
    mergeable: 'MERGEABLE',
    reviewRequests: { nodes: [] },
    myReviews: { nodes: [] },
    latestReviews: { nodes: [] },
    head: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
    commits: { totalCount: 3, nodes: [commit('c1', '2026-01-01T01:00:00Z'), commit('c2', '2026-01-01T02:00:00Z'), commit('c3', '2026-01-01T03:00:00Z')] },
    comments: { totalCount: 2 },
    reviewThreads: { totalCount: 0, nodes: [] },
    ...overrides,
  };
}
const review = (state, oid, submittedAt = '2026-01-01T02:30:00Z') => ({ state, submittedAt, url: 'r', commit: { oid } });

test('a requested PR I never reviewed needs a first review', () => {
  const result = classify(pr({ reviewRequests: { nodes: [{ requestedReviewer: { login: ME } }] } }), ME, 'reviewer', true);
  assert.equal(result.status, 'needs_review');
});

test('new commits after my comments mean re-review, with a diff link from my commit', () => {
  const result = classify(pr({ myReviews: { nodes: [review('COMMENTED', 'c2')] } }), ME, 'reviewer', false);
  assert.equal(result.status, 're_review');
  assert.deepEqual(result.commitsSince.map((item) => item.oid), ['c3']);
  assert.equal(result.sinceUrl, 'https://github.com/o/r/pull/7/files/c2..c3');
});

test('no changes since my review means waiting on the author', () => {
  const result = classify(pr({ myReviews: { nodes: [review('CHANGES_REQUESTED', 'c3')] }, reviewThreads: { totalCount: 1, nodes: [thread([ME])] } }), ME, 'reviewer', false);
  assert.equal(result.status, 'waiting_author');
  assert.equal(result.threadStats.open, 1);
});

test('a reply to my thread alone triggers re-review', () => {
  const result = classify(pr({ myReviews: { nodes: [review('COMMENTED', 'c3')] }, reviewThreads: { totalCount: 1, nodes: [thread([ME, 'them'])] } }), ME, 'reviewer', false);
  assert.equal(result.status, 're_review');
  assert.equal(result.threadStats.replied, 1);
});

test('thread states: resolved wins over outdated, and other people’s threads are ignored', () => {
  const threads = [thread([ME], { isResolved: true, isOutdated: true }), thread([ME], { isOutdated: true }), thread(['them', ME])];
  const result = classify(pr({ myReviews: { nodes: [review('COMMENTED', 'c3')] }, reviewThreads: { totalCount: 3, nodes: threads } }), ME, 'reviewer', false);
  assert.deepEqual(result.threadStats, { total: 2, resolved: 1, outdated: 1, replied: 0, open: 0 });
  assert.deepEqual(result.allThreads, { total: 3, resolved: 1 });
  assert.equal(result.commentCount, 2 + 1 + 1 + 2, 'conversation comments plus every thread comment');
});

test('an approved pull request never returns to the review lists', () => {
  const approved = { myReviews: { nodes: [review('APPROVED', 'c2')] } };
  assert.equal(classify(pr(approved), ME, 'reviewer', false).status, 'approved_stale');
  assert.equal(classify(pr(approved), ME, 'reviewer', true).status, 'approved_stale', 're-requested after approval');
  const thenCommented = classify(pr({ myReviews: { nodes: [review('APPROVED', 'c2', '2026-01-01T02:10:00Z'), review('COMMENTED', 'c2')] } }), ME, 'reviewer', false);
  assert.equal(thenCommented.status, 'approved_stale', 'a later comment does not undo the approval');
  assert.equal(thenCommented.approvedByMe, true);
  const thenChanges = classify(pr({ myReviews: { nodes: [review('APPROVED', 'c1', '2026-01-01T01:10:00Z'), review('CHANGES_REQUESTED', 'c2')] } }), ME, 'reviewer', false);
  assert.equal(thenChanges.status, 're_review', 'requesting changes replaces the approval');
  assert.equal(thenChanges.approvedByMe, false);
  assert.equal(classify(pr({ myReviews: { nodes: [review('APPROVED', 'c3')] } }), ME, 'reviewer', false).status, 'approved');
});

test('after a force-push, commits are counted by date and pending reviews are skipped', () => {
  const result = classify(pr({ myReviews: { nodes: [review('COMMENTED', 'gone', '2026-01-01T01:30:00Z'), review('PENDING', 'c3')] } }), ME, 'reviewer', false);
  assert.equal(result.forcePushed, true);
  assert.deepEqual(result.commitsSince.map((item) => item.oid), ['c2', 'c3']);
  assert.equal(result.hasPendingReview, true);
  assert.equal(result.sinceUrl, 'https://github.com/o/r/pull/7/files');
});

test('fix lists what stands in the way: conflicts, failing CI, unresolved threads', () => {
  assert.deepEqual(classify(pr(), ME, 'author', false).fix, { conflicts: false, ci: false, comments: 0 });
  const broken = pr({
    mergeable: 'CONFLICTING',
    head: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] },
    reviewThreads: { totalCount: 3, nodes: [thread(['them']), thread(['them'], { isResolved: true }), thread(['them'], { isOutdated: true })] },
  });
  assert.deepEqual(classify(broken, ME, 'author', false).fix, { conflicts: true, ci: true, comments: 1 });
});

test('my own PR follows GitHub’s review decision', () => {
  assert.equal(classify(pr({ reviewDecision: 'APPROVED' }), ME, 'author', false).status, 'mine_approved');
  assert.equal(classify(pr({ reviewDecision: 'CHANGES_REQUESTED' }), ME, 'author', false).status, 'mine_changes');
  assert.equal(classify(pr(), ME, 'author', false).status, 'mine_waiting');
});

test('lifecycle records first sight, changes and disappearance, and reloads from disk', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'deck-')), 'events.jsonl');
  const life = new Lifecycle(file);
  const agent = (state) => ({ id: 'a', state, stateStartedAt: 1000, tool: null, title: 'A' });
  assert.deepEqual(life.observe([agent('working')], 5000).map((event) => [event.from, event.to, event.at]), [[null, 'working', 1000]]);
  assert.equal(life.observe([agent('working')], 6000).length, 0);
  assert.deepEqual(life.observe([agent('done')], 7000).map((event) => [event.from, event.to, event.at]), [['working', 'done', 7000]]);
  assert.deepEqual(life.observe([], 8000).map((event) => event.to), ['gone']);
  assert.equal(life.observe([], 9000).length, 0);
  assert.equal(new Lifecycle(file).events.length, 0, 'events older than the retention window are dropped on reload');
});

test('parseEvent reads the last json block, fenced or bare', async () => {
  const { parseEvent } = await import('../lib/workflow.mjs');
  assert.deepEqual(parseEvent('Done.\n```json\n{"event":"built","summary":"x"}\n```'), { event: 'built', summary: 'x' });
  assert.equal(parseEvent('first ```json\n{"event":"questions","questions":[]}\n``` then\n```json\n{"event":"understood","spec":"s"}\n```').event, 'understood');
  assert.equal(parseEvent('no fence {"event":"ready","url":"u"}').event, 'ready');
  assert.equal(parseEvent('```json\n{"other":1}\n```'), null);
  assert.equal(parseEvent('nothing here'), null);
});

test('parseEvent is not thrown by code fences in the message or inside the spec', async () => {
  const { parseEvent } = await import('../lib/workflow.mjs');
  const fence = '`'.repeat(3);
  // A fence mentioned in the prose pairs with the json fence; the real block must still be read.
  const prose = `The last copy failed because a "${fence}mermaid" closed the block early.\n\n${fence}json\n{"event":"understood","spec":"s"}\n${fence}`;
  assert.equal(parseEvent(prose)?.event, 'understood');
  // Fences and braces inside the spec's text.
  const inside = `${fence}json\n${JSON.stringify({ event: 'understood', spec: `Draw it:\n${fence}mermaid\ngraph TD; A-->B {x}\n${fence}\nDone.` })}\n${fence}`;
  assert.match(parseEvent(inside)?.spec, /graph TD/);
  // An example event quoted in the spec is not taken for the result.
  const quoted = JSON.stringify({ event: 'understood', spec: 'The agent ends with {"event":"built","summary":"x"}.' });
  assert.equal(parseEvent(`${fence}json\n${quoted}\n${fence}`)?.event, 'understood');
});

test('model names are read from a CLI listing and from the catalogue', async () => {
  const { idsFromCli, idsFromCatalogue, claudeVersions } = await import('../lib/models.mjs');
  const anthropic = { models: { a: { family: 'claude-opus', name: 'Claude Opus 5', release_date: '2026-01-01' }, b: { family: 'claude-opus', name: 'Claude Opus 5.5', release_date: '2026-08-01' }, c: { family: 'claude-haiku', name: 'Claude Haiku 9', status: 'deprecated', release_date: '2027-01-01' } } };
  assert.deepEqual(claudeVersions({ anthropic }), { opus: 'Opus 5.5' });
  assert.deepEqual(idsFromCli('\x1b[1mAvailable models\x1b[0m\n\nanthropic/claude-opus-5-5\nopenai/gpt-6.2-sol  (default)\n\nTip: use --model\n'), ['anthropic/claude-opus-5-5', 'openai/gpt-6.2-sol']);
  const catalogue = { acme: { models: { old: { id: 'a-1', release_date: '2025-01-01' }, gone: { id: 'a-0', status: 'deprecated', release_date: '2026-01-01' }, fresh: { id: 'a-2', release_date: '2026-02-01' } } } };
  assert.deepEqual(idsFromCatalogue(catalogue, { providers: ['acme'] }), ['a-2', 'a-1']);
  assert.deepEqual(idsFromCatalogue(catalogue, { providers: ['acme'], prefixed: true }), ['acme/a-2', 'acme/a-1']);
});

test('the model "auto" gives each step its own model, on Claude only', async () => {
  const { modelFor } = await import('../lib/workflow.mjs');
  const run = (agent, model) => ({ options: { agent, model } });
  assert.equal(modelFor(run('claude', 'auto'), 'builder'), 'opus');
  assert.equal(modelFor(run('claude', 'auto'), 'finisher'), 'sonnet');
  assert.equal(modelFor(run('opencode', 'auto'), 'builder'), null);
  assert.equal(modelFor(run('claude', 'haiku'), 'finisher'), 'haiku');
  assert.equal(modelFor(run('claude', null), 'builder'), null);
});

test('token use is counted per day, once per reply, and averaged over the days with use', async () => {
  const { addLines, summarize, dayOf } = await import('../lib/usage.mjs');
  const now = new Date(2026, 11, 3, 15).getTime();
  const line = (id, at, input, output, read) => JSON.stringify({ timestamp: new Date(at).toISOString(), message: { id, usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: 0 } } });
  const entry = { offset: 0, days: {} };
  addLines(entry, `${line('a', now, 100, 20, 900)}\n${line('a', now, 100, 20, 900)}\n${line('b', now - 2 * 86_400_000, 50, 10, 0)}\n{"half":`);
  assert.deepEqual(entry.days[dayOf(now)], [120, 20, 900, 0]); // no model, no price
  const sum = summarize([entry], now);
  assert.equal(sum.days.length, 7);
  assert.equal(sum.today, 120);
  assert.equal(sum.week, 180);
  assert.equal(sum.averagedOver, 3);
  assert.equal(sum.average, 60);
});

test('a reply is priced by its model, cache writes by how long they last, and fast mode twice', async () => {
  const { costOf } = await import('../lib/prices.mjs');
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);
  // Opus 5.5: $4 in, $20 out, $5 and $8 for 5-minute and 1-hour cache writes, $0.20 for a cache read, per million.
  const usage = { input_tokens: 1e6, output_tokens: 1e6, cache_read_input_tokens: 1e6, cache_creation_input_tokens: 2e6, cache_creation: { ephemeral_5m_input_tokens: 1e6, ephemeral_1h_input_tokens: 1e6 } };
  near(costOf('claude-opus-5-5', usage), 4 + 20 + 0.2 + 5 + 8);
  near(costOf('claude-opus-5-5', { ...usage, speed: 'fast' }), 2 * (4 + 20 + 0.2 + 5 + 8));
  near(costOf('claude-opus-5', { input_tokens: 1e6 }), 5); // not taken for Opus 5.5
  near(costOf('claude-sonnet-5', { cache_creation_input_tokens: 1e6 }), 2.5); // no split: a 5-minute write
  near(costOf('claude-haiku-5-5', { input_tokens: 1000, output_tokens: 1000 }), 0.0006);
  near(costOf('claude-haiku-5-5', { input_tokens: 200_000 }), 0.1); // over 100K: five times the price
  assert.equal(costOf('<synthetic>', usage), null);
});

test('the month and the price are summed per day', async () => {
  const { addLines, summarize, dayOf } = await import('../lib/usage.mjs');
  const now = new Date(2026, 11, 10, 15).getTime();
  const at = (day) => new Date(2026, day[0], day[1], 12).toISOString();
  const line = (id, when, model, input) => JSON.stringify({ timestamp: at(when), message: { id, model, usage: { input_tokens: input, output_tokens: 0 } } });
  const entry = { offset: 0, days: {} };
  addLines(entry, [line('a', [11, 10], 'claude-opus-5-5', 1e6), line('b', [11, 2], 'claude-sonnet-5-5', 1e6), line('c', [10, 30], 'claude-opus-5-5', 1e6), line('d', [11, 10], '<synthetic>', 5)].join('\n') + '\n');
  assert.equal(entry.days[dayOf(now)][3], 4);
  const sum = summarize([entry], now);
  assert.equal(sum.todayCost, 4);
  assert.equal(sum.weekCost, 4); // December 2 is more than seven days back
  assert.deepEqual(sum.month, { tokens: 2e6 + 5, cost: 6, days: 10 });
});

test('a run from before the model could be chosen gets the model its sessions used', async () => {
  const { describeOldRun } = await import('../lib/workflow.mjs');
  assert.deepEqual(describeOldRun({ options: { askBeforePr: true }, sessions: { understand: { model: null }, builder: { model: 'claude-opus-5-5' } } }).options, { askBeforePr: true, agent: 'claude', model: 'opus' });
  assert.equal(describeOldRun({ sessions: {} }).options.model, null);
  assert.equal(describeOldRun({ options: { agent: 'opencode', model: 'opencode/big-pickle' }, sessions: {} }).options.model, 'opencode/big-pickle');
});

test('backgroundOf names the background agents still running when the turn ended', async () => {
  const { backgroundOf } = await import('../lib/workflow.mjs');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const file = join(mkdtempSync(join(tmpdir(), 'bg-')), 'session.jsonl');
  const at = '2026-12-17T18:54:49.000Z';
  const call = (id, name, input) => ({ type: 'assistant', timestamp: at, message: { content: [{ type: 'tool_use', id, name, input }] } });
  const ended = (count) => ({ type: 'system', subtype: 'turn_duration', timestamp: at, ...(count ? { pendingBackgroundAgentCount: count } : {}) });
  const note = (id) => ({ type: 'user', timestamp: at, message: { content: `<task-notification>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status>` } });
  const write = (...entries) => writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n'));

  // A background tester still running: waiting, named.
  write(call('t1', 'Bash', { command: 'npm run dev', run_in_background: true }), call('t2', 'Agent', { description: 'E2E test' }), ended(1));
  assert.deepEqual(backgroundOf(file).map((item) => item.name), ['E2E test']);
  // A background command alone (a dev server, say) never counts.
  write(call('t1', 'Bash', { command: 'npm run dev', run_in_background: true }), ended(0));
  assert.deepEqual(backgroundOf(file), []);
  // Once it reported and the agent is working again, nothing is pending.
  write(call('t2', 'Agent', { description: 'E2E test' }), ended(1), note('t2'));
  assert.deepEqual(backgroundOf(file), []);
  // Counted but the call cannot be matched: still waiting, without a name.
  write(ended(2));
  assert.equal(backgroundOf(file).length, 1);
  assert.deepEqual(backgroundOf(join(tmpdir(), 'no-such-file.jsonl')), []);
});
