/**
 * `ashlr fleet comms-status` — the owner comms status rollup on the fleet
 * surface: the same `readOwnerCommsStatus` projection `phm comms status
 * --json`, the isolated fleet server's `fleet_comms_status` and the native
 * `ashlr_comms_status` tool serve through the one shared adapter, so the
 * surfaces can never disagree. One read-only `comms.owner-thread.status.v1`
 * answers "is the owner reply path healthy and what is it waiting on" —
 * the kill-switch and comms-pause verdicts every owner adapter answers
 * to, the live plus archived message count, inbound messages awaiting a
 * recorded reply counted over the live window and every readable archive
 * (`archivesCoverage` says how much of the archive set that count could
 * prove — `skipped > 0` or null makes it a floor, never a fabricated
 * total), recorded replies whose fanout delivery evidence cannot confirm,
 * live messages whose bus mirror still owes a post, PLAN-LOG reply sends
 * the owner-reply ledger still records 'pending', the bounded
 * delivery-receipts tail coverage behind the undelivered count
 * (`receiptsCoverage`), the per-channel owner adapter rollup
 * (configured/enabled/halted with the fixed reason and next step, secret
 * handle names at most — never values) and the teammate reply-gap read.
 * The gap this closes: the unified comms inbox's `owner-mirror-pending`
 * and `comms-request-undelivered` items deep-link `phm comms status
 * --json`, a spelling an agent confined to `ashlr fleet` could not run —
 * `fleet comms-inbox` lists the pending items but not this operational
 * rollup behind them, `fleet channel-health` folds the channels into
 * bridge verdicts and `fleet comms-diagnose` spreads the same evidence
 * across per-leg checks, so none answered the status question in one
 * call. The owner config and runs dirs stay server-owned —
 * `ownerThreadOptions` resolves `fixedOwnerConfigDir`/
 * `fixedOwnerRunsDir` on the real account home and cannot be retargeted
 * by HOME, ASHLR_* or a caller root, the same roots the comms spelling
 * and both comms-status MCP tools use — so no caller root, path or clock
 * is accepted. `--json` prints the `comms.owner-thread.status.v1` object
 * verbatim, byte-identical to `phm comms status --json`; the default
 * prints the same `ownerCommsStatusLines` rendering the comms spelling's
 * owner-status view shares — every unproven count `unknown`, never an
 * invented 0. Read-only: the projection joins existing reads, writes
 * nothing, sends nothing, pulls no channel and grants no reply, send,
 * pairing, dispatch or delivery authority; a throwing read propagates
 * the same way `phm comms status` does — never an invented healthy or
 * unavailable rollup. Exit 0 read, 2 usage.
 */
import {
  ownerCommsStatusLines,
  readOwnerCommsStatus,
  type OwnerCommsStatus,
} from '../core/comms/owner-thread.js';
import { ownerThreadOptions } from './comms-owner-thread.js';

const usage = `Usage: ashlr fleet comms-status [--json]

The fleet spelling of \`phm comms status --json\` — the same
readOwnerCommsStatus projection, adapter rollup and honest-count rules,
so the surfaces can never disagree: one comms.owner-thread.status.v1 read
answering whether the owner reply path is healthy — kill/pause verdicts,
the message count, awaiting-reply/undelivered-reply/pending-mirror/
pending-plan-reply counts (null stays unknown, never a fabricated 0),
receipt and archive coverage notes, the per-channel adapter states with
their fixed reasons and next steps (secret handle names, never values)
and the teammate reply gap. The owner config and runs dirs stay
server-owned — fixedOwnerConfigDir/fixedOwnerRunsDir resolve the real
account home and cannot be retargeted by HOME, ASHLR_* or a caller root,
the same roots the comms spelling and both comms-status MCP tools use.
--json prints the comms.owner-thread.status.v1 object verbatim;
otherwise the same ownerCommsStatusLines the comms spelling's
owner-status view prints. Read-only — it writes nothing, sends nothing,
pulls no channel and grants no reply, send, pairing, dispatch or
delivery authority; a throwing read propagates the same way \`phm comms
status\` does. Exit 0 read, 2 usage.`;

export interface FleetCommsStatusDeps {
  /** The status read; tests inject a bound read or a spy. Production runs `readOwnerCommsStatus` over the same server-owned owner dirs `phm comms status` resolves — built lazily so an injected read never touches the real home. */
  status?: () => OwnerCommsStatus;
  output?: (text: string) => void;
  error?: (text: string) => void;
}

export async function cmdFleetCommsStatus(args: string[], deps: FleetCommsStatusDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs, ahead of the argument check so a
  // help token can never be mistaken for a value.
  if (args.includes('--help') || args.includes('-h')) { output(usage); return 0; }
  // The status read takes no arguments but --json — the same surface
  // `phm comms status [--json]` offers; every other token is a usage
  // error, a write-looking one included, never a silently dropped
  // argument. A refused read answers --json with the standard command
  // envelope on stdout — {schemaVersion, command, readOnly,
  // error:{code,message,fix}} — the same shape the dispatcher-gated fleet
  // verbs print, so a --json consumer never parses prose on stderr for
  // the verdict. --json is read off raw argv because the failing token
  // can precede it.
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    if (args.includes('--json')) output(JSON.stringify({ schemaVersion: 1, command: 'comms-status', readOnly: true,
      error: { code: 'usage', message: usage, fix: 'Run: phm fleet comms-status --help' } }));
    error(usage);
    return 2;
  }
  const status = (deps.status ?? (() => readOwnerCommsStatus(ownerThreadOptions({}))))();
  // --json prints the comms.owner-thread.status.v1 object verbatim —
  // byte-identical to `phm comms status --json`; the default prints the
  // same ownerCommsStatusLines the comms spelling's owner-status view
  // renders, so the surfaces can never disagree.
  if (args[0] === '--json') output(JSON.stringify(status));
  else output(ownerCommsStatusLines(status).join('\n'));
  return 0;
}
