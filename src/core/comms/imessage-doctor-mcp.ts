/**
 * Comms iMessage-doctor MCP adapter: the local iMessage leg's
 * permission-readiness report — `buildDoctorReport`, the same five-check
 * projection `phm imessage doctor --json` prints. Served twice off this
 * one implementation: `fleet_imessage_doctor` on the isolated
 * phantom-fleet server (through the `src/mcp/fleet-imessage-doctor.ts`
 * shim) and `ashlr_comms_imessage_doctor` on the native `phm mcp`
 * gateway (`handleCommsImessageDoctorTool`), so the two surfaces can
 * never disagree on the argument rule, the envelope or the honest
 * verdict.
 *
 * `ashlr_comms_channel_health` reports the iMessage bridge's one
 * LIVE/DEGRADED/BLOCKED/UNKNOWN verdict with its request-coverage
 * proof; `ashlr_comms_imessage_path` the fixed-code platform,
 * configuration, chat.db, cursor, transport and collaborator states;
 * `ashlr_comms_imessage_acks` the bounded intake-ack tail;
 * `ashlr_comms_imessage_tasks` the teammate task ledger;
 * `ashlr_comms_teammate_latency` the reply-latency summary and
 * `ashlr_comms_readiness` the cutover capability rollup — none answers
 * the operator's readiness question in one call: "is a handle
 * configured, does chat.db open read-only, which app needs the Full
 * Disk Access and Automation grants, is sqlite3 present and did the
 * last send hit the -1743 Automation block, with the fix hint for each
 * failing check" — so an MCP-connected agent on the native gateway had
 * to shell out to `phm imessage doctor` or reach for the isolated fleet
 * server.
 *
 * No caller input: the config, chat.db probe, process tree, sqlite3
 * probe and last-send evidence all stay under the process home — the
 * same roots `phm imessage doctor` reads, with the last-send store
 * pinned to `~/.ashlr-runs` exactly as every sibling iMessage MCP read
 * pins it so an `ASHLR_RUNS_DIR` override cannot retarget the read —
 * and every key, caller root, path, cwd, config, probe or send option
 * is refused before the read runs. Read-only: the builder only joins
 * existing reads plus bounded `sqlite3 -version` and `ps` probes — no
 * sends, polls, cursor writes, AppleScript, Messages access or comms
 * configuration changes, and a passing report is readiness evidence
 * only, never proof a message was sent or delivered. The report keeps
 * its fixed check ids, states, details and fix hints verbatim —
 * passed through the shared public-JSON sanitize so home paths collapse
 * to `~` and secret-shaped strings scrub before either wire — the
 * config_handle check counts allowlisted handles without printing them
 * and responsible_binary reports the executable's basename and the
 * responsible app name — never an absolute install path, handle or
 * message text — exactly the boundary every sibling iMessage read
 * keeps. A throwing builder degrades to sourceState 'unavailable' with
 * null doctor evidence — never raw exception text and never an
 * invented healthy report.
 */
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { loadConfigReadOnlyStrict } from '../config.js';
import { buildDoctorReport, readLastSend, type DoctorDeps } from '../integrations/imessage.js';
import { sanitizePublicJson } from '../util/public-json.js';
import type { AshlrConfig } from '../types.js';

/** The five-check readiness report `buildDoctorReport` returns verbatim. */
export type CommsImessageDoctorEvidence = Awaited<ReturnType<typeof buildDoctorReport>>;

export interface CommsImessageDoctorReport {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
  /** 'ok' once the shared builder ran; 'unavailable' when it could not. */
  sourceState: 'ok' | 'unavailable';
  /** Scope marker survives even an unavailable read: readiness, never delivery. */
  coverage: 'local-evidence-only-permission-readiness-never-delivery-proof';
  /** The shared doctor report verbatim; null when the builder could not run. */
  doctor: CommsImessageDoctorEvidence | null;
}

export interface CommsImessageDoctorDeps {
  /** Config loader; default the tolerant strict read `phm imessage doctor` shares (test seam). */
  cfg?: () => AshlrConfig | null;
  /** Report builder; default buildDoctorReport (test seam). */
  build?: (deps: DoctorDeps) => Promise<CommsImessageDoctorEvidence>;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. This tool
 * takes no arguments — a caller-supplied dir, root, cwd, path, config,
 * probe or send option is an argument error, rejected before any
 * filesystem read.
 */
export function parseCommsImessageDoctorArgs(args: Record<string, unknown>): Record<string, never> | null {
  return Object.keys(args).length === 0 ? {} : null;
}

/**
 * Delegates to buildDoctorReport at the server-owned config and returns
 * its report verbatim under `doctor`: the five fixed checks
 * (config_handle, chat_db_readable, responsible_binary,
 * sqlite3_present, automation_messages) each with state, detail and
 * fixHint, plus the overall ok verdict. The builder sees the same
 * config the CLI loads — a malformed config resolves null and the
 * config_handle check reports 'unavailable' honestly — and the
 * executable's basename rather than its absolute install path, the one
 * diagnostic the CLI prints that would leak the server's install
 * layout over MCP. A throwing builder degrades to sourceState
 * 'unavailable' with null doctor evidence rather than an invented
 * healthy report or raw error text.
 */
export async function readCommsImessageDoctor(
  deps: CommsImessageDoctorDeps = {},
): Promise<CommsImessageDoctorReport> {
  const base = {
    schemaVersion: 1 as const,
    snapshotKind: 'local-persisted' as const,
    authority: 'none' as const,
    generatedAt: new Date().toISOString(),
    coverage: 'local-evidence-only-permission-readiness-never-delivery-proof' as const,
  };
  const loadCfg = deps.cfg ?? (() => {
    try { return loadConfigReadOnlyStrict(); } catch { return null; }
  });
  const build = deps.build ?? buildDoctorReport;
  try {
    const doctor = await build({
      cfg: loadCfg(),
      execPath: basename(process.execPath),
      lastSend: () => readLastSend(join(homedir(), '.ashlr-runs')),
    });
    return { ...base, sourceState: 'ok', doctor: sanitizePublicJson(doctor) as CommsImessageDoctorEvidence };
  } catch {
    return { ...base, sourceState: 'unavailable', doctor: null };
  }
}

/**
 * Execute one `ashlr_comms_imessage_doctor` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * readiness read verbatim — its own fixed-code checks and ok verdict or
 * the `unavailable` sourceState, never an invented healthy report.
 */
export async function handleCommsImessageDoctorTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsImessageDoctorArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsImessageDoctor();
}
