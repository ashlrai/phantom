import { getAuthSnapshot, subscribeAuth } from '../../../data/auth-store.js';

export const INTERJECT_DRAFT_KEY = 'phantom.interject.draft.v1';
export const INTERJECT_DRAFT_MAX_CHARS = 6_000;

let memoryDraft: string | null = null;
let memoryOverridesStorage = false;

function normalizeDraft(text: string | null): string | null {
  if (text === null) return null;
  const capped = text.slice(0, INTERJECT_DRAFT_MAX_CHARS);
  return capped.trim().length > 0 ? capped : null;
}

export function clearInterjectDraft(): void {
  memoryDraft = null;
  try { window.sessionStorage.removeItem(INTERJECT_DRAFT_KEY); memoryOverridesStorage = false; }
  catch { memoryOverridesStorage = true; }
}

export function saveInterjectDraft(text: string): void {
  const next = normalizeDraft(text);
  if (next === null) { clearInterjectDraft(); return; }
  memoryDraft = next;
  try { window.sessionStorage.setItem(INTERJECT_DRAFT_KEY, next); memoryOverridesStorage = false; }
  catch { memoryOverridesStorage = true; }
}

export function readInterjectDraft(): string | null {
  if (memoryDraft !== null) return memoryDraft;
  if (memoryOverridesStorage) return null;
  try {
    memoryDraft = normalizeDraft(window.sessionStorage.getItem(INTERJECT_DRAFT_KEY));
    return memoryDraft;
  } catch { return null; }
}

export function initialDialogText(prefill: string | null, draft: string | null): { text: string; restored: boolean } {
  if (prefill !== null) return { text: prefill, restored: false };
  if (draft !== null && draft.trim().length > 0) return { text: draft, restored: true };
  return { text: '', restored: false };
}

let hadMutationHold = getAuthSnapshot().mutationTokenHeldUntil !== null;
let wasAuthenticated = getAuthSnapshot().phase === 'authenticated';
subscribeAuth(() => {
  const { mutationTokenHeldUntil, phase } = getAuthSnapshot();
  const hasHold = mutationTokenHeldUntil !== null;
  if ((hadMutationHold && !hasHold) || (wasAuthenticated && phase === 'unauthenticated')) clearInterjectDraft();
  hadMutationHold = hasHold;
  wasAuthenticated = phase === 'authenticated';
});
