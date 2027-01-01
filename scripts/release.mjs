// Makes a release: npm run release -- patch | minor | major | <x.y.z>
//
// 1. Checks that main is clean, in step with GitHub, and that the tests pass.
// 2. Raises the version in package.json and moves the changelog's "Unreleased" notes under the new
//    version (skipped when package.json already has that version and its notes, as for the first release).
// 3. Commits "Release vX.Y.Z", tags it vX.Y.Z, pushes both, and makes a GitHub release with those notes.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const sh = (cmd, args, options = {}) => String(execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', ...options }) ?? '').trim();
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const PACKAGE = join(ROOT, 'package.json');
const CHANGELOG = join(ROOT, 'CHANGELOG.md');
const pkg = JSON.parse(readFileSync(PACKAGE, 'utf8'));
const current = pkg.version;
const asked = process.argv[2];
if (!asked) fail('Say which release: npm run release -- patch | minor | major | <x.y.z>');

const [major, minor, patch] = current.split('.').map(Number);
const version = { patch: `${major}.${minor}.${patch + 1}`, minor: `${major}.${minor + 1}.0`, major: `${major + 1}.0.0` }[asked] || asked;
if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`Not a version: ${version}`);
const tag = `v${version}`;

// Only from a clean main that matches GitHub, so the release is exactly what is pushed.
if (sh('git', ['rev-parse', '--abbrev-ref', 'HEAD']) !== 'main') fail('Release from main.');
if (sh('git', ['status', '--porcelain', '--untracked-files=no'])) fail('Commit or put away your changes first.');
sh('git', ['fetch', '--quiet', '--tags', 'origin']);
if (sh('git', ['rev-parse', 'HEAD']) !== sh('git', ['rev-parse', 'origin/main'])) fail('main is not the same as origin/main: pull or push first.');
if (sh('git', ['tag', '--list', tag])) fail(`${tag} exists already.`);

console.log('Running the tests...');
try {
  sh('npm', ['test'], { stdio: 'inherit' });
} catch {
  fail('The tests fail; no release.');
}

let changelog = readFileSync(CHANGELOG, 'utf8');
const section = (name) => {
  const start = changelog.indexOf(`\n## ${name}`);
  if (start < 0) return null;
  const body = changelog.indexOf('\n', start + 1) + 1;
  const end = changelog.indexOf('\n## ', body);
  return { start, body, end: end < 0 ? changelog.length : end, text: changelog.slice(body, end < 0 ? changelog.length : end).trim() };
};

if (version !== current) {
  const unreleased = section('Unreleased');
  if (!unreleased?.text) fail('The changelog has nothing under "## Unreleased": write what changed first.');
  const date = new Date().toISOString().slice(0, 10);
  changelog = `${changelog.slice(0, unreleased.body)}\n## ${version} - ${date}\n\n${unreleased.text}\n${changelog.slice(unreleased.end)}`;
  writeFileSync(CHANGELOG, changelog);
  pkg.version = version;
  writeFileSync(PACKAGE, `${JSON.stringify(pkg, null, 2)}\n`);
  sh('git', ['add', 'package.json', 'CHANGELOG.md']);
  sh('git', ['commit', '--quiet', '-m', `Release ${tag}`]);
}
const notes = section(`${version} `)?.text;
if (!notes) fail(`The changelog has no section for ${version}.`);

sh('git', ['tag', '-a', tag, '-m', `Quarterdeck ${tag}`]);
sh('git', ['push', '--quiet', 'origin', 'main', tag]);
const url = sh(process.env.GH_BIN || 'gh', ['release', 'create', tag, '--title', `Quarterdeck ${tag}`, '--notes', notes, '--verify-tag']);
console.log(`Released ${tag}: ${url}`);
