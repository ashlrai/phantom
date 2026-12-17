import { describeOutcomeFailure } from './outcome-failure-model.js';
import type { OutcomeView } from './outcomes-types.js';

const MAX_TASKS = 3;
const clean = (text: string, max: number) => text.replace(/\s+/g, ' ').trim().slice(0, max).trim();

/** Prefill for the Tell-the-fleet dialog from a failed outcome. Only the outcome text, headline, and failed task titles and run ids; never paths, acceptance text or manager route. */
export function outcomeTellPrefill(outcome: OutcomeView): string {
  const failure = describeOutcomeFailure(outcome);
  const tasks = failure.failedTasks.slice(0, MAX_TASKS)
    .map(task => `${clean(task.title, 80)}${task.runId ? `, run ${clean(task.runId, 80)}` : ''}`);
  return `Re outcome "${clean(outcome.scope.desiredOutcome, 100)}": ${failure.headline}${tasks.length ? ` (${tasks.join('; ')})` : ''}. `;
}
