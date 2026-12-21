import { buildDotEvidencePacket, type DotEvidenceDeps } from '../core/comms/dot-evidence-packet.js';
import { readRuntimeIdentity } from '../core/fleet/runtime-identity.js';
import { defaultRuntimeIdentityDeps } from '../core/fleet/runtime-identity-live.js';
import { defaultTailnetPeersDeps, readTailnetPeers } from '../core/fleet/tailnet-peers.js';
import { readSlackRequestTrace } from '../core/agents/slack-request-trace.js';
import { readFleetBoard } from '../core/fleet/coordination.js';
import { resolveDotBridgeOwner } from '../core/comms/dot-bridge-owner.js';
import { DOT_HANDOFF_SUMMARY } from './fleet-dot-handoff.js';

const usage = 'Usage: ashlr fleet dot-evidence [--json]';
const DEFAULT_OWNER_LOOKUP_TIMEOUT_MS = 1_500;

export interface FleetDotEvidenceCliDeps {
  /** Test seam for the live owner lookup; defaults to resolveDotBridgeOwner. */
  resolveOwner?: () => Promise<string | null>;
  /** Test seam for the default packet readers; defaults to defaultDotEvidenceDeps. */
  packetDeps?: (owner: string | null) => DotEvidenceDeps;
  /** Bound the CLI-only owner lookup so runtime evidence still prints when it stalls. */
  ownerLookupTimeoutMs?: number;
  scheduleTimeout?: typeof globalThis.setTimeout;
  cancelTimeout?: typeof globalThis.clearTimeout;
}

/** Default readers; the bridge owner is resolved by the caller (async) and passed in. */
export function defaultDotEvidenceDeps(owner: string | null): DotEvidenceDeps {
  const t = DOT_HANDOFF_SUMMARY.transport;
  return {
    now: () => new Date(),
    readRuntime: () => readRuntimeIdentity(defaultRuntimeIdentityDeps()),
    readTailnet: () => readTailnetPeers(defaultTailnetPeersDeps()),
    readBoard: () => readFleetBoard({ reap: false }),
    readSlack: () => readSlackRequestTrace(),
    transport: { phantomToDot: t.phantomToDot, teammateTransport: t.teammateTransport, hostQualification: t.hostQualification },
    // Only a live advisory claim naming dot-handoff counts; otherwise null stays "unknown".
    bridgeOwner: () => owner,
  };
}

async function resolveOwnerWithDeadline(cliDeps: FleetDotEvidenceCliDeps): Promise<string | null> {
  const resolveOwner = cliDeps.resolveOwner ?? resolveDotBridgeOwner;
  const ownerLookupTimeoutMs = cliDeps.ownerLookupTimeoutMs ?? DEFAULT_OWNER_LOOKUP_TIMEOUT_MS;
  const scheduleTimeout = cliDeps.scheduleTimeout ?? globalThis.setTimeout;
  const cancelTimeout = cliDeps.cancelTimeout ?? globalThis.clearTimeout;

  let timer: ReturnType<typeof setTimeout> | null = null;
  const observedOwner = Promise.resolve()
    .then(() => resolveOwner())
    .then(
      owner => owner,
      () => null,
    );
  const deadline = new Promise<string | null>(resolve => {
    timer = scheduleTimeout(() => {
      timer = null;
      resolve(null);
    }, ownerLookupTimeoutMs);
  });

  try {
    return await Promise.race([observedOwner, deadline]);
  } finally {
    if (timer !== null) {
      cancelTimeout(timer);
      timer = null;
    }
  }
}

/** Read-only sanitized evidence packet for Dot's Slack request. Exit 0 only when nothing is missing. */
export async function cmdFleetDotEvidence(
  args: string[],
  deps?: DotEvidenceDeps,
  cliDeps: FleetDotEvidenceCliDeps = {},
): Promise<number> {
  let json = false;
  for (const arg of args) {
    if (arg === '--help' || arg === '-h') { console.log(usage); return 0; }
    if (arg === '--json' && !json) json = true;
    else { console.error(usage); return 2; }
  }
  const packetDeps = cliDeps.packetDeps ?? defaultDotEvidenceDeps;
  const packet = buildDotEvidencePacket(deps ?? packetDeps(await resolveOwnerWithDeadline(cliDeps)));
  const code = packet.missing.length === 0 ? 0 : 1;
  if (json) { console.log(JSON.stringify(packet, null, 2)); return code; }
  const s = (v: unknown): string => JSON.stringify(v).replace(/[\u007f-\u009f\u2028\u2029]/g,
    c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  console.log([
    `runtime: ${s(packet.runtime)}`,
    `tailnet: ${s(packet.tailnet)}`,
    `claims: ${s(packet.claims)}`,
    `slack: ${s(packet.slack)}`,
    `bridge: ${s(packet.bridge)}`,
    `missing: ${packet.missing.length === 0 ? 'none' : packet.missing.join(', ')}`,
  ].join('\n'));
  return code;
}
