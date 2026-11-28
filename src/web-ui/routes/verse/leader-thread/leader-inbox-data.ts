import { getMutationToken, touchMutationHold } from '../../../data/auth-store.js';
import { apiPost } from '../../../data/client.js';
import { VerseControlLockedError } from '../autonomy/control-queries.js';
import { mintInterjectRequestId } from '../fleet/interject-request.js';

/** The desktop shares the durable inbox, authenticated receiver and send policy with the CLI. */
export async function sendLeaderInboxMessage(text: string, requestId?: string): Promise<void> {
  const token = getMutationToken();
  if (!token) throw new VerseControlLockedError();
  await apiPost('/api/verse/leader/inbox', requestId === undefined
    ? { text, source: 'Phantom desktop' }
    : { text, source: 'Phantom desktop', requestId }, token);
  touchMutationHold();
}

/** One request id per composed message: a retry (double submit, a lost
 * response, a reconnect) reposts the same id and the hub lands it once. The
 * key follows the words, so an edited draft is a new message; the caller
 * clears it after a confirmed send. */
export interface LeaderComposeKey { text: string; id: string }

export function leaderComposeKey(current: LeaderComposeKey | null, text: string): LeaderComposeKey {
  return current !== null && current.text === text ? current : { text, id: mintInterjectRequestId() };
}

/** The Leader thread route takes the same text with no comms approval gate; it is the way through while the inbox is held. */
export async function sendLeaderThreadMessage(text: string): Promise<void> {
  const token = getMutationToken();
  if (!token) throw new VerseControlLockedError();
  await apiPost('/api/verse/leader/thread', { text }, token);
  touchMutationHold();
}
