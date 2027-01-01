// Builds dist/quarterdeck: one executable holding Node, the code and the page.
// Needs Node 25.5 or newer and, only while building, esbuild (fetched by npx).
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DIST = join(ROOT, 'dist');
const sh = (cmd, args) => execFileSync(cmd, args, { cwd: ROOT, stdio: 'inherit' });
mkdirSync(DIST, { recursive: true });

// 1. One CommonJS file from all modules.
sh(process.env.ESBUILD || 'npx', [...(process.env.ESBUILD ? [] : ['--yes', 'esbuild']), 'bin/quarterdeck.mjs', '--bundle', '--platform=node', '--format=cjs', '--log-level=warning', '--log-override:empty-import-meta=silent', '--outfile=dist/quarterdeck.cjs']);

// 2. The files the server reads at run time travel inside the executable.
const files = (folder) => readdirSync(join(ROOT, folder)).flatMap((name) => (statSync(join(ROOT, folder, name)).isDirectory() ? files(join(folder, name)) : [join(folder, name)]));
const assets = Object.fromEntries([...files('public'), ...files('skills'), ...files('app'), 'lib/speech-worker.mjs', 'package.json'].map((path) => [relative(ROOT, join(ROOT, path)).replaceAll('\\', '/'), path]));
const output = join('dist', process.platform === 'win32' ? 'quarterdeck.exe' : 'quarterdeck');
writeFileSync(join(DIST, 'sea-config.json'), JSON.stringify({ main: 'dist/quarterdeck.cjs', output, disableExperimentalSEAWarning: true, assets }, null, 2));

// 3. Node writes the executable; macOS only runs it once it is signed.
// Homebrew's Node cannot do this; NODE_FOR_BINARY points at an official build from nodejs.org.
const node = process.env.NODE_FOR_BINARY || process.execPath;
try {
  execFileSync(node, ['--build-sea', 'dist/sea-config.json'], { cwd: ROOT, stdio: ['ignore', 'inherit', 'pipe'] });
} catch (error) {
  const said = String(error.stderr || error.message).trim();
  console.error(said.includes('disabled') ? `${node} was built without single-executable support (Homebrew's Node is).\nDownload Node from https://nodejs.org and run again with NODE_FOR_BINARY=/path/to/that/bin/node` : said);
  process.exit(1);
}
if (process.platform === 'darwin') sh('codesign', ['--sign', '-', '--force', output]);
console.log(`Built ${output} (${Math.round(statSync(join(ROOT, output)).size / 1e6)} MB)`);
