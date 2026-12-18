import { buildDotEvidencePacket, type DotEvidenceDeps } from './dot-evidence-packet.js';
import { resolveDotBridgeOwner } from './dot-bridge-owner.js';
import { formatDotEvidenceReply } from './dot-evidence-reply.js';

export const DEFAULT_SLACK_DOT_OWNER_LOOKUP_TIMEOUT_MS = 1_500;

export interface SlackDotEvidenceReplyDeps {
  resolveOwner?: () => Promise<string | null>;
  packetDeps: (owner: string | null) => DotEvidenceDeps;
  ownerLookupTimeoutMs?: number;
  scheduleTimeout?: typeof globalThis.setTimeout;
  cancelTimeout?: typeof globalThis.clearTimeout;
}

async function resolveOwnerWithDeadline(deps: SlackDotEvidenceReplyDeps): Promise<string | null> {
  const resolveOwner = deps.resolveOwner ?? resolveDotBridgeOwner;
  const ownerLookupTimeoutMs = deps.ownerLookupTimeoutMs ?? DEFAULT_SLACK_DOT_OWNER_LOOKUP_TIMEOUT_MS;
  const scheduleTimeout = deps.scheduleTimeout ?? globalThis.setTimeout;
  const cancelTimeout = deps.cancelTimeout ?? globalThis.clearTimeout;

  let timer: ReturnType<typeof setTimeout> | null = null;
  const observedOwner = Promise.resolve()
    .then(() => resolveOwner())
    .then(owner => owner, () => null);
  const deadline = new Promise<string | null>(resolve => {
    timer = scheduleTimeout(() => {
      timer = null;
      resolve(null);
    }, ownerLookupTimeoutMs);
  });

  try {
    return await Promise.race([observedOwner, deadline]);
  } finally {
    if (timer !== null) cancelTimeout(timer);
  }
}

export async function composeSlackDotEvidenceReply(
  now: Date,
  deps: SlackDotEvidenceReplyDeps,
): Promise<string> {
  const packet = buildDotEvidencePacket({
    ...deps.packetDeps(await resolveOwnerWithDeadline(deps)),
    now: () => now,
  });
  return formatDotEvidenceReply(packet);
}
