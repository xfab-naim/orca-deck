// Model names to offer for each agent program. Claude Code takes family names
// that always mean its newest model. For the others the names are looked up: an
// agent's own CLI is asked when it can list models, and otherwise the public
// catalogue at models.dev (the one opencode itself uses) is read.
// Nothing about the user or the project is sent; the catalogue is a plain GET.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run } from './exec.mjs';
import { HOME } from './home.mjs';

const CATALOGUE = process.env.MODELS_URL || 'https://models.dev/api.json';
const CACHE = join(HOME, 'models.json');
const FRESH_MS = 12 * 60 * 60_000;
const MOST = 12; // per agent: the newest ones, not the back catalogue

// Claude Code has no command that lists models. Its own /model picker offers these
// names, and each always means the newest model of that family, so nothing goes stale.
// The order and the notes are those of that picker; an empty model is its "Default (recommended)".
const CLAUDE = [
  ['opus', 'For complex work and everyday tasks'],
  ['fable', 'For your toughest challenges'],
  ['sonnet', 'Most efficient for simpler tasks'],
  ['haiku', 'Fastest for quick answers'],
];
const CLAUDE_AGENTS = new Set(['claude', 'claude-agent-teams']);
const title = (word) => word[0].toUpperCase() + word.slice(1);

/** "Opus 5.5" for "opus": the newest model of each Claude family, from the catalogue. */
export function claudeVersions(catalogue) {
  const versions = {};
  for (const [family] of CLAUDE) {
    const newest = Object.values(catalogue.anthropic?.models || {})
      .filter((model) => model.family === `claude-${family}` && model.status !== 'deprecated')
      .sort((a, b) => String(b.release_date || '').localeCompare(String(a.release_date || '')))[0];
    if (newest?.name) versions[family] = newest.name.replace(/^Claude\s+/, '');
  }
  return versions;
}

// Which catalogue provider an agent's models come from, and how the agent wants the id written.
const FROM_CATALOGUE = {
  codex: { providers: ['openai'] },
  antigravity: { providers: ['google'] },
  gemini: { providers: ['google'] },
  // opencode names a model "provider/model" and can use any provider; these are the common ones.
  opencode: { providers: ['opencode', 'anthropic', 'openai', 'google'], prefixed: true },
};

// Agents that can list the models the signed-in account may really use.
const FROM_CLI = {
  opencode: ['opencode', ['models']],
  cursor: ['cursor-agent', ['models']],
};

let cache = { at: 0, models: {}, claude: {} };
try {
  if (existsSync(CACHE)) cache = JSON.parse(readFileSync(CACHE, 'utf8'));
} catch {
  /* a damaged cache is rebuilt */
}
let loading = null;

/** Model ids from the text a CLI prints: one id per line, with any decoration around it dropped. */
export function idsFromCli(text) {
  const ids = [];
  for (const line of String(text).replace(/\x1b\[[0-9;]*m/g, '').split('\n')) {
    const word = line.trim().split(/\s+/)[0] || '';
    if (/^[a-z0-9][\w.:/@[\]-]*$/i.test(word) && /[\d/-]/.test(word) && !ids.includes(word)) ids.push(word);
  }
  return ids;
}

/** The newest usable models of the given providers, newest first. */
export function idsFromCatalogue(catalogue, { providers, prefixed }) {
  const ids = [];
  for (const provider of providers) {
    const models = Object.values(catalogue[provider]?.models || {})
      .filter((model) => model.status !== 'deprecated' && model.tool_call !== false)
      .sort((a, b) => String(b.release_date || '').localeCompare(String(a.release_date || '')));
    for (const model of models.slice(0, MOST)) ids.push(prefixed ? `${provider}/${model.id}` : model.id);
  }
  return ids;
}

async function load(agents) {
  const models = {};
  let catalogue = null;
  let claude = null;
  if (agents.some((agent) => CLAUDE_AGENTS.has(agent))) {
    // Only the version shown beside each family name comes from the catalogue; the names themselves are fixed.
    try {
      catalogue = await (await fetch(CATALOGUE, { signal: AbortSignal.timeout(60_000) })).json();
      claude = claudeVersions(catalogue);
    } catch (error) {
      console.error(`models: ${error.message}`);
      catalogue = {};
    }
  }
  for (const agent of agents) {
    const cli = FROM_CLI[agent];
    if (cli) {
      const result = await run(cli[0], cli[1], { timeout: 30_000 }).catch(() => null);
      const ids = result?.code === 0 ? idsFromCli(result.stdout) : [];
      if (ids.length) {
        models[agent] = ids.slice(0, 200);
        continue;
      }
    }
    if (!FROM_CATALOGUE[agent]) continue;
    try {
      catalogue ??= await (await fetch(CATALOGUE, { signal: AbortSignal.timeout(60_000) })).json();
      const ids = idsFromCatalogue(catalogue, FROM_CATALOGUE[agent]);
      if (ids.length) models[agent] = ids;
    } catch (error) {
      console.error(`models: ${error.message}`);
      catalogue = {}; // one failed download is enough for this round
    }
  }
  // An agent whose lookup failed this time keeps the names found before.
  cache = { at: Date.now(), models: { ...cache.models, ...models }, claude: claude && Object.keys(claude).length ? claude : cache.claude || {} };
  writeFileSync(CACHE, JSON.stringify(cache));
}

/**
 * Models to suggest for an agent, as { id, label, note }. Answers at once from what is known and
 * refreshes in the background, so a slow network never holds the page up.
 */
export function modelsFor(agent, allAgents = [agent]) {
  const missing = allAgents.some((id) => (CLAUDE_AGENTS.has(id) ? !Object.keys(cache.claude || {}).length : (FROM_CLI[id] || FROM_CATALOGUE[id]) && !cache.models[id]));
  if (!loading && (missing || Date.now() - cache.at > FRESH_MS)) {
    loading = load(allAgents)
      .catch((error) => console.error(`models: ${error.message}`))
      .finally(() => {
        // After a failure, wait a while before asking again.
        if (Date.now() - cache.at > FRESH_MS) cache.at = Date.now() - FRESH_MS + 10 * 60_000;
        loading = null;
      });
  }
  if (CLAUDE_AGENTS.has(agent)) return [{ id: 'auto', label: 'Auto', note: 'A model per step: Opus to understand, build, hunt bugs and fix; Sonnet to test and finish' }, ...CLAUDE.map(([id, note]) => ({ id, label: cache.claude?.[id] || title(id), note }))];
  return (cache.models[agent] || []).map((id) => ({ id }));
}
