import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanAnswer, guides, promptFor, safePictures, translate } from '../lib/translate.mjs';

const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), 'deck-tr-'));
  writeFileSync(join(dir, 'CLAUDE.md'), '# Shop\nRun tests with npm test.\n');
  return dir;
};
const gitList = (paths) => async (cmd, args) => (cmd === 'git' ? { ok: true, stdout: paths.join('\n') } : { ok: false });

test('guides reads the root instruction files and lists the others', async () => {
  const dir = repo();
  const found = await guides(dir, gitList(['CLAUDE.md', 'web/AGENTS.md', 'api/CLAUDE.md']));
  assert.deepEqual(found.files.map((file) => file.name), ['CLAUDE.md']);
  assert.match(found.files[0].text, /npm test/);
  assert.deepEqual(found.others, ['web/AGENTS.md', 'api/CLAUDE.md']);
});

test('the prompt carries the task, the files, the pictures and a change request', () => {
  const first = promptFor({ task: 'add csv export', about: 'A shop', files: [{ name: 'CLAUDE.md', text: 'Run npm test' }], others: ['web/AGENTS.md'], pictures: ['/x/a.png'] });
  assert.match(first, /add csv export/);
  assert.match(first, /<file path="CLAUDE.md">\nRun npm test/);
  assert.match(first, /web\/AGENTS.md/);
  assert.match(first, /\/x\/a.png/);
  assert.match(first, /A shop/);
  assert.match(first, /Write the brief\.$/);
  const again = promptFor({ task: 'add csv export', draft: 'CSV export\n\nGoal: ...', change: 'leave out the admin page', files: [], others: [] });
  assert.match(again, /<draft>\nCSV export/);
  assert.match(again, /leave out the admin page/);
  assert.match(again, /no CLAUDE.md or AGENTS.md/);
});

test('cleanAnswer needs a brief and keeps lists of strings', () => {
  assert.throws(() => cleanAnswer({ prompt: ' ' }), /no brief/);
  assert.deepEqual(cleanAnswer({ prompt: ' A\nB ', changes: ['x', 3, ''], questions: null }), { prompt: 'A\nB', changes: ['x'], questions: [] });
});

test('only pictures saved by the dashboard are passed on', () => {
  const folder = mkdtempSync(join(tmpdir(), 'deck-att-'));
  mkdirSync(join(folder, 'in'));
  writeFileSync(join(folder, 'in', 'a.png'), '');
  assert.deepEqual(safePictures([join(folder, 'in', 'a.png'), '/etc/passwd', join(folder, '..', 'x.png'), join(folder, 'missing.png'), 5], folder), [join(folder, 'in', 'a.png')]);
  assert.deepEqual(safePictures('nope', folder), []);
});

test('translate runs Claude Code read-only in the checkout and returns the checked answer', async () => {
  const dir = repo();
  let call;
  const exec = async (cmd, args, opts) => {
    if (cmd === 'git') return { ok: true, stdout: 'CLAUDE.md\n' };
    call = { args, opts };
    return { ok: true, stdout: JSON.stringify({ structured_output: { prompt: 'CSV export\n\nGoal: export orders.', changes: ['Assumed the orders page'], questions: ['Which columns?'] } }) };
  };
  const answer = await translate({ task: 'csv export pls', dir, exec });
  assert.equal(answer.prompt, 'CSV export\n\nGoal: export orders.');
  assert.deepEqual(answer.questions, ['Which columns?']);
  assert.equal(call.opts.cwd, dir);
  assert.equal(call.args[call.args.indexOf('--tools') + 1], 'Read,Grep,Glob');
  assert.match(call.args[1], /Run tests with npm test/);
  await assert.rejects(translate({ task: ' ', dir, exec }), /Describe the task/);
  await assert.rejects(translate({ task: 'x', dir, exec: async (cmd) => (cmd === 'git' ? { ok: true, stdout: '' } : { ok: true, stdout: JSON.stringify({ is_error: true, result: 'Not logged in' }) }) }), /Not logged in/);
});
