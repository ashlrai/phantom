/**
 * `ashlr fleet comms-diagnose` — the comms-wide channel diagnostic on the
 * fleet surface: the same `diagnoseComms` projection `phm comms diagnose
 * [--json]` and both comms-diagnose MCP tools (`fleet_comms_diagnose` on
 * the isolated fleet server, `ashlr_comms_diagnose` on the native `phm
 * mcp` gateway) serve, so the surfaces can never disagree. One read-only
 * rollup answers "is comms healthy" from local evidence alone —
 * transport/enabled/configured and credential presence, the per-leg
 * Telegram poller or iMessage runtime verdicts, the request-ledger
 * pending/outstanding/send-failing counts with windowed/skipped
 * coverage, the local bus and receiver inbox source states, the
 * email-drop evidence, the owner-thread leg counts and coverage, and the
 * Comms-role leg — each leg degrading to its own fixed-code check where
 * an unreadable store reports unavailable with null counts, unknown
 * stays unknown, never a fabricated zero, and the `delivery` check stays
 * `unsupported` because local evidence can never verify end-to-end
 * delivery. An agent confined to `ashlr fleet` answers the comms-health
 * question without shelling out to `phm comms diagnose`; `phm comms
 * health` stays the Telegram-poller-only read, `fleet channel-health`
 * the Slack/iMessage bridge receipt read and `fleet comms-readiness`
 * the cutover verdict — this is the whole-rollup diagnostic. The result
 * carries fixed codes, counts and booleans only — never paths, handles,
 * addresses, subjects, bodies, tokens or exception text — and the read
 * writes nothing, sends nothing, polls nothing and alters no comms
 * configuration. Exit 0 when no check is blocked or unavailable, 1 when
 * any is, 2 on usage.
 */
import { commsDiagnoseLines, diagnoseComms, type CommsDiagnoseDeps } from '../core/comms/diagnose.js';

const usage = `Usage: ashlr fleet comms-diagnose [--json]

The fleet spelling of \`phm comms diagnose\` — the same diagnoseComms
projection the isolated fleet server's fleet_comms_diagnose and the
native ashlr_comms_diagnose tools serve, so the surfaces can never
disagree: one fixed-code check per comms leg (transport, credential,
poller/runtime, requests, local bus, local receiver, email drop,
owner thread, teammate reply gap, Comms role, delivery) plus the
structured evidence fields, every leg reporting its own real state —
unavailable with null counts when a store cannot be read, never an
invented zero. --json prints the diagnoseComms result verbatim; the
human view prints the same lines \`phm comms diagnose\` prints through
the shared commsDiagnoseLines renderer. Local evidence only: config and
counts are never proof of Gmail triage coverage or end-to-end delivery.
Read-only — it sends nothing, polls nothing, writes nothing and grants
no send, pair, setup, cycle, dispatch or delivery authority. Exit 0 when
no check is blocked or unavailable, 1 when any is, 2 on usage.`;

export type FleetCommsDiagnoseDeps = CommsDiagnoseDeps;

export async function cmdFleetCommsDiagnose(args: string[], deps: FleetCommsDiagnoseDeps = {}): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  // The read takes no arguments but --json — the same surface
  // `phm comms diagnose [--json]` offers; every other token is a usage
  // error. A refused read answers --json with the standard command
  // envelope on stdout — {schemaVersion, command, readOnly,
  // error:{code,message,fix}} — the same shape the dispatcher-gated fleet
  // verbs print, so a --json consumer never parses prose on stderr for
  // the verdict. --json is read off raw argv because the failing token
  // can precede it.
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'comms-diagnose', readOnly: true,
      error: { code: 'usage', message: usage, fix: 'Run: phm fleet comms-diagnose --help' } }));
    console.error(usage);
    return 2;
  }
  const result = await diagnoseComms(deps);
  if (args[0] === '--json') console.log(JSON.stringify(result));
  else for (const line of commsDiagnoseLines(result)) console.log(line);
  return result.checks.some(check => check.state === 'blocked' || check.state === 'unavailable') ? 1 : 0;
}
