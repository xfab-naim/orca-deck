// The step bar of a run with the delivery pipeline on: which node each stage belongs to, the state of every
// node and the step count. Pure data, no DOM; app.js draws it and test/pipeline-bar.test.mjs tests it.

const ROUNDS = 3;
const ENDED = ['done', 'cancelled', 'failed'];
const YOU = ['questions', 'plan', 'manual', 'reconsider'];
const NO_AGENT = ['setup', 'queued', 'merge', 'release', 'waiting'];

// `step` is the number the page counts: Bug hunt and Fix share one, and Learn has none.
// `stages` are the ones whose time the node shows.
export const PIPE_NODES = [
  { key: 'intake', label: 'Intake', step: 1, stages: ['understand', 'questions'] },
  { key: 'plan', label: 'Plan', step: 2, stages: ['plan'] },
  { key: 'schedule', label: 'Schedule', step: 3, stages: ['queued', 'setup'] },
  { key: 'build', label: 'Build', step: 4, stages: ['acceptance', 'build', 'selftest', 'manual', 'pr', 'prfix'] },
  { key: 'hunt', label: 'Bug hunt', step: 5, stages: ['review'] },
  { key: 'fix', label: 'Fix', step: 5, stages: ['fix', 'reconsider'] },
  { key: 'classify', label: 'Classify', step: 6, stages: ['finish'] },
  { key: 'merge', label: 'Merge', step: 7, stages: ['merge'] },
  { key: 'small', label: 'Small group', step: 8, stages: ['release'] },
  { key: 'everyone', label: 'Everyone', step: 9, stages: [] },
  { key: 'watch', label: 'Watch', step: 10, stages: [] },
];
export const PIPE_STEPS = 10;

// The order the stages really run in, which is not the order of the nodes: the hidden tests (Build) are written
// before the run is queued (Schedule), and prfix (Build) comes after the bug hunt.
const ORDER = ['understand', 'plan', 'acceptance', 'queued', 'setup', 'build', 'selftest', 'manual', 'pr', 'review', 'fix', 'finish', 'merge', 'prfix', 'release', 'done'];
const SAME = { questions: 'understand', split: 'understand', waiting: 'understand', reconsider: 'fix' };
const rank = (stage) => Math.max(ORDER.indexOf(SAME[stage] || stage), 0);

const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const because = (word, why) => (oneLine(why) ? `${word}: ${oneLine(why)}` : word);

/** The stage a run is at, or was at when it was cancelled or failed. */
export function pipeStage(run) {
  if (!['cancelled', 'failed'].includes(run.stage)) return run.stage;
  const timeline = run.timeline || [];
  // lastStage is left over from the earlier failure when a run was tried again and then ended without setting it.
  const triedAgain = timeline.filter((entry) => ENDED.includes(entry.stage)).length > 1;
  if (run.lastStage && !ENDED.includes(run.lastStage) && !triedAgain) return run.lastStage;
  return timeline.findLast((entry) => !ENDED.includes(entry.stage))?.stage || 'understand';
}

/** The key of the node a stage belongs to; null at done, when every step is finished. */
export function pipeNode(stage, run = {}) {
  if (stage === 'done') return null;
  if (stage === 'merge') return [undefined, null, 'waiting', 'back'].includes(run.delivery?.result?.lane) ? 'classify' : 'merge';
  if (stage === 'release') {
    const { state, startedAt } = run.release || {};
    return state === 'regressed' ? 'watch' : state === 'failed' && startedAt ? 'everyone' : 'small';
  }
  if (stage === 'finish') return 'classify';
  return PIPE_NODES.find((node) => node.stages.includes(stage))?.key || 'intake';
}

/** Why the current step's agent is not at work: 'lost', 'stuck', or null when it is or the step has no agent. */
export function pipeTrouble(run) {
  if (run.held || [...ENDED, ...YOU, ...NO_AGENT].includes(run.stage)) return null;
  if (!run.live) return 'lost';
  return run.stuck && run.live.state !== 'working' ? 'stuck' : null;
}

/** The step number, the label of the progress line and the percentage. */
export function pipeProgress(run) {
  const stage = pipeStage(run);
  if (stage === 'done') return { step: PIPE_STEPS, percent: 100, label: run.release?.revert ? 'Reverted' : `All ${PIPE_STEPS} steps done` };
  const { step, label } = PIPE_NODES.find((node) => node.key === pipeNode(stage, run));
  const inLoop = ['review', 'fix', 'reconsider'].includes(stage);
  // Each round of the loop is a third of its step, and fixing is the second half of a round.
  const part = inLoop ? Math.min((Math.max(run.round || 1, 1) - 1 + (stage === 'review' ? 0 : 0.5)) / ROUNDS, 1) : 0;
  return { step, percent: Math.round(((step - 1 + part) / PIPE_STEPS) * 100), label: `Step ${step} of ${PIPE_STEPS}: ${label}${inLoop ? `, round ${run.round || 1} of ${ROUNDS}` : ''}` };
}

/**
 * Every node with its state and what it says: { stage, current, nodes: { <key>: { state, line, ... } }, learn, back, reverted }.
 * States: done, running, you, failed, skipped, pending. They come from what the run did, not from the node's place.
 * Optional parts of a node: more (longer text), detail (only for the tooltip), parts (Build), lane (Classify), watchedAt (Small group).
 */
export function pipeView(run) {
  const stage = pipeStage(run);
  const current = pipeNode(stage, run);
  const at = rank(stage);
  const past = (name) => at > rank(name);
  const ran = (name) => (run.timeline || []).some((entry) => entry.stage === name);
  const over = ['cancelled', 'failed'].includes(run.stage);
  const held = !!run.held && !ENDED.includes(run.stage);
  const now = over ? (run.stage === 'failed' ? 'failed' : 'skipped') : held || YOU.includes(stage) ? 'you' : pipeTrouble(run) ? 'failed' : 'running';
  const steps = run.pipelineSteps || {};
  const result = run.delivery?.result;
  const nodes = {};
  /** A node: `now` when it is the current one, else the given state. */
  const set = (key, state, line = '', extra = {}) => { nodes[key] = { state: key === current ? now : state, line, ...extra }; };

  const criteria = run.acceptance?.length || 0;
  set('intake', 'done', criteria ? `${criteria} acceptance ${criteria === 1 ? 'criterion' : 'criteria'}` : '');

  if (current === 'plan') set('plan', now, now === 'you' ? 'Waiting for you' : '');
  else if (run.planApprovedAt) set('plan', 'done', 'Approved');
  else if (past('plan')) set('plan', 'skipped', 'Not needed');
  else set('plan', 'pending', run.planChanges?.length ? 'You asked for changes' : '');

  // A run that ended here is not doing it any more, so the line of a step in progress is left out.
  if (stage === 'queued') set('schedule', now, over ? '' : because('Queued', run.queued?.reason));
  else if (stage === 'setup') set('schedule', now, over ? '' : 'Creating the worktree');
  else if (past('setup')) set('schedule', 'done', run.plan?.files?.length ? 'Files claimed' : 'Started');
  else set('schedule', 'pending');

  // ---- Build and its parts ----
  const part = (name, label, state) => ({ label, state: stage === name ? now : state });
  const manualSkipped = run.options?.skipManual || run.manualSkipped;
  set('build', past('setup') ? 'done' : 'pending', stage === 'prfix' ? `Fixing round ${run.merge?.fixes || 1}` : '', { parts: [
    part('acceptance', 'Hidden tests', run.acceptanceTests?.files?.length ? 'done' : run.acceptanceTests || steps.tests === false || past('setup') ? 'skipped' : 'pending'),
    part('build', 'Builder', past('build') ? 'done' : 'pending'),
    // Still done when the user sends a problem back: it ran. The manual test is not over then.
    part('selftest', 'Self-test', past('selftest') || ran('selftest') ? 'done' : 'pending'),
    part('manual', 'Manual test', manualSkipped ? 'skipped' : past('manual') ? 'done' : 'pending'),
    part('pr', 'Draft PR', past('pr') ? 'done' : 'pending'),
  ] });

  set('hunt', past('review') ? 'done' : 'pending');
  const fixed = run.round > 1 || run.fixes?.length || ran('fix');
  set('fix', fixed ? 'done' : past('fix') ? 'skipped' : 'pending');

  // ---- Classify and Merge ----
  if (stage === 'finish') set('classify', now, over ? '' : 'Getting ready for review');
  else if (!past('finish')) set('classify', 'pending');
  else if (!result) set('classify', past('prfix') ? 'skipped' : 'pending', 'Not classified yet');
  else set('classify', 'done', '', { lane: result.lane, more: oneLine(result.reasons?.[0]) });

  // What was done for an earlier commit says nothing about this one.
  const forThis = (item) => (item && !(item.commit && result?.commit && item.commit !== result.commit) ? item : null);
  const { gateNote } = run.delivery || {};
  const sent = forThis(run.delivery?.merge);
  const handoff = forThis(run.delivery?.handoff);
  if (run.pr?.state === 'MERGED') nodes.merge = { state: 'done', line: 'Merged' };
  else if (current !== 'merge') set('merge', past('prfix') ? 'done' : 'pending');
  else if (over) set('merge', now, 'Not merged');
  else if (sent?.outcome === 'queued') set('merge', now, 'In the merge queue');
  else if (sent?.outcome === 'failed') set('merge', now, 'Could not be queued', { detail: oneLine(sent.error) });
  else if (handoff) set('merge', now, `Handed to ${handoff.owner}`);
  else if (gateNote && result?.lane !== 'person') set('merge', now, `Not by itself yet: ${oneLine(gateNote)}`);
  else set('merge', now, 'Waiting for the merge');

  // ---- Small group, Everyone, Watch ----
  const release = run.release || {};
  const { state, revert } = release;
  // A revert of a run that was never released leaves a release record behind, with nothing but 'regressed' in it.
  const released = !!state && (state !== 'regressed' || !!release.startedAt || !!release.watchedAt || stage === 'release' || ran('release'));
  const finished = stage === 'done';
  const noRelease = !released && (finished || steps.release === false);
  // Before the end a skipped node says which setting is missing; afterwards what happened is what counts.
  const skip = (key, command) => set(key, 'skipped', finished ? '' : `No ${command} command`);
  const failure = oneLine(release.error);

  if (noRelease) skip('small', 'release');
  else if (!released) set('small', 'pending');
  else if (state === 'failed' && !release.startedAt) nodes.small = { state: 'failed', line: 'The release failed', more: failure };
  else if (state === 'pending') set('small', 'skipped', finished || over ? '' : 'Starting the release');
  else set('small', 'done', 'Released', state === 'canary' && release.watchedAt && !finished ? { watchedAt: release.watchedAt } : {});

  if (state === 'released') set('everyone', 'done', 'Promoted');
  else if (state === 'failed' && release.startedAt) nodes.everyone = { state: 'failed', line: 'The promotion failed', more: failure };
  else if (noRelease) skip('everyone', 'release');
  else set('everyone', revert || finished ? 'skipped' : 'pending', revert ? 'Reverted before this' : '');

  if (revert) nodes.watch = { state: 'failed', line: 'Reverted', more: oneLine(revert.why) };
  else if (released && state === 'regressed') nodes.watch = { state: 'failed', line: 'Regression', more: oneLine(release.why) };
  else if (state === 'released' && release.watchedAt) set('watch', 'done', 'Healthy');
  else if (noRelease) skip('watch', 'release');
  else if (finished || steps.watch === false) skip('watch', 'watch');
  else set('watch', 'pending');

  if (held) Object.assign(nodes[current], { state: 'you', line: 'Waiting: over its cost limit', detail: oneLine(run.held.why) });

  const { escape, spotCheck, spotChecked } = run.delivery || {};
  const learn = escape ? { state: 'failed', line: 'Escape', more: oneLine(escape.note) }
    : spotCheck ? (spotChecked ? { state: 'done', line: 'Spot check: fine' } : { state: 'you', line: 'Spot check: was it fine?' }) : null;

  const back = !over && (stage === 'prfix' || (stage === 'merge' && result?.lane === 'back')) ? 'on' : run.merge?.fixes > 0 ? 'used' : '';
  return { stage, current, nodes, learn, back, reverted: !!revert };
}
