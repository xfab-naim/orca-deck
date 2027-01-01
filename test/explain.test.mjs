import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { explainPrompt, explainerPath, explainerState, postExplainer, readExplainer, stampHead } from '../lib/explain.mjs';

const pr = { key: 'acme/shop-web#123', repo: 'acme/shop-web', number: 123, url: 'https://github.com/acme/shop-web/pull/123', head: 'abc1234def5678' };
const home = () => mkdtempSync(join(tmpdir(), 'deck-explain-'));
const write = (dir, text) => {
  const file = explainerPath(dir, pr.key);
  mkdirSync(join(dir, 'explainers'), { recursive: true });
  writeFileSync(file, text);
  return file;
};

test('the prompt names the five sections in order, the head, the file and the limits', () => {
  const text = explainPrompt(pr, '/tmp/deck/explainers/acme-shop-web-123.md');
  const headings = ['## In one paragraph', '## Reading order', '## Diagrams', '## The tricky parts', '## How to try it'];
  const at = headings.map((heading) => text.indexOf(heading));
  assert.ok(at.every((index) => index >= 0), 'every heading is named');
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'in order');
  assert.match(text, /abc1234def5678/);
  assert.match(text, /<!-- head: abc1234def5678 -->/);
  assert.match(text, /\/tmp\/deck\/explainers\/acme-shop-web-123\.md/);
  assert.match(text, /about one screen/);
  assert.match(text, /post no comments/);
  assert.match(text, /make no commits/);
  assert.match(text, /push nothing/);
  assert.match(text, /reviews/);
});

test('the explainer lives under the home folder', () => {
  assert.equal(explainerPath('/x/home', 'acme/shop-web#123'), join('/x/home', 'explainers', 'acme-shop-web-123.md'));
  assert.throws(() => explainerPath('/x/home', 'not a key'), /project and a pull request number/);
});

test('the head marker is read, and added once when missing', () => {
  const dir = home();
  assert.equal(readExplainer(dir, pr.key), null);
  const file = write(dir, '## In one paragraph\nText.\n');
  assert.equal(readExplainer(dir, pr.key).head, null);
  assert.equal(stampHead(file, 'abc1234def5678'), true);
  assert.equal(stampHead(file, 'fff0000'), false, 'not added twice');
  assert.equal(readFileSync(file, 'utf8'), '<!-- head: abc1234def5678 -->\n## In one paragraph\nText.\n');
  const read = readExplainer(dir, pr.key);
  assert.equal(read.head, 'abc1234def5678');
  assert.ok(read.at > 0);
});

test('an explainer is current, stale, or not there', () => {
  assert.equal(explainerState(null, pr), null);
  assert.equal(explainerState({ head: pr.head }, pr), 'current');
  assert.equal(explainerState({ head: 'old0000' }, pr), 'stale');
});

test('posting needs confirm: true, then runs gh pr comment once', async () => {
  const dir = home();
  const calls = [];
  const gh = async (args) => {
    const file = args[args.indexOf('--body-file') + 1];
    calls.push({ args, body: readFileSync(file, 'utf8'), file });
    return { ok: true, stdout: 'https://github.com/acme/shop-web/pull/123#issuecomment-1\n', stderr: '' };
  };
  write(dir, '<!-- head: abc1234def5678 -->\n## In one paragraph\nText.\n');
  for (const confirm of [undefined, false, 'true', 1]) {
    await assert.rejects(postExplainer({ key: pr.key, confirm, home: dir, gh }), (error) => error.status === 400);
  }
  assert.equal(calls.length, 0, 'gh is never called without confirming');
  await assert.rejects(postExplainer({ key: 'acme/shop-web#9', confirm: true, home: dir, gh }), /no explainer/);
  assert.equal(calls.length, 0);

  await postExplainer({ key: pr.key, confirm: true, home: dir, gh });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args.slice(0, 5), ['pr', 'comment', '123', '--repo', 'acme/shop-web']);
  assert.equal(calls[0].body, '**PR explainer** for abc1234, generated with Quarterdeck.\n<!-- head: abc1234def5678 -->\n## In one paragraph\nText.\n');
  assert.equal(existsSync(calls[0].file), false, 'the temporary file is removed');
});
