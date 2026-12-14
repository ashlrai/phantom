/**
 * `ashlr fleet send-owner` — the owner-reply write on the fleet surface:
 * the same `sendOwnerReply` core `phm comms send-owner --text <message>
 * [--reply-to <key>] [--idempotency-key <key>]` and the native
 * `ashlr_comms_send_owner` tool dispatch to, so the surfaces can never
 * disagree. The reply fans out to the channel the owner used plus the
 * desktop thread and nowhere else; the confirmed-owner allowlist, the
 * send policy, KILL and the comms pause all stay enforced inside the core,
 * and the owner config and runs dirs stay server-owned fixed-home roots —
 * no caller root, path or clock is accepted. An agent confined to
 * `ashlr fleet` answers an awaiting owner message in the same surface it
 * read it on (`fleet owner-thread --awaiting`, `fleet comms-inbox`) instead
 * of shelling out to `phm comms`; `fleet owner-live` stays the once-per-
 * channel live notice and `owner-pull` the channel pull — this verb is the
 * single owner reply only. The receipt is the OwnerThreadResult
 * `sendOwnerReply` returns — {status, reason?, idempotencyKey?,
 * deliveries?} — printed as one JSON line under --json and as
 * `<status>[: <reason>]` otherwise: sent/duplicate/partial exit 0,
 * refused/halted/unavailable exit 1, invalid input or usage exit 2.
 */
import { rejectUnknownOptions } from './args.js';
import { sendOwnerReply, type OwnerThreadOptions, type OwnerThreadResult } from '../core/comms/owner-thread.js';
import { ownerThreadOptions } from './comms-owner-thread.js';

const usage = `Usage: ashlr fleet send-owner --text <message> [--reply-to <key>] [--idempotency-key <key>] [--json] [--help]
The fleet spelling of \`phm comms send-owner\` and the \`ashlr_comms_send_owner\`
MCP tool — the same sendOwnerReply core, flag grammar and OwnerThreadResult
receipt, so the surfaces can never disagree: --text is the reply body
(required, non-empty), --reply-to cites the inbound owner-thread
idempotency key being answered (omitted, the newest inbound is the target —
live window first, then the archives), and --idempotency-key names the
outbound reply's own dedupe key (omitted, a deterministic reply-<digest> of
the target and text is derived). A reply only ever goes to the configured
owner on the channel they used plus the desktop thread; KILL, the comms
pause, the owner allowlist and confirmedByMason are enforced inside the
core, never here. The owner config and runs dirs stay server-owned —
fixedOwnerConfigDir/fixedOwnerRunsDir resolve the real account home and
cannot be retargeted by HOME, ASHLR_* or a caller root, the same roots the
comms spelling and the MCP tool use. Exit 0 on sent, duplicate or partial,
1 on refused, halted or unavailable, 2 on invalid input or usage.`;

export interface FleetSendOwnerDeps {
  /** Server-owned thread options for tests; production resolves the real owner dirs and live transports. */
  options?: OwnerThreadOptions;
  /** The shared reply send; tests inject a spy or a bound real send. */
  send?: typeof sendOwnerReply;
  output?: (text: string) => void;
  error?: (text: string) => void;
}

export async function cmdFleetSendOwner(args: string[], deps: FleetSendOwnerDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet verb runs, ahead of any option parse or send.
  if (args.includes('--help') || args.includes('-h')) { output(usage); return 0; }
  const invalid = (): number => { error(usage); return 2; };
  // The identical flag grammar `phm comms send-owner` enforces: --json a
  // bare flag, --text/--reply-to/--idempotency-key the only value flags,
  // anything else — including a flag an op does not take — a usage error
  // before dispatch.
  const bad = rejectUnknownOptions(args, { flags: ['--json'], values: ['--text', '--reply-to', '--idempotency-key'] });
  if (bad) { error(bad.message); error(usage); return 2; }
  const text = args[args.indexOf('--text') + 1];
  if (!args.includes('--text') || !text || text.startsWith('--')) return invalid();
  const replyTo = args.includes('--reply-to') ? args[args.indexOf('--reply-to') + 1] : undefined;
  const idempotencyKey = args.includes('--idempotency-key') ? args[args.indexOf('--idempotency-key') + 1] : undefined;
  const result: OwnerThreadResult = await (deps.send ?? sendOwnerReply)(
    { text, ...(replyTo ? { replyTo } : {}), ...(idempotencyKey ? { idempotencyKey } : {}) },
    deps.options ?? ownerThreadOptions(),
  );
  if (args.includes('--json')) output(JSON.stringify(result));
  else output(`${result.status}${result.reason ? `: ${result.reason}` : ''}`);
  return result.status === 'sent' || result.status === 'duplicate' || result.status === 'partial' ? 0 : 1;
}
