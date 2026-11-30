/**
 * What a backlog item asks a session to do, as one short stable key.
 *
 * A launch stamps this key on its task (`backlogInputs`). When the session
 * reports "no-change" the work was already done or its premise was wrong, so
 * launching the same item again would only repeat the empty result. The claim
 * therefore holds until the item's inputs change: the prompt (new evidence),
 * the repo it targets, or its acceptance condition. Re-asserting an item with
 * the same content does not change the key; its `assertedAt` stamp is
 * deliberately left out.
 */
import { createHash } from 'node:crypto';
import type { CloudBacklogItem } from './types.js';

export const BACKLOG_INPUTS_PATTERN = /^[0-9a-f]{16}$/;

type InputsOf = Pick<CloudBacklogItem, 'prompt'> & Partial<Pick<CloudBacklogItem, 'repo' | 'doneWhen'>>;

export function backlogInputsKey(item: InputsOf): string {
  const doneWhen = item.doneWhen
    ? 'issue' in item.doneWhen ? { issue: item.doneWhen.issue } : { path: item.doneWhen.path, contains: item.doneWhen.contains ?? null }
    : null;
  return createHash('sha256')
    .update(JSON.stringify([item.prompt.trim(), (item.repo ?? '').toLowerCase(), doneWhen]))
    .digest('hex')
    .slice(0, 16);
}

/** A stored key, or null when the task predates stamping or the value is not a key. */
export function validBacklogInputs(value: unknown): string | null {
  return typeof value === 'string' && BACKLOG_INPUTS_PATTERN.test(value) ? value : null;
}
