/**
 * `ashlr fleet imessage-doctor` — the iMessage intake readiness read on the
 * fleet surface: the same `buildDoctorReport` five-check projection
 * `phm imessage doctor [--json]` prints, so the surfaces can never
 * disagree — the shared `imessageDoctorLines` renderer gives both
 * spellings byte-identical human output and --json prints the report
 * verbatim. One read-only report answers "is a handle configured, does
 * chat.db open read-only, which app needs the Full Disk Access and
 * Automation grants, is sqlite3 present and did the last send hit the
 * -1743 Automation block" — each check carrying its state, detail and
 * fixHint, plus the overall `ok` verdict the exit code mirrors (0 when
 * nothing is blocked or missing, 1 otherwise, the same verdict
 * `phm imessage doctor` and `ashlr fleet channel-health` give). The gap
 * this closes: `phm fleet imessage-path`, `imessage-acks` and
 * `imessage-tasks` already serve the bounded evidence reads and both MCP
 * surfaces (`fleet_imessage_doctor`, `ashlr_comms_imessage_doctor`)
 * already serve this report — but an agent confined to `ashlr fleet`
 * had no spelling for the readiness verdict every channel-health deep
 * link and the cutover-readiness `NEXT_IMSG_DOCTOR` step names, and the
 * unified comms inbox's channel-degraded iMessage item points at `phm
 * imessage doctor` — a spelling it could not run. The config load stays
 * the same tolerant strict read `phm imessage doctor` applies (a
 * malformed config resolves null and the config_handle check reports
 * `unavailable` honestly), the last-send evidence reads the same
 * `ASHLR_RUNS_DIR`/`~/.ashlr-runs` root the CLI reads — the MCP-only
 * `~/.ashlr-runs` pin and basename'd execPath are wire-scrub concerns
 * this local spelling never needed — and no caller root, path, config,
 * probe or send option is accepted. Read-only: the builder only joins
 * existing reads plus bounded `sqlite3 -version` and `ps` probes — no
 * sends, polls, cursor writes, AppleScript, Messages access or comms
 * configuration changes, and a passing report is readiness evidence
 * only, never proof a message was sent or delivered; handles never
 * print (config_handle counts allowlisted handles without naming them).
 * `phm imessage poll`, `respond` and `replies` stay the intake writes:
 * this verb starts nothing.
 */
import { loadConfigReadOnlyStrict } from '../core/config.js';
import {
  buildDoctorReport, imessageDoctorLines,
  type DoctorDeps, type DoctorReport,
} from '../core/integrations/imessage.js';
import type { AshlrConfig } from '../core/types.js';

const usage = `Usage: ashlr fleet imessage-doctor [--json]

The fleet spelling of \`phm imessage doctor\` — the same
buildDoctorReport five-check readiness projection the isolated fleet
server's fleet_imessage_doctor and the native
ashlr_comms_imessage_doctor tools serve, so the surfaces can never
disagree: config_handle, chat_db_readable, responsible_binary,
sqlite3_present and automation_messages each with state, detail and
fixHint, plus the overall ok verdict the exit code mirrors (0 when
nothing is blocked or missing, 1 otherwise — the same verdict \`phm
imessage doctor\` gives). The default output is the same human rendering
\`phm imessage doctor\` prints and --json prints the report verbatim.
Local evidence only — a passing report is readiness evidence, never
proof a message was sent or delivered; handles never print. Read-only:
it writes nothing, sends nothing, polls nothing and changes no comms
configuration; \`phm imessage poll|respond|replies\` stay the intake
writes this verb never runs. Exit 0 on ok, 1 on a failing check, 2 on
usage.`;

export interface FleetImessageDoctorDeps {
  /** Config loader; default the tolerant strict read `phm imessage doctor` shares (test seam). */
  cfg?: () => AshlrConfig | null;
  /** Report builder; default buildDoctorReport run against the loaded config (test seam). */
  build?: (deps: DoctorDeps) => Promise<DoctorReport>;
  output?: (text: string) => void;
  error?: (text: string) => void;
}

export async function cmdFleetImessageDoctor(args: string[], deps: FleetImessageDoctorDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs, ahead of the argument check so a
  // help token can never be mistaken for a value.
  if (args.includes('--help') || args.includes('-h')) { output(usage); return 0; }
  // The readiness read takes no arguments but --json — the same surface
  // `phm imessage doctor [--json]` offers; every other token is a usage
  // error. A refused read answers --json with the standard command
  // envelope on stdout — {schemaVersion, command, readOnly,
  // error:{code,message,fix}} — the same shape the dispatcher-gated fleet
  // verbs print, so a --json consumer never parses prose on stderr for
  // the verdict. --json is read off raw argv because the failing token
  // can precede it.
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    if (args.includes('--json')) output(JSON.stringify({ schemaVersion: 1, command: 'imessage-doctor', readOnly: true,
      error: { code: 'usage', message: usage, fix: 'Run: phm fleet imessage-doctor --help' } }));
    error(usage);
    return 2;
  }
  const loadCfg = deps.cfg ?? (() => {
    try { return loadConfigReadOnlyStrict(); } catch { return null; }
  });
  const report = await (deps.build ?? buildDoctorReport)({ cfg: loadCfg() });
  if (args[0] === '--json') output(JSON.stringify(report));
  else output(imessageDoctorLines(report).join('\n'));
  // The same verdict `phm imessage doctor` exits on: 0 when no check is
  // blocked or missing, 1 otherwise — readiness is the payload, not a
  // failure of the read itself.
  return report.ok ? 0 : 1;
}
