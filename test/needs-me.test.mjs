import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runNeedsMe } from '../public/needs-me.js';

const held = { from: 'build', why: 'It used $5 of $5', at: 1 };

test('a run waiting for the user counts', () => {
  for (const stage of ['questions', 'plan', 'split', 'manual', 'reconsider']) assert.equal(runNeedsMe({ stage }), true, stage);
});

test('a run at work, waiting for something else or ended does not count', () => {
  for (const stage of ['understand', 'acceptance', 'queued', 'waiting', 'setup', 'build', 'selftest', 'pr', 'review', 'fix', 'finish', 'merge', 'prfix', 'release', 'parent', 'done', 'cancelled', 'failed']) {
    assert.equal(runNeedsMe({ stage }), false, stage);
  }
});

test('a stuck run or one whose session is lost does not count', () => {
  assert.equal(runNeedsMe({ stage: 'build', stuck: 'The agent is blocked', live: { state: 'blocked' } }), false);
  assert.equal(runNeedsMe({ stage: 'build', live: null }), false);
});

test('a run stopped at its cost limit counts until it ends', () => {
  assert.equal(runNeedsMe({ stage: 'build', held }), true);
  for (const stage of ['done', 'cancelled', 'failed']) assert.equal(runNeedsMe({ stage, held }), false, stage);
});

test('a pull request left to the user counts while it still needs something', () => {
  const needs = ['CI fails.'];
  assert.equal(runNeedsMe({ stage: 'merge', merge: { gaveUp: true, needs } }), true);
  assert.equal(runNeedsMe({ stage: 'merge', merge: { gaveUp: true, needs: [] } }), false);
  assert.equal(runNeedsMe({ stage: 'merge', merge: { gaveUp: true } }), false);
  assert.equal(runNeedsMe({ stage: 'merge', merge: { gaveUp: false, needs } }), false);
  assert.equal(runNeedsMe({ stage: 'prfix', merge: { gaveUp: true, needs } }), false);
});
