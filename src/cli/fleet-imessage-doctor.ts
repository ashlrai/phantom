/**
 * `ashlr fleet imessage-doctor` — the iMessage permission-readiness
 * report on the fleet surface: the same `readCommsImessageDoctor`
 * projection the isolated fleet server's `fleet_imessage_doctor` and
 * the native gateway's `ashlr_comms_imessage_doctor` serve through the
 * one shared adapter in `src/core/comms/imessage-doctor-mcp.ts`, so
 * the surfaces can never disagree. It answers the operator's
 * readiness question in one read — "is a handle configured, does
 * chat.db open read-only, which app needs the Full Disk Access and
 * Automation grants, is sqlite3 present and did the last send hit the
 * -1743 Automation block, with the fix hint for each failing check" —
 * through the same `buildDoctorReport` five-check collector
 * `phm imessage doctor` runs, never a second classifier.
 *
 * The gap this closes: `phm imessage doctor` is a `phm`-only spelling
 * and the two MCP tools are not reachable from a shell, while the
 * sibling fleet verbs `imessage-path`, `imessage-acks` and
 * `imessage-tasks` already cover the path states, the bounded ack
 * tail and the task ledger — none answers the five-check readiness
 * question, so an agent confined to `ashlr fleet` had to shell out to
 * `phm` or reach for an MCP client.
 *
 * `--json` prints the `readCommsImessageDoctor` document verbatim —
 * the same document both MCP tools return: the shared envelope
 * (`schemaVersion`, `snapshotKind` `local-persisted`, `authority`
 * `none`, `generatedAt`), `sourceState` (`ok` once the shared builder
 * ran, `unavailable` when it could not — a throwing builder degrades
 * to fixed unavailable evidence, never an invented healthy report or
 * raw exception text), the `coverage` marker
 * (`local-evidence-only-permission-readiness-never-delivery-proof`,
 * which survives even an unavailable read) and `doctor` — the
 * `buildDoctorReport` result verbatim or null: the five fixed checks
 * (`config_handle`, `chat_db_readable`, `responsible_binary`,
 * `sqlite3_present`, `automation_messages`) each with `state`,
 * `detail` and `fixHint`, plus the overall `ok` verdict. The default
 * prints the same evidence as lines — the same
 * `iMessage intake (local evidence only)` head and the same
 * `id: state (detail)` check lines with the indented `fix:` hint for
 * every state outside `ok`/`set`/`info` that `phm imessage doctor`
 * prints; an unavailable read prints the honest
 * `unavailable: imessage-doctor-unreadable` line.
 *
 * The read stays server-owned exactly as both MCP surfaces keep it:
 * the config resolves through the same tolerant strict read, the
 * `responsible_binary` check reports the executable's basename rather
 * than the absolute install path `phm imessage doctor` prints locally,
 * the last-send evidence is pinned to `~/.ashlr-runs` so an
 * `ASHLR_RUNS_DIR` override cannot retarget it, and the payload passes
 * the shared public-JSON sanitize so home paths collapse to `~` and
 * secret-shaped strings scrub before either wire. No caller root,
 * path, cwd, config, probe or send option is accepted and every token
 * but `--json` is a usage error, a write-looking one included, never a
 * silently dropped argument; under `--json` the refused argv still
 * answers the typed command envelope on stdout —
 * `{schemaVersion, command, readOnly, error:{code,message,fix}}` — the
 * same shape the dispatcher-gated fleet verbs print. Read-only: the
 * builder only joins existing reads plus bounded `sqlite3 -version`
 * and `ps` probes — it writes nothing, sends nothing, polls nothing,
 * touches no cursor, runs no AppleScript, reads no Messages content
 * and alters no comms configuration, and a passing report is
 * permission-readiness evidence only, never proof a message was sent
 * or delivered. Exit 0 when the read ran and no check sits in the
 * failing set — the same `report.ok` verdict `phm imessage doctor`
 * applies, so `unknown` and `info` still pass — 1 when the read is
 * unavailable or any check fails, 2 on usage.
 */
import {
  readCommsImessageDoctor,
  type CommsImessageDoctorDeps, type CommsImessageDoctorReport,
} from '../core/comms/imessage-doctor-mcp.js';

const usage = `Usage: ashlr fleet imessage-doctor [--json]

The fleet spelling of the iMessage permission-readiness read — the
same readCommsImessageDoctor projection fleet_imessage_doctor and
ashlr_comms_imessage_doctor serve, so the surfaces can never
disagree: the same buildDoctorReport five-check collector \`phm
imessage doctor\` runs — config_handle, chat_db_readable,
responsible_binary, sqlite3_present and automation_messages, each
with its state, detail and fixHint, plus the overall ok verdict. The
report is local evidence only — permission readiness, never proof a
message was sent or delivered; the config resolves at the
server-owned home, the executable reports its basename, the last-send
store stays pinned to ~/.ashlr-runs and the payload passes the shared
public-JSON sanitize. --json prints the readCommsImessageDoctor
document verbatim — the same document both MCP tools return; the
default prints the same head and \`id: state (detail)\` check lines
with the indented fix hint \`phm imessage doctor\` prints, and an
unavailable read prints \`unavailable: imessage-doctor-unreadable\`.
Every token but --json is a usage error. Read-only — it writes
nothing, sends nothing, polls nothing, touches no cursor, runs no
AppleScript and alters no comms configuration. Exit 0 read with no
failing check (the same report.ok verdict \`phm imessage doctor\`
applies — unknown and info still pass), 1 unavailable read or a
failing check, 2 usage.`;

export interface FleetImessageDoctorDeps extends CommsImessageDoctorDeps {
  /** The shared read; tests inject bound cfg/build seams, a canned report or a spy. Production runs `readCommsImessageDoctor` over the same server-owned roots `phm imessage doctor` and both iMessage-doctor MCP tools use — built lazily so an injected seam never touches the real home. */
  read?: () => Promise<CommsImessageDoctorReport>;
  output?: (text: string) => void;
  error?: (text: string) => void;
}

/** The human lines — the same check rendering `phm imessage doctor` prints for the same five checks. */
function imessageDoctorLines(report: CommsImessageDoctorReport): string[] {
  const doctor = report.doctor;
  if (report.sourceState !== 'ok' || doctor === null) {
    return ['unavailable: imessage-doctor-unreadable'];
  }
  return [
    'iMessage intake (local evidence only)',
    ...doctor.checks.map((c) =>
      `${c.id}: ${c.state} (${c.detail})${c.state === 'ok' || c.state === 'set' || c.state === 'info' ? '' : `\n  fix: ${c.fixHint}`}`),
  ];
}

export async function cmdFleetImessageDoctor(args: string[], deps: FleetImessageDoctorDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs, ahead of the argument check so a
  // help token can never be mistaken for a value.
  if (args.includes('--help') || args.includes('-h')) { output(usage); return 0; }
  // The doctor read takes no arguments but --json — the same surface
  // both iMessage-doctor MCP tools offer (every key refused before any
  // filesystem read); every other token is a usage error, a
  // write-looking or path-looking one included, never a silently
  // dropped argument. A refused read answers --json with the standard
  // command envelope on stdout — {schemaVersion, command, readOnly,
  // error:{code,message,fix}} — the same shape the dispatcher-gated
  // fleet verbs print, so a --json consumer never parses prose on
  // stderr for the verdict. --json is read off raw argv because the
  // failing token can precede it.
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    if (args.includes('--json')) output(JSON.stringify({ schemaVersion: 1, command: 'imessage-doctor', readOnly: true,
      error: { code: 'usage', message: usage, fix: 'Run: phm fleet imessage-doctor --help' } }));
    error(usage);
    return 2;
  }
  let report: CommsImessageDoctorReport;
  try {
    report = await (deps.read ?? (() => readCommsImessageDoctor(deps)))();
  } catch {
    // The same honest verdict both MCP surfaces report when the read
    // itself cannot complete — a read that throws frames nothing and
    // never invents an all-clear.
    report = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: new Date().toISOString(),
      sourceState: 'unavailable',
      coverage: 'local-evidence-only-permission-readiness-never-delivery-proof',
      doctor: null,
    };
  }
  // --json prints the readCommsImessageDoctor document verbatim — the
  // same document fleet_imessage_doctor and
  // ashlr_comms_imessage_doctor return over MCP; the default prints
  // the doctor check lines `phm imessage doctor` shares. Exit follows
  // the same report.ok verdict `phm imessage doctor` applies: 0 once
  // the read ran and every check is outside the failing set, 1 on an
  // unavailable read or any failing check.
  if (args[0] === '--json') output(JSON.stringify(report));
  else output(imessageDoctorLines(report).join('\n'));
  return report.sourceState === 'ok' && report.doctor !== null && report.doctor.ok ? 0 : 1;
}
