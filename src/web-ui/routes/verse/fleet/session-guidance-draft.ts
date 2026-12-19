import { GUIDANCE_TEXT_MAX_BYTES } from '../../../../core/fleet/session-guidance.js';
import { getAuthSnapshot, subscribeAuth } from '../../../data/auth-store.js';

const KEY_PREFIX = 'phantom.guidance.draft.v1:';
const memoryDrafts = new Map<string, string | null>();
let ignoreStorage = false;

function validJob(job: string): boolean {
  return job.length > 0 && job.length <= 200;
}

function normalizeDraft(text: string | null): string | null {
  const capped = text?.slice(0, GUIDANCE_TEXT_MAX_BYTES);
  return capped?.trim() ? capped : null;
}

export function clearGuidanceDraft(job: string): void {
  if (!validJob(job)) return;
  memoryDrafts.delete(job);
  try { window.sessionStorage.removeItem(KEY_PREFIX + job); }
  catch { memoryDrafts.set(job, null); }
}

export function saveGuidanceDraft(job: string, text: string): void {
  if (!validJob(job)) return;
  const next = normalizeDraft(text);
  if (next === null) { clearGuidanceDraft(job); return; }
  memoryDrafts.set(job, next);
  try { window.sessionStorage.setItem(KEY_PREFIX + job, next); }
  catch { /* keep the in-memory draft */ }
}

export function readGuidanceDraft(job: string): string | null {
  if (!validJob(job)) return null;
  const remembered = memoryDrafts.get(job);
  if (remembered !== undefined) return remembered;
  if (ignoreStorage) return null;
  try {
    const draft = normalizeDraft(window.sessionStorage.getItem(KEY_PREFIX + job));
    if (draft !== null) memoryDrafts.set(job, draft);
    return draft;
  } catch { return null; }
}

export function clearAllGuidanceDrafts(): void {
  memoryDrafts.clear();
  try {
    const storage = window.sessionStorage;
    for (let i = storage.length - 1; i >= 0; i--) {
      const key = storage.key(i);
      if (key?.startsWith(KEY_PREFIX)) storage.removeItem(key);
    }
    ignoreStorage = false;
  } catch {
    // A failed wipe must not resurrect drafts when storage becomes readable.
    ignoreStorage = true;
  }
}

let hadMutationHold = getAuthSnapshot().mutationTokenHeldUntil !== null;
let previousPhase = getAuthSnapshot().phase;
subscribeAuth(() => {
  const { mutationTokenHeldUntil, phase } = getAuthSnapshot();
  const hasHold = mutationTokenHeldUntil !== null;
  if ((hadMutationHold && !hasHold) || (previousPhase !== 'unauthenticated' && phase === 'unauthenticated')) clearAllGuidanceDrafts();
  hadMutationHold = hasHold;
  previousPhase = phase;
});
