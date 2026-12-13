/**
 * `ashlr fleet imessage-doctor` — the iMessage permission-readiness
 * report on the fleet surface: the same `readCommsImessageDoctor`
 * projection `phm imessage doctor --json`, the isolated fleet server's
 * `fleet_imessage_doctor` and the native `ashlr_comms_imessage_doctor`
 * tool serve through the one shared adapter, so the surfaces can never
 * disagree. One read-only `comms.imessage-doctor.v1` report carries the
 * shared `buildDoctorReport` five checks verbatim — `config_handle`,
 * `chat_db_readable`, `responsible_binary`, `sqlite3_present` and
 * `automation_messages`, each with its state, detail and fixHint plus
 * the overall ok verdict — under the fixed coverage marker
 * `local-evidence-only-permission-readiness-never-delivery-proof`:
 * readiness evidence only, never proof a message was sent or
 * delivered. The gap this closes: every sibling iMessage read already
 * had a fleet spelling (`imessage-path`, `imessage-acks`,
 * `imessage-tasks`), but the readiness report an operator or agent
 * needs before trusting the intake leg was reachable only through
 * `phm imessage doctor` or an MCP tool — a spelling an agent confined
 * to `ashlr fleet` could not run, and `fleet comms-health`'s channel
 * verdict folds iMessage into one LIVE/DEGRADED/BLOCKED/UNKNOWN state
 * without the per-check fix hints. The read stays server-owned exactly
 * as the MCP surfaces pin it: the config loads through the tolerant
 * strict read, the last-send evidence is pinned to `~/.ashlr-runs` so
 * an `ASHLR_RUNS_DIR` override cannot retarget it, the executable
 * reports its basename rather than an absolute install path, every
 * key, caller root, path, cwd, config, probe or send option is refused
 * before the read runs, and a throwing builder degrades to
 * `sourceState: 'unavailable'` with null doctor evidence — never raw
 * exception text and never an invented healthy report. The default
 * output renders the same per-check lines `phm imessage doctor` prints
 * (fix hint on every state that is not ok/set/info) and `--json`
 * prints the report object verbatim; exit 0 only when every check
 * passes, 1 on a failing or unavailable read, 2 on usage. Read-only:
 * the builder joins existing reads plus bounded `sqlite3 -version` and
 * `ps` probes — no sends, polls, cursor writes, AppleScript, Messages
 * access or comms configuration changes, and a passing report grants
 * no send, pairing or delivery authority.
 */
import {
  readCommsImessageDoctor,
  type CommsImessageDoctorDeps,
  type CommsImessageDoctorReport,
} from '../core/comms/imessage-doctor-mcp.js';

const usage = `Usage: ashlr fleet imessage-doctor [--json]

The fleet spelling of \`phm imessage doctor --json\` — the same
readCommsImessageDoctor projection the isolated fleet server's
fleet_imessage_doctor and the native ashlr_comms_imessage_doctor tools
serve, so the surfaces can never disagree: one report carrying the
shared buildDoctorReport five checks (config_handle, chat_db_readable,
responsible_binary, sqlite3_present, automation_messages) each with
state, detail and fixHint plus the overall ok verdict, under the fixed
coverage marker local-evidence-only-permission-readiness-never-delivery-proof
— readiness evidence only, never delivery proof. The default output is
the same per-check lines \`phm imessage doctor\` prints (a fix hint on
every state that is not ok/set/info); --json prints the report object
verbatim, including sourceState 'unavailable' with null doctor evidence
when the builder cannot run — never an invented healthy report. The
config, chat.db probe, process tree, sqlite3 probe and last-send
evidence stay under the server-owned home; handles are counted never
printed and the executable reports its basename only. Read-only — it
writes nothing, sends nothing, polls nothing and changes no macOS
privacy settings; exit 0 when every check passes, 1 on a failing or
unavailable read, 2 on usage.`;

export interface FleetImessageDoctorDeps extends CommsImessageDoctorDeps {
  output?: (text: string) => void;
  error?: (text: string) => void;
}

/** The same per-check rendering `phm imessage doctor` prints. */
function doctorLines(report: CommsImessageDoctorReport): string[] {
  if (report.doctor === null) {
    return [`iMessage readiness report ${report.sourceState} — no check evidence; never an invented healthy report.`];
  }
  return [
    'iMessage intake readiness (local evidence only; never delivery proof)',
    ...report.doctor.checks.map((c) =>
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
  // The read takes no arguments but --json — the same surface
  // `phm imessage doctor --json` offers; every other token is a usage
  // error, matching the MCP argument rule that refuses any caller
  // root, path, config, probe or send option before the read runs. A
  // refused read answers --json with the standard command envelope on
  // stdout — {schemaVersion, command, readOnly, error:{code,message,
  // fix}} — so a --json consumer never parses prose on stderr for the
  // verdict. --json is read off raw argv because the failing token can
  // precede it.
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    if (args.includes('--json')) output(JSON.stringify({ schemaVersion: 1, command: 'imessage-doctor', readOnly: true,
      error: { code: 'usage', message: usage, fix: 'Run: phm fleet imessage-doctor --help' } }));
    error(usage);
    return 2;
  }
  const report = await readCommsImessageDoctor({ cfg: deps.cfg, build: deps.build });
  if (args[0] === '--json') output(JSON.stringify(report));
  else output(doctorLines(report).join('\n'));
  const ok = report.sourceState === 'ok' && report.doctor !== null && report.doctor.ok === true;
  return ok ? 0 : 1;
}
