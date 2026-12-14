/**
 * Surface-ownership MCP adapter: the read-only sanitized join between the
 * advisory coordination ledger and the landed origin/master path history —
 * `readSurfaceOwner`, the same `SurfaceOwnerReport` `phm fleet
 * surface-owner <surface>` prints and the isolated fleet server's
 * `fleet_surface_owner` serves. Served twice off this one implementation:
 * `fleet_surface_owner` on the isolated phantom-fleet server (through the
 * `src/mcp/fleet-surface-owner.ts` shim) and `ashlr_fleet_surface_owner`
 * on the native `phm mcp` gateway (`handleFleetSurfaceOwnerTool`), so the
 * two surfaces can never disagree on the argument rule, the surface
 * catalog, the read deadline or a degraded read's verdict.
 *
 * The gap this closes on the native gateway: `ashlr_fleet_coordination_claims`
 * lists the live advisory claim rows and `ashlr_fleet_coordination_board`
 * carries them inside the whole-board read, `ashlr_fleet_claim_execution`
 * joins claims to worker processes and `ashlr_agent_bus_claims` reads the
 * separate bus claim-store table — none answers "who owns the Slack
 * bridge, the iMessage bridge, the Dot handoff or the coordination
 * ledger itself right now, with what evidence" in one call, so an
 * MCP-connected agent on the native gateway had to shell out to
 * `phm fleet surface-owner` or reach for the isolated fleet server
 * before routing comms-surface work.
 *
 * Argument rule: `surface` is required and must name one of the closed
 * SURFACES catalog entries — every other key, caller root, path, cwd or
 * option is refused before any store read, and the coordination ledger,
 * git history reader, clocks and every store root stay server-owned.
 *
 * The result is the sanitized report verbatim plus the authority note:
 * schemaVersion 1, authority 'none', surface, asOf, owner
 * ('UNKNOWN' when no single live Hub-repo claim names the surface —
 * never an invented owner), ownerSource ('advisory-claim' or 'none'),
 * liveClaims (id, agent label, expiresInSeconds — claim task text never
 * leaves the reader), lastLanded (newest landed job/PR/path evidence or
 * null), scannedPaths, reasons and note. Claims are advisory
 * coordination, never execution authority, and landed history never
 * promotes itself to owner. A coordination board that cannot be read
 * reports owner UNKNOWN with the missing-ledger reason, a git history
 * read that fails or stalls past the deadline reports the bounded
 * 'surface owner: read deadline exceeded'/'reader failed' reason with
 * owner UNKNOWN — unknown stays unknown, never an invented owner or a
 * fabricated landed row.
 *
 * Read-only: the read joins the coordination board and bounded origin/
 * master history only — no caller-supplied log, board or clock is
 * accepted on either surface — writes nothing, claims nothing, sends
 * nothing and grants no dispatch, claim or merge authority; the tool
 * is read-class so KILL never gates it.
 */
import { readSurfaceOwner, SURFACES, type SurfaceOwnerDeps, type SurfaceOwnerReport } from './surface-owner.js';
import { gitSurfaceLog } from './surface-owner-git-log.js';
import { sanitizePublicJson } from '../util/public-json.js';

const NOTE = "Read-only sanitized surface ownership evidence. Claims are advisory only; this grants no dispatch, claim or merge authority. Reads this computer's ledger and origin/master history; landed history is not ownership. No caller root, path or cwd is accepted, and the tool never writes anything.";

/** Reject unknown surfaces and every extra key before reading any host state. */
export function parseFleetSurfaceOwnerArgs(args: Record<string, unknown>): { surface: string } | null {
  return Object.keys(args).length === 1 && Object.hasOwn(args, 'surface')
    && typeof args.surface === 'string' && Object.hasOwn(SURFACES, args.surface)
    ? { surface: args.surface } : null;
}

export const SURFACE_OWNER_READ_DEADLINE_MS = 5_000;

export async function readFleetSurfaceOwner(
  surface: string, deps: SurfaceOwnerDeps = {}, deadlineMs = SURFACE_OWNER_READ_DEADLINE_MS,
) {
  if (!Object.hasOwn(SURFACES, surface)) return null;
  const timeout = Symbol('read deadline');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let report: SurfaceOwnerReport | null;
  try {
    // The race bounds waiting, not the host operation. Its rejection handler
    // remains attached after timeout so late failures are consumed.
    report = await Promise.race([
      Promise.resolve().then(() => readSurfaceOwner(surface, { ...deps, log: deps.log ?? gitSurfaceLog })),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timeout), deadlineMs);
      }),
    ]);
  } catch (error) {
    let asOf: string;
    try { asOf = new Date((deps.now ?? Date.now)()).toISOString(); }
    catch { asOf = new Date().toISOString(); }
    report = {
      schemaVersion: 1, authority: 'none', surface, asOf,
      owner: 'UNKNOWN', ownerSource: 'none', liveClaims: [], lastLanded: null,
      scannedPaths: [], reasons: [error === timeout
        ? 'surface owner: read deadline exceeded' : 'surface owner: reader failed'],
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  return sanitizePublicJson(report === null ? null : { ...report, note: NOTE });
}

interface SurfaceOwnerMcpMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

const surfaceOwnerMeta = (): SurfaceOwnerMcpMeta => ({
  schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
  generatedAt: new Date().toISOString(),
});

/**
 * Execute one `ashlr_fleet_surface_owner` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * same sanitized surface-ownership report `fleet_surface_owner` serves —
 * the coordination-ledger owner verdict plus landed origin/master
 * evidence — under the standard MCP envelope. `deps` is the test seam:
 * production callers pass nothing and every store root stays
 * server-owned.
 */
export async function handleFleetSurfaceOwnerTool(
  args: Record<string, unknown>, deps: SurfaceOwnerDeps = {},
): Promise<unknown> {
  const parsed = parseFleetSurfaceOwnerArgs(args);
  if (parsed === null) return { error: 'invalid' };
  const report = await readFleetSurfaceOwner(parsed.surface, deps);
  if (report === null) return { error: 'invalid' };
  return { ...surfaceOwnerMeta(), ...report };
}
