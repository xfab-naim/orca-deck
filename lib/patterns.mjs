// The orchestration patterns a task workflow can follow, as data. The names are the
// canonical ones from Anthropic's "Building effective agents"; docs/orchestration-patterns.md
// has the research behind each one. The engine in workflow.mjs reads its stage
// transitions from here, and the page draws each run's graph from a pattern's steps.

export const MAX_ROUNDS = 3; // bug-hunt rounds at most
export const MAX_PARALLEL = 3; // agents one parallel step starts at most
export const MIN_PARALLEL = 2; // a parallel step waits until this many agent slots are free

/** Every step a graph can show: its label, the run stages it covers and the role that works in it. */
export const STEPS = {
  understand: { label: 'Understand', stages: ['understand', 'questions'], role: 'understand' },
  setup: { label: 'Set up', stages: ['setup'], role: null },
  build: { label: 'Build', stages: ['build'], role: 'builder' },
  candidates: { label: 'Build candidates', stages: ['candidates'], role: 'builder', parallel: true },
  judge: { label: 'Judge', stages: ['judge'], role: 'judge' },
  plan: { label: 'Plan', stages: ['plan'], role: 'planner' },
  workers: { label: 'Workers', stages: ['workers'], role: 'worker', parallel: true },
  integrate: { label: 'Integrate', stages: ['integrate'], role: 'integrator' },
  selftest: { label: 'Self-test', stages: ['selftest'], role: 'builder' },
  manual: { label: 'Manual test', stages: ['manual'], role: null },
  pr: { label: 'Draft PR', stages: ['pr'], role: 'builder' },
  review: { label: 'Bug hunt', stages: ['review'], role: 'reviewer' },
  fix: { label: 'Fix bugs', stages: ['fix'], role: 'fixer' },
  finish: { label: 'Ready for review', stages: ['finish'], role: 'finisher' },
};

const TAIL = ['selftest', 'manual', 'pr'];
const HUNT = ['review', 'fix', 'finish'];

export const PATTERNS = [
  {
    id: 'prompt-chaining',
    name: 'Prompt Chaining',
    aliases: ['Sequential (Microsoft)', 'Sequential pipeline (Google ADK)'],
    description: 'One agent builds, tests and opens the pull request, step by step. No separate bug hunt.',
    whenToUse: 'Small, well-specified changes in one area of the code. The default: pick it unless the task clearly needs more.',
    steps: ['understand', 'setup', 'build', ...TAIL, 'finish'],
    bugHunt: false,
  },
  {
    id: 'evaluator-optimizer',
    name: 'Evaluator-Optimizer',
    aliases: ['Maker-checker (Microsoft)', 'Generator and critic (Google ADK)'],
    description: `One builder, then a fresh reviewer and a fixer loop on the pull request for up to ${MAX_ROUNDS} rounds.`,
    whenToUse: 'Risky or user-facing changes, and wherever a separate reviewer that never saw the build is worth its cost.',
    steps: ['understand', 'setup', 'build', ...TAIL, ...HUNT],
    bugHunt: true,
  },
  {
    id: 'parallelization',
    name: 'Parallelization (best-of-N)',
    aliases: ['Concurrent (Microsoft)', 'Parallel fan-out (Google ADK)', 'Voting (Anthropic)'],
    description: `${MIN_PARALLEL} or ${MAX_PARALLEL} builders build the same spec in separate worktrees; a judge drops the ones whose tests fail and picks the best.`,
    whenToUse: 'Ambiguous tasks with several valid designs, where comparing finished attempts beats guessing up front.',
    cost: `Costs about ${MIN_PARALLEL}–${MAX_PARALLEL} times the tokens of one build.`,
    steps: ['understand', 'setup', 'candidates', 'judge', ...TAIL, ...HUNT],
    bugHunt: true,
  },
  {
    id: 'orchestrator-workers',
    name: 'Orchestrator-Workers',
    aliases: ['Manager (OpenAI)', 'Hierarchical decomposition (Google ADK)', 'Subagents (LangChain)'],
    description: `An orchestrator splits the spec into ${MIN_PARALLEL}–${MAX_PARALLEL} subtasks with separate files; workers build them in parallel and an integrator merges them.`,
    whenToUse: 'Large changes that split cleanly by area, where each subtask touches its own files.',
    cost: 'The most expensive pattern: a planner, up to 3 workers and an integrator.',
    steps: ['understand', 'setup', 'plan', 'workers', 'integrate', ...TAIL, ...HUNT],
    bugHunt: true,
  },
];

export const AUTO = {
  id: 'auto',
  name: 'Auto (Routing)',
  aliases: ['Router (LangChain)', 'Coordinator/Dispatcher (Google ADK)'],
  description: 'The first agent reads the task and picks the pattern, preferring Prompt Chaining.',
};

/** Runs without a pattern (saved before patterns existed) and unusable choices follow today's flow. */
export const FALLBACK = 'evaluator-optimizer';

export const patternOf = (id) => PATTERNS.find((pattern) => pattern.id === id) || PATTERNS.find((pattern) => pattern.id === FALLBACK);
export const isPattern = (id) => PATTERNS.some((pattern) => pattern.id === id);

/** What the page offers: Auto first, then the patterns. */
export const CHOICES = [AUTO, ...PATTERNS].map(({ id, name, description, cost }) => ({ id, name, description, cost: cost || null }));

/** The pattern an `understood` report picked, or the fallback when it named none or an unknown one. */
export function resolvePattern(value) {
  return isPattern(value) ? { id: value, fallback: false } : { id: FALLBACK, fallback: true };
}

/** The pattern list the Understand prompt adds when the run is on Auto. */
export function routerText() {
  return `Choose the orchestration pattern this task runs with:
${PATTERNS.map((pattern) => `- "${pattern.id}" (${pattern.name}): ${pattern.description} When to use: ${pattern.whenToUse}`).join('\n')}

Prefer "prompt-chaining" unless the task clearly needs more. Pick "orchestrator-workers" only when the subtasks touch separate files. Put your choice in the "understood" report as "pattern", with "patternReason": one sentence on why.`;
}

/**
 * The stage a run goes to next, for an event and a pattern. Pure: workflow.mjs does
 * the side effects. Besides the agents' events there are the engine's own:
 * "set-up" (worktree ready), "all-built" (every parallel branch reported) and "manual-passed".
 */
export function nextStage(patternId, event, { round = 0 } = {}) {
  const pattern = patternOf(patternId);
  switch (event.event) {
    case 'questions':
      return 'questions';
    case 'understood':
      return 'setup';
    case 'set-up':
      return { parallelization: 'candidates', 'orchestrator-workers': 'plan' }[pattern.id] || 'build';
    case 'planned':
      return 'workers';
    case 'all-built':
      return pattern.id === 'parallelization' ? 'judge' : 'integrate';
    case 'built':
    case 'judged':
    case 'integrated':
      return 'selftest';
    case 'tested':
      return 'manual';
    case 'manual-passed':
      return 'pr';
    case 'pr_opened':
      return pattern.bugHunt ? 'review' : 'finish';
    case 'review':
      return event.bugs?.length ? 'fix' : 'finish';
    case 'fixed':
      return pattern.bugHunt && round < MAX_ROUNDS ? 'review' : 'finish';
    case 'ready':
      return 'done';
    default:
      return null;
  }
}

/**
 * Whether an Orchestrator-Workers plan can run in parallel: 2 to 3 subtasks whose
 * file lists do not overlap. Returns null when it can, else the reason it cannot.
 */
export function planProblem(subtasks) {
  if (!Array.isArray(subtasks) || subtasks.length < MIN_PARALLEL) return 'the plan has a single subtask';
  if (subtasks.length > MAX_PARALLEL) return `the plan has ${subtasks.length} subtasks, more than ${MAX_PARALLEL}`;
  const norm = (file) => String(file).trim().replace(/^\.\//, '').replace(/\/+$/, '');
  const owned = subtasks.map((task) => (Array.isArray(task?.files) ? task.files.map(norm).filter(Boolean) : []));
  if (owned.some((files) => !files.length)) return 'a subtask names no files';
  const clash = (a, b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  for (let i = 0; i < owned.length; i++) {
    for (let j = i + 1; j < owned.length; j++) {
      const both = owned[i].find((a) => owned[j].some((b) => clash(a, b)));
      if (both) return `subtasks ${i + 1} and ${j + 1} both touch ${both}`;
    }
  }
  return null;
}

const SINGLE = new Set(['prompt-chaining', 'evaluator-optimizer']);
const ENDED = new Set(['done', 'cancelled', 'failed']);

/** Whether a run may change to another pattern now. Returns null when it may, else the reason it may not. */
export function changeProblem(run, to) {
  if (!isPattern(to)) return 'Unknown pattern';
  if (ENDED.has(run.stage)) return 'The run has ended';
  if (['understand', 'questions'].includes(run.stage)) return run.pattern === to && run.patternBy === 'user' ? 'The run already uses that pattern' : null;
  if (run.pattern === to) return 'The run already uses that pattern';
  if (SINGLE.has(run.pattern) && SINGLE.has(to)) return null;
  return 'After setup a run cannot change to or from Parallelization or Orchestrator-Workers: its worktrees and agents are set up for the pattern it started with.';
}
