/** Plain-text Slack reply for Dot's live-evidence ask, rendered from the
 * sanitized DotEvidencePacket. Pure: no reads, grants nothing. */
import type { DotEvidencePacket } from './dot-evidence-packet.js';

const MAX_REPLY_CHARS = 1500;
const MAX_CLAIM_LINES = 5;
const SUGGESTED_TEST = 'Suggested read-only test (on runtime host): phm fleet bridge-check --json';
const PROFILES = [
  { asOf: 80, field: 160, owner: 220, transport: 220, claim: [80, 72, 72, 48, 48] },
  { asOf: 64, field: 96, owner: 128, transport: 128, claim: [64, 56, 56, 40, 40] },
  { asOf: 48, field: 48, owner: 64, transport: 64, claim: [48, 40, 40, 32, 32] },
  { asOf: 24, field: 24, owner: 24, transport: 24, claim: [24, 24, 24, 24, 24] },
] as const;

const clean = (value: unknown): string => String(value)
  .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
  .replace(/(^|\s)\/[^\s]*/g, '$1[path]')
  .replace(/\s+/g, ' ')
  .trim();
const clip = (value: string, maxChars: number): string => value.length <= maxChars ? value : `${value.slice(0, Math.max(1, maxChars) - 1)}…`;
const join = (lines: readonly string[]): string => lines.join('\n');
const missingText = (missing: string[], maxChars: number): string => {
  if (missing.length === 0) return 'none';
  const kept: string[] = [];
  for (const reason of missing.map(clean)) {
    const next = [...kept, reason].join(', ');
    if (next.length > maxChars) break;
    kept.push(reason);
  }
  const text = kept.length > 0 ? kept.join(', ') : clip(clean(missing[0]), maxChars);
  return kept.length < missing.length && `${text}, …`.length <= maxChars ? `${text}, …` : text;
};

export function formatDotEvidenceReply(packet: DotEvidencePacket): string {
  const claims = 'state' in packet.claims ? [] : packet.claims.claims.slice(0, MAX_CLAIM_LINES);
  const render = (profile: (typeof PROFILES)[number]): string[] => {
    const runtime = 'state' in packet.runtime
      ? 'Runtime: UNAVAILABLE'
      : `Runtime: ${clip(clean(packet.runtime.host), profile.field)} installed ${clip(clean(packet.runtime.installedVersion), profile.field)} source ${clip(clean(packet.runtime.sourceVersion), profile.field)}${packet.runtime.versionDrift ? ' drift' : ''} fleet-state ${clean(packet.runtime.fleetState.ageSeconds)}s${packet.runtime.fleetState.stale === true ? ' STALE' : ''}`;
    const lines = [
      `Phantom evidence as of ${clip(clean(packet.asOf), profile.asOf)} (read-only, grants nothing)`,
      runtime,
      'state' in packet.claims ? 'Claims: UNAVAILABLE' : `Claims: ${packet.claims.claims.length} live`,
      `Bridge owner: ${clip(clean(packet.bridge.owner) || 'unknown', profile.owner)}`,
      `Transport: ${clip(clean(packet.bridge.transport.phantomToDot), profile.transport)}`,
      SUGGESTED_TEST,
    ];
    return [...lines, `Missing: ${missingText(packet.missing, Math.max(1, MAX_REPLY_CHARS - join(lines).length - 1 - 'Missing: '.length))}`];
  };

  let base = render(PROFILES.at(-1) ?? PROFILES[0]);
  let profile = PROFILES.at(-1) ?? PROFILES[0];
  for (const candidate of PROFILES) {
    const next = render(candidate);
    if (join(next).length <= MAX_REPLY_CHARS) { base = next; profile = candidate; break; }
  }
  const [head, runtime, claimsLine, ownerLine, transportLine, testLine, missingLine] = base;
  const keptClaims: string[] = [];
  for (const claim of claims) {
    const [id, repo, agent, state, expiresAt] = profile.claim;
    const line = `- ${clip(clean(claim.id), id)} ${clip(clean(claim.repo), repo)} ${clip(clean(claim.agent), agent)} ${clip(clean(claim.state), state)} until ${clip(clean(claim.expiresAt), expiresAt)}`;
    if (join([head, runtime, claimsLine, ...keptClaims, line, ownerLine, transportLine, testLine, missingLine]).length > MAX_REPLY_CHARS) break;
    keptClaims.push(line);
  }
  return join([head, runtime, claimsLine, ...keptClaims, ownerLine, transportLine, testLine, missingLine]);
}
