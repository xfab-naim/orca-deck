// Whether a task run waits for the user, for the count in the browser tab's title.
// Pure data, no DOM; app.js counts with it and test/needs-me.test.mjs tests it.

const ENDED = ['done', 'cancelled', 'failed'];
const YOU = ['questions', 'plan', 'split', 'manual', 'reconsider'];

export function runNeedsMe(run) {
  if (ENDED.includes(run.stage)) return false;
  // Held: stopped at a cost limit. Gave up: the pull request still needs fixing after the last fixing round.
  return YOU.includes(run.stage) || !!run.held || !!run.orchestrator?.requests?.length || (run.stage === 'merge' && !!run.merge?.gaveUp && !!run.merge.needs?.length);
}
