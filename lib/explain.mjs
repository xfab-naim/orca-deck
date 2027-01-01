// The PR explainer: one agent writes a short Markdown write-up of a pull request,
// kept at <home>/explainers/<owner>-<repo>-<number>.md, which the page shows and
// the user may post to the pull request as one comment.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const KEY = /^([\w.-]+)\/([\w.-]+)#(\d{1,7})$/;
const HEAD_LINE = /^<!--\s*head:\s*([0-9a-f]{7,40})\s*-->/i;
const bad = (message) => Object.assign(new Error(message), { status: 400 });

function parseKey(key) {
  const match = KEY.exec(String(key || ''));
  if (!match) throw bad('Give a project and a pull request number');
  return { owner: match[1], repo: match[2], number: Number(match[3]) };
}

/** Where the explainer of a pull request ("owner/repo#number") is kept. */
export function explainerPath(home, key) {
  const { owner, repo, number } = parseKey(key);
  return join(home, 'explainers', `${owner}-${repo}-${number}.md`);
}

/** The instructions for the agent that writes the explainer at `file`. */
export function explainPrompt(pr, file) {
  return [
    `Write a short explainer of the GitHub pull request ${pr.url} (repository ${pr.repo}, pull request #${pr.number}, head commit ${pr.head}).`,
    `Write ONE Markdown file at this absolute path: ${file}`,
    `Its first line must be exactly: <!-- head: ${pr.head} -->`,
    'Then exactly these five sections, in this order:',
    '1. "## In one paragraph": what the pull request changes and why, from its body, the linked ticket and the commits.',
    `2. "## Reading order": the files in an order that makes sense (entry point first, tests last), one line each, each linked to its lines on GitHub at commit ${pr.head}. Generated, renamed and lock files are listed but not explained.`,
    '3. "## Diagrams": one or two Mermaid diagrams in ```mermaid fences, only where they help (request flow, before/after structure, state machine). If none helps, write "No diagram needed."',
    '4. "## The tricky parts": the 3-5 places a reviewer should look hardest, and why.',
    '5. "## How to try it": commands or steps to see it working.',
    'Keep it to about one screen: do not restate the diff line by line, and give no review verdicts or approval opinions.',
    'Change no code, make no commits, push nothing, and post no comments, reviews or anything else to GitHub. Read with `gh pr view`, `gh pr diff` and the checkout only. Write nothing except that one file.',
  ].join('\n');
}

/** The explainer of a pull request: { markdown, head, at }, or null when there is none. */
export function readExplainer(home, key) {
  const file = explainerPath(home, key);
  if (!existsSync(file)) return null;
  const markdown = readFileSync(file, 'utf8');
  return { markdown, head: HEAD_LINE.exec(markdown)?.[1] || null, at: statSync(file).mtimeMs };
}

/** Adds the head marker as the first line when the agent left it out. */
export function stampHead(file, sha) {
  const markdown = readFileSync(file, 'utf8');
  if (HEAD_LINE.test(markdown)) return false;
  writeFileSync(file, `<!-- head: ${sha} -->\n${markdown}`);
  return true;
}

/** null without an explainer; 'stale' when the pull request has moved on since; otherwise 'current'. */
export function explainerState(explainer, pr) {
  if (!explainer) return null;
  return explainer.head !== pr.head ? 'stale' : 'current';
}

/**
 * Posts the explainer as one new comment on its pull request, only with `confirm: true`.
 * `gh` runs the gh CLI: (args) => Promise<{ ok, stdout, stderr }>.
 */
export async function postExplainer({ key, confirm, home, gh }) {
  if (confirm !== true) throw bad('Confirm before posting the explainer');
  const explainer = readExplainer(home, key);
  if (!explainer) throw bad('This pull request has no explainer yet');
  const { owner, repo, number } = parseKey(key);
  const short = (explainer.head || 'unknown').slice(0, 7);
  const folder = mkdtempSync(join(tmpdir(), 'deck-explainer-'));
  const body = join(folder, 'body.md');
  try {
    writeFileSync(body, `**PR explainer** for ${short}, generated with Quarterdeck.\n${explainer.markdown}`);
    const res = await gh(['pr', 'comment', String(number), '--repo', `${owner}/${repo}`, '--body-file', body]);
    if (!res.ok) throw new Error(res.stderr?.trim() || 'gh pr comment failed');
    return { postedAt: Date.now(), url: res.stdout?.trim() || null };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
