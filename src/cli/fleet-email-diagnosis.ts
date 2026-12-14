/**
 * `ashlr fleet email-diagnosis` — the dedicated email-drop diagnosis on
 * the fleet surface: the same `readCommsEmailDiagnosis` projection the
 * isolated fleet server's `fleet_email_diagnosis` and the native
 * gateway's `ashlr_comms_email_diagnosis` serve through the one shared
 * adapter in `src/core/comms/email-diagnosis-mcp.ts`, so the surfaces
 * can never disagree. It answers "why are local email replies not
 * flowing" from local evidence alone through the same
 * `diagnoseEmailDrop` collector `phm comms diagnose`'s email-drop leg
 * runs — never a second classifier — where `fleet comms-diagnose`
 * folds the same evidence up inside the comms-wide fixed-code check
 * list beside eleven other legs, `fleet email-outbox` reports the
 * whole reply-outbox census and `fleet email-outbox-await`/
 * `fleet email-outbox-batch-await` wait on named artifacts — none
 * answers the dedicated email-leg question in one read, so an agent
 * confined to `ashlr fleet` previously had to shell out to `phm comms
 * diagnose` or reach for an MCP tool.
 *
 * `--json` prints the `readCommsEmailDiagnosis` document verbatim —
 * the same document both MCP tools return: the shared envelope
 * (`schemaVersion`, `snapshotKind` `local-persisted`, `authority`
 * `none`, `generatedAt`) plus `sourceState` (`ok` once the shared
 * collector ran, `unavailable` when it could not — a throwing
 * collector degrades to fixed unavailable evidence, never an invented
 * healthy diagnosis or raw exception text), the `coverage` marker
 * (`local-evidence-only-not-gmail-triage-or-proof-of-delivery`, which
 * survives even an unavailable read) and `diagnosis` — the
 * `diagnoseEmailDrop` result verbatim or null: fixed-code `config`,
 * `polling`, `sendReplies`, `outbox` availability and `replies` states,
 * the observed `counts` (queued/drafted/sent/stuck — null when the
 * outbox could not be read, unknown stays unknown) and the email
 * `checks` with their states, reasons and next steps. A missing or
 * invalid saved config, a paused poll, draft-only mode and a missing
 * or unreadable outbox each report their own fixed state and never
 * invent healthy counts; this is local config/outbox observation
 * only — never proof of Gmail triage, sending or end-to-end
 * delivery.
 *
 * The default prints the same evidence as lines: the coverage head, a
 * `config=… polling=… sendReplies=… outbox=… replies=…` summary, the
 * `email-outbox-counts:` line `commsDiagnoseLines` prints for the same
 * counts and one `id: state (reason); next: step` line per email
 * check — the identical check-line shape the `phm comms diagnose`
 * human view shares, scoped to the email leg. An unavailable read
 * prints the honest `unavailable: email-diagnosis-unreadable` line.
 *
 * The saved email-drop config resolves at the server-owned
 * `~/.ashlr-runs` runs dir exactly as `phm comms diagnose`,
 * `fleet_email_diagnosis` and `ashlr_comms_email_diagnosis` resolve it
 * — no caller root, path, cwd, clock or send option is accepted and
 * every token but `--json` is a usage error, a write-looking one
 * included, never a silently dropped argument; under `--json` the
 * refused argv still answers the typed command envelope on stdout —
 * `{schemaVersion, command, readOnly, error:{code,message,fix}}` — the
 * same shape the dispatcher-gated fleet verbs print. Read-only: the
 * projection joins existing reads, writes nothing, sends nothing,
 * drafts nothing, retries nothing and alters no comms
 * configuration — `sendReplies` and `confirmedByMason` stay exactly as
 * saved — and the read grants no send, pair, setup, cycle, dispatch
 * or delivery authority. Exit 0 when the collector ran and every
 * email check is `ok` or `unsupported` (draft-only is deliberate, not
 * a failure), 1 when the collector is unavailable or any check is
 * `blocked`/`unavailable` — the same verdict rule `phm comms diagnose`
 * applies scoped to the email leg — 2 on usage.
 */
import {
  readCommsEmailDiagnosis,
  type CommsEmailDiagnosisDeps, type CommsEmailDiagnosisReport,
} from '../core/comms/email-diagnosis-mcp.js';

const COVERAGE_LINE = 'local evidence only; not Gmail triage coverage or proof of delivery';

const usage = `Usage: ashlr fleet email-diagnosis [--json]

The fleet spelling of the dedicated email-drop diagnosis — the same
readCommsEmailDiagnosis projection fleet_email_diagnosis and
ashlr_comms_email_diagnosis serve, so the surfaces can never disagree:
"why are local email replies not flowing" answered from local evidence
alone through the same diagnoseEmailDrop collector \`phm comms
diagnose\`'s email-drop leg runs — never a second classifier. The
diagnosis reports fixed-code config, polling, sendReplies, outbox
availability and replies states plus the observed outbox counts when
readable, the email checks with their reasons and next steps, and the
local-evidence-only coverage marker — never recipients, subjects,
bodies, absolute paths, transport errors or raw exception text; a
missing or invalid saved config, a paused poll, draft-only mode and a
missing or unreadable outbox each report their own fixed state and
never invent healthy counts, and a collector failure reports
sourceState unavailable with a null diagnosis. fleet comms-diagnose
rolls the same evidence up inside the comms-wide check list, fleet
email-outbox reports the whole reply-outbox census and fleet
email-outbox-await/-batch-await wait on named artifacts — none answers
the dedicated email-leg question in one read. --json prints the
readCommsEmailDiagnosis document verbatim — the same document both MCP
tools return; the default prints the summary states, the outbox counts
line and the same \`id: state (reason); next: step\` check lines the
comms diagnose human view shares. The saved email-drop config resolves
at the server-owned ~/.ashlr-runs runs dir exactly as \`phm comms
diagnose\` resolves it — no caller root, path, cwd or send option is
accepted; every token but --json is a usage error. Read-only — it
writes nothing, sends nothing, drafts nothing, retries nothing and
alters no comms configuration, and this is local config/outbox
observation only — never proof of Gmail triage, sending or
end-to-end delivery. Exit 0 read with every check ok/unsupported, 1
collector unavailable or a blocked/unavailable check, 2 usage.`;

export interface FleetEmailDiagnosisDeps extends CommsEmailDiagnosisDeps {
  /** The shared read; tests inject bound runsDir/diagnose seams or a spy. Production runs `readCommsEmailDiagnosis` over the same server-owned `~/.ashlr-runs` root `phm comms diagnose` and both email-diagnosis MCP tools use — built lazily so an injected seam never touches the real home. */
  read?: () => Promise<CommsEmailDiagnosisReport>;
  output?: (text: string) => void;
  error?: (text: string) => void;
}

/** The human lines — the same evidence shape `commsDiagnoseLines` prints for the email leg, scoped to it. */
function emailDiagnosisLines(report: CommsEmailDiagnosisReport): string[] {
  const diagnosis = report.diagnosis;
  if (report.sourceState !== 'ok' || diagnosis === null) {
    return ['unavailable: email-diagnosis-unreadable'];
  }
  const lines = [`Email-drop diagnosis (${COVERAGE_LINE})`];
  lines.push(`config=${diagnosis.config} polling=${diagnosis.polling} sendReplies=${diagnosis.sendReplies} outbox=${diagnosis.outbox} replies=${diagnosis.replies}`);
  if (diagnosis.counts !== null) {
    lines.push(`email-outbox-counts: queued=${diagnosis.counts.queued} drafted=${diagnosis.counts.drafted} sent=${diagnosis.counts.sent} stuck=${diagnosis.counts.stuck} (local evidence only)`);
  }
  for (const check of diagnosis.checks) lines.push(`${check.id}: ${check.state} (${check.reason}); next: ${check.nextStep}`);
  return lines;
}

export async function cmdFleetEmailDiagnosis(args: string[], deps: FleetEmailDiagnosisDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs, ahead of the argument check so a
  // help token can never be mistaken for a value.
  if (args.includes('--help') || args.includes('-h')) { output(usage); return 0; }
  // The diagnosis read takes no arguments but --json — the same surface
  // both email-diagnosis MCP tools offer (every key refused before any
  // filesystem read); every other token is a usage error, a
  // write-looking or path-looking one included, never a silently
  // dropped argument. A refused read answers --json with the standard
  // command envelope on stdout — {schemaVersion, command, readOnly,
  // error:{code,message,fix}} — the same shape the dispatcher-gated
  // fleet verbs print, so a --json consumer never parses prose on
  // stderr for the verdict. --json is read off raw argv because the
  // failing token can precede it.
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    if (args.includes('--json')) output(JSON.stringify({ schemaVersion: 1, command: 'email-diagnosis', readOnly: true,
      error: { code: 'usage', message: usage, fix: 'Run: phm fleet email-diagnosis --help' } }));
    error(usage);
    return 2;
  }
  let report: CommsEmailDiagnosisReport;
  try {
    report = await (deps.read ?? (() => readCommsEmailDiagnosis(deps)))();
  } catch {
    // The same honest verdict both MCP surfaces report when the read
    // itself cannot complete — a read that throws frames nothing and
    // never invents an all-clear.
    report = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: new Date().toISOString(),
      sourceState: 'unavailable',
      coverage: 'local-evidence-only-not-gmail-triage-or-proof-of-delivery',
      diagnosis: null,
    };
  }
  // --json prints the readCommsEmailDiagnosis document verbatim — the
  // same document fleet_email_diagnosis and ashlr_comms_email_diagnosis
  // return over MCP; the default prints the email-scoped lines. Exit 1
  // on an unavailable collector or any blocked/unavailable email check
  // — the same verdict rule `phm comms diagnose` applies, scoped to
  // this leg — while ok and unsupported (draft-only is deliberate)
  // checks exit 0.
  if (args[0] === '--json') output(JSON.stringify(report));
  else output(emailDiagnosisLines(report).join('\n'));
  if (report.sourceState !== 'ok' || report.diagnosis === null) return 1;
  return report.diagnosis.checks.some(check => check.state === 'blocked' || check.state === 'unavailable') ? 1 : 0;
}
