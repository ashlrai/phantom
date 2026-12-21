/**
 * data/held-token-post.ts — the one token-gated POST every write client
 * shares: refuse before any network call when no mutation token is held
 * (each surface supplies its own "locked" error so its copy stays put),
 * send with the held token, then touch the hold on success so a burst of
 * writes doesn't idle-expire mid-session.
 */
import { getMutationToken, touchMutationHold } from './auth-store.js';
import { apiPost } from './client.js';

export async function postWithHeldToken<T>(
  Locked: new () => Error,
  path: string,
  body: unknown,
  // A rest tuple keeps apiPost's arity exactly what the caller passed.
  ...rest: [signal?: AbortSignal]
): Promise<T> {
  const token = getMutationToken();
  if (!token) throw new Locked();
  const result = await apiPost<T>(path, body, token, ...rest);
  touchMutationHold();
  return result;
}
