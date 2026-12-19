import { buildDotEvidencePacket, type DotEvidenceDeps } from './dot-evidence-packet.js';
import { resolveDotBridgeOwner } from './dot-bridge-owner.js';
import { formatDotEvidenceReply } from './dot-evidence-reply.js';
import { scrubSecrets } from '../util/scrub.js';

export const DEFAULT_SLACK_DOT_OWNER_LOOKUP_TIMEOUT_MS = 1_500;

export interface SlackDotEvidenceReplyDeps {
  resolveOwner?: () => Promise<string | null>;
  packetDeps: (owner: string | null) => DotEvidenceDeps;
  ownerLookupTimeoutMs?: number;
  scheduleTimeout?: typeof globalThis.setTimeout;
  cancelTimeout?: typeof globalThis.clearTimeout;
  completionNow?: () => Date;
}

const FACTORY_FAILURE_REASON = 'evidence-source-initialization-failed';
const SAFE_OWNER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const readDateMs = (value: Date): number | null => {
  const ms = value.getTime();
  return Number.isFinite(ms) ? ms : null;
};

const normalizeOwner = (owner: string | null): string => {
  const trimmed = owner?.trim() ?? '';
  return SAFE_OWNER.test(trimmed) && scrubSecrets(trimmed) === trimmed ? trimmed : 'unknown';
};

function resolveCompletionInstant(requestNow: Date, deps: SlackDotEvidenceReplyDeps): Date {
  const requestMs = readDateMs(requestNow) ?? readDateMs(new Date()) ?? 0;
  const sampleClock = (read: (() => Date) | undefined): number | null => {
    try {
      if (read === undefined) return readDateMs(new Date());
      return readDateMs(read());
    } catch {
      return null;
    }
  };
  const completionMs = sampleClock(deps.completionNow) ?? sampleClock(undefined) ?? requestMs;
  return new Date(Math.max(requestMs, completionMs));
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
  const owner = await resolveOwnerWithDeadline(deps);
  const completion = resolveCompletionInstant(now, deps);
  let packetDeps: DotEvidenceDeps;
  try {
    packetDeps = deps.packetDeps(owner);
  } catch {
    const normalizedOwner = normalizeOwner(owner);
    return [
      `Phantom evidence as of ${completion.toISOString()} (read-only, grants nothing)`,
      'Status: BLOCKED',
      'Runtime: UNAVAILABLE',
      'Claims: UNAVAILABLE',
      `Bridge owner: ${normalizedOwner}`,
      'Transport: unknown',
      'Suggested read-only test (on runtime host): phm fleet bridge-check --json',
      `Missing: ${normalizedOwner === 'unknown' ? 'bridge-owner-unknown, ' : ''}${FACTORY_FAILURE_REASON}`,
    ].join('\n');
  }
  const packet = buildDotEvidencePacket({
    ...packetDeps,
    now: () => completion,
  });
  return formatDotEvidenceReply(packet);
}
