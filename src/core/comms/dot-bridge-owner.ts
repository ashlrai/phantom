/** Resolves the Dot bridge owner from live evidence only: the one live advisory
 * claim on the Hub repo that names the `dot-handoff` surface. Landed history is
 * deliberately not read (no git log reader), and nothing is ever invented. */
import { readSurfaceOwner, type SurfaceOwnerReport } from '../fleet/surface-owner.js';
import { scrubSecrets } from '../util/scrub.js';

const UNKNOWN = 'UNKNOWN';
const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface ResolveDotBridgeOwnerDeps {
  now?: () => number;
}

const safeToken = (value: unknown): string | null =>
  typeof value === 'string' && value !== UNKNOWN && SAFE_TOKEN.test(value) && scrubSecrets(value) === value ? value : null;

const finiteEpochMs = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export async function resolveDotBridgeOwner(
  read: (surface: string) => Promise<SurfaceOwnerReport | null> = (s) => readSurfaceOwner(s, {}),
  deps: ResolveDotBridgeOwnerDeps = {},
): Promise<string | null> {
  try {
    const report = await read('dot-handoff');
    const completedAt = finiteEpochMs((deps.now ?? Date.now)());
    if (!report || completedAt === null) return null;
    if (report.schemaVersion !== 1 || report.authority !== 'none' || report.surface !== 'dot-handoff') return null;
    if (report.ownerSource !== 'advisory-claim') return null;
    const owner = safeToken(report.owner);
    if (owner === null || !Array.isArray(report.liveClaims) || report.liveClaims.length !== 1) return null;
    const claim = report.liveClaims[0];
    const claimId = safeToken(claim?.id);
    const agent = safeToken(claim?.agent);
    const expiresInSeconds = claim?.expiresInSeconds;
    if (claimId === null || agent === null || agent !== owner) return null;
    if (typeof expiresInSeconds !== 'number' || !Number.isFinite(expiresInSeconds) || expiresInSeconds <= 0) return null;
    const asOf = typeof report.asOf === 'string' ? Date.parse(report.asOf) : Number.NaN;
    if (!Number.isFinite(asOf) || asOf > completedAt) return null;
    if (asOf + (expiresInSeconds * 1000) <= completedAt) return null;
    return owner;
  } catch {
    return null;
  }
}
