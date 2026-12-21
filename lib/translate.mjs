// The prompt translator: turns a rough task description into a clear brief for the
// workflow's agents. It reads the project's CLAUDE.md / AGENTS.md files and may look at
// the code (read-only) to name the right places, then returns the brief with what it
// assumed and what is still open. The user edits the brief or asks for changes, which
// come back here with the current draft.
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { run } from './exec.mjs';

/** Instruction files read for every project, when present. Others are listed so the model can open them. */
const GUIDES = ['CLAUDE.md', 'AGENTS.md', '.claude/CLAUDE.md'];
const GUIDE_MOST = 15_000; // characters kept from each file
const TASK_MOST = 20_000;

export const SCHEMA = {
  type: 'object',
  properties: {
    prompt: { type: 'string', description: 'The task brief in Markdown. Its first line is a short plain title with no # or other marks.' },
    changes: { type: 'array', items: { type: 'string' }, description: 'What the brief adds or assumes beyond the user\'s words, each in one short sentence. For a change request: what changed.' },
    questions: { type: 'array', items: { type: 'string' }, description: 'Open questions the user may want to settle before starting. Empty when none.' },
  },
  required: ['prompt', 'changes', 'questions'],
  additionalProperties: false,
};

const SYSTEM = `You turn a user's rough task description into a clear task brief for coding agents.

The brief starts a development workflow in one repository: an agent reads the code and asks the user questions, then agents build the change, test it, review it and open a pull request. The agents read AGENTS.md / CLAUDE.md themselves, so do not copy those files; take from them only what matters for this task (where things live, conventions that change how this task is done, how it must be tested).

Write the brief in Markdown:
- First line: a short plain title (under 70 characters, no # or other marks).
- Goal: what to build or fix and why, in the user's terms.
- Current behaviour and wanted behaviour, when it is a change or a bug.
- Scope: what is in, and what is out when that is not obvious.
- Where in the code: files, modules or components, only ones you have seen exist. Use your Read, Grep and Glob tools sparingly to find them; a few lookups are enough.
- Acceptance criteria: a checklist of observable results someone can verify.
- Edge cases worth handling.
- Testing: how the change should be proven, following the repository's rules.

Rules:
- Keep the user's intent. Do not invent features or requirements. Where you must assume something, keep it small and list it in "changes".
- What you cannot know and that would change what gets built goes in "questions", not into the brief as a guess.
- Be concise and concrete. No filler, no generic advice like "write clean code".
- Leave out a section that has nothing useful to say.
- When given a current draft and a change request, change the draft as asked and keep the rest as it is.
- Write in the language the user wrote in.
- You can only read. Never try to edit files or run commands.`;

const clip = (text, most) => (text.length > most ? `${text.slice(0, most)}\n[cut off here]` : text);

/** The instruction files of the checkout: the main ones in full (clipped), every other one by path. */
export async function guides(dir, exec = run) {
  const files = GUIDES.filter((name) => existsSync(join(dir, name))).map((name) => ({ name, text: clip(readFileSync(join(dir, name), 'utf8'), GUIDE_MOST) }));
  const listed = await exec('git', ['-C', dir, 'ls-files', '--', '*CLAUDE.md', '*AGENTS.md'], { timeout: 15_000 });
  const others = listed.ok ? listed.stdout.split('\n').filter((path) => path && !GUIDES.includes(path)).slice(0, 40) : [];
  return { files, others };
}

/** The prompt for one translation or change request. */
export function promptFor({ task, draft, change, about, files, others, pictures = [] }) {
  const parts = [`The user's task description:\n<task>\n${clip(task, TASK_MOST)}\n</task>`];
  if (pictures.length) parts.push(`The user attached ${pictures.length === 1 ? 'a picture' : `${pictures.length} pictures`}; open ${pictures.length === 1 ? 'it' : 'them'} with your Read tool. ${pictures.length === 1 ? 'It stays' : 'They stay'} attached to the task, so refer to "the attached picture${pictures.length === 1 ? '' : 's'}" in the brief instead of the paths:\n${pictures.map((path) => `- ${path}`).join('\n')}`);
  if (about) parts.push(`What the user says about this project in its dashboard settings:\n<about>\n${clip(about, 4000)}\n</about>`);
  for (const file of files) parts.push(`The repository's ${file.name}:\n<file path="${file.name}">\n${file.text}\n</file>`);
  if (!files.length) parts.push('The repository has no CLAUDE.md or AGENTS.md at its root.');
  if (others.length) parts.push(`Other instruction files in the repository, for parts of it (open one when the task touches that part):\n${others.map((path) => `- ${path}`).join('\n')}`);
  if (draft) {
    parts.push(`Your current draft of the brief, possibly edited by the user:\n<draft>\n${clip(draft, TASK_MOST)}\n</draft>`);
    parts.push(change ? `The user asks for this change:\n<change>\n${clip(change, 4000)}\n</change>\nReturn the whole brief with the change made.` : 'Improve the draft where it is unclear or incomplete and return the whole brief.');
  } else {
    parts.push('Write the brief.');
  }
  return parts.join('\n\n');
}

/** The answer, checked: a brief that is text, and lists of short strings. */
export function cleanAnswer(answer) {
  const prompt = typeof answer?.prompt === 'string' ? answer.prompt.trim() : '';
  if (!prompt) throw new Error('The translator returned no brief');
  const list = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim()).slice(0, 12) : []);
  return { prompt, changes: list(answer.changes), questions: list(answer.questions) };
}

/** Only pictures the dashboard saved itself may be handed to the model. */
export function safePictures(paths, folder) {
  if (!Array.isArray(paths)) return [];
  const root = resolve(folder);
  return paths.filter((path) => typeof path === 'string').map((path) => resolve(path)).filter((path) => path.startsWith(root + sep) && !relative(root, path).startsWith('..') && existsSync(path)).slice(0, 8);
}

/**
 * Translates a rough task into a brief, or changes a draft as asked.
 * @param {{task: string, draft?: string, change?: string, dir: string, about?: string, pictures?: string[], model?: string, exec?: Function}} input
 */
export async function translate({ task, draft = '', change = '', dir, about = '', pictures = [], model = 'sonnet', exec = run }) {
  if (typeof task !== 'string' || !task.trim()) throw Object.assign(new Error('Describe the task first'), { status: 400 });
  const { files, others } = await guides(dir, exec);
  const args = [
    '-p', promptFor({ task: task.trim(), draft: String(draft || '').trim(), change: String(change || '').trim(), about, files, others, pictures }),
    '--model', model,
    '--system-prompt', SYSTEM,
    '--tools', 'Read,Grep,Glob',
    '--allowedTools', 'Read,Grep,Glob',
    '--setting-sources', '',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--max-turns', '12',
    '--output-format', 'json',
    '--json-schema', JSON.stringify(SCHEMA),
  ];
  const result = await exec('claude', args, { timeout: 180_000, cwd: dir });
  if (result.missing) throw Object.assign(new Error('Claude Code (the claude command) is not installed, and the translator needs it'), { status: 400 });
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error((result.stderr || result.stdout || '').trim().slice(0, 300) || 'The translator did not answer');
  }
  if (parsed.is_error) throw new Error(String(parsed.result || '').slice(0, 300) || 'The translator failed');
  let answer = parsed.structured_output;
  if (!answer) {
    try {
      answer = JSON.parse(parsed.result);
    } catch {
      answer = { prompt: parsed.result, changes: [], questions: [] };
    }
  }
  return cleanAnswer(answer);
}
