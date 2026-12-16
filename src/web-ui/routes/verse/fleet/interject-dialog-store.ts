import { useSyncExternalStore } from 'react';
import { getMutationToken, touchMutationHold } from '../../../data/auth-store.js';
import { apiPost } from '../../../data/client.js';
import { VerseMutationLockedError } from '../verse-queries.js';
import { readInterjectReceipt, type InterjectReceipt } from './interject-dialog-outcome.js';
import { buildInterjectBody, INTERJECT_POST_PATH } from './interject-request.js';
let open = false;
let prefill: string | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); };
const snapshot = () => open;
function setOpen(next: boolean): void {
  if (open === next) return;
  open = next;
  for (const listener of listeners) listener();
}
export function openInterjectDialog(options?: { prefill?: string }): void { prefill = options?.prefill ?? null; setOpen(true); }
export function closeInterjectDialog(): void { prefill = null; setOpen(false); }
export function takeInterjectPrefill(): string | null { const value = prefill; prefill = null; return value; }
export function useInterjectDialogOpen(): boolean { return useSyncExternalStore(subscribe, snapshot, () => false); }

export async function postInterjectionReceipt(text: string, requestId?: string): Promise<InterjectReceipt> {
  const token = getMutationToken();
  if (!token) throw new VerseMutationLockedError();
  const result = await apiPost<unknown>(INTERJECT_POST_PATH, buildInterjectBody(text, requestId), token);
  const receipt = readInterjectReceipt(result);
  if (!receipt) throw new Error('The message could not be confirmed.');
  touchMutationHold();
  return receipt;
}

export async function postInterjection(text: string, requestId?: string): Promise<string> {
  return (await postInterjectionReceipt(text, requestId)).at;
}
