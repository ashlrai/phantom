/**
 * `ashlr fleet comms-health` — the comms transport health read on the
 * fleet surface: the same `readCommsHealth` projection the isolated
 * fleet server's `fleet_comms_health` and the native gateway's
 * `ashlr_comms_health` serve through the one shared adapter in
 * `src/core/comms/health-mcp.ts`, so the surfaces can never disagree.
 * One read-only document answers "is the Telegram poller actually
 * polling, when did it last poll and succeed, which update id is it on,
 * is a bot token configured and what state is the Leader tick in" —
 * the standalone read `fleet comms-diagnose` deliberately leaves to
 * this spelling (its rollup folds the poller into one leg verdict),
 * `fleet channel-health` never covers (it proves the Slack/iMessage
 * bridge receipts, not the Telegram poll heartbeat) and `fleet
 * comms-status` only summarizes inside its adapter rollup. The gap
 * this closes: the unified comms inbox's `channel-health:telegram`
 * item names this comms-health read as its diagnostic — until now the
 * only CLI spelling was `phm comms health`, which an agent confined
 * to `ashlr fleet` could not run, so `fleet comms-inbox` listed the
 * degraded item but not the poller document behind it.
 *
 * `--json` prints the `readCommsHealth` result verbatim — the same
 * document `fleet_comms_health` returns over MCP: the shared envelope
 * (`schemaVersion`, `snapshotKind` `local-persisted`, `authority`
 * `none`, `generatedAt`) plus the `readTelegramHealth` projection
 * fields flat (`lastPoll`/`lastSuccess` ISO timestamps or null, the
 * fixed value-free poll `error` string or null — poll-state data,
 * never a tool failure — `pollerAlive` inside the seven-minute
 * liveness window, a recent heartbeat and never delivery proof,
 * `lastUpdateId` or null, `tokenPresent` as a boolean — the value
 * never leaves the process — and `leaderTick`), or the honest
 * `{status:'unavailable', reason:'comms-health-unreadable'}` member
 * when the read itself throws, never an invented healthy status or
 * raw exception text. `phm comms health --json` prints the bare
 * projection without the envelope — every field this document
 * carries is the identical `readTelegramHealth` read, the envelope
 * only adds metadata and the degraded verdict the bare shape cannot
 * express. The default prints the same five lines `phm comms health`
 * prints through the shared `commsHealthLines` renderer —
 * byte-identical for the same stores — and an `unavailable` read
 * prints the honest `unavailable: comms-health-unreadable` line.
 *
 * The config and comms state stay server-owned: `readCommsHealth`
 * resolves `loadConfigReadOnly` and the health file under the process
 * home — the same roots `phm comms health` reads — so no caller root,
 * path, cwd, clock or environment override is accepted; every token
 * but `--json` is a usage error, a write-looking one included, never
 * a silently dropped argument. Read-only: the projection joins
 * existing reads, writes nothing, sends nothing, polls nothing and
 * alters no comms configuration; a missing health file reports null
 * timestamps and `pollerAlive` false — never-polled is a fact, not an
 * error — and the read grants no send, pair, setup, cycle, dispatch
 * or delivery authority. Exit 0 on a successful read, 1 on the
 * `unavailable` verdict, 2 on usage.
 */
import {
  commsHealthLines, readCommsHealth,
  type CommsHealthDeps, type CommsHealthResult,
} from '../core/comms/health-mcp.js';

const usage = `Usage: ashlr fleet comms-health [--json]

The fleet spelling of the comms transport health read — the same
readCommsHealth projection fleet_comms_health and ashlr_comms_health
serve, so the surfaces can never disagree: one read answering whether
the Telegram poller is alive (a poll inside the seven-minute liveness
window — a recent heartbeat, never delivery proof), when it last
polled and last succeeded, which update id it is on, whether a bot
token is configured (presence as a boolean — the value never leaves
the process) and the Leader tick state. --json prints the
readCommsHealth document verbatim — the shared envelope plus the
readTelegramHealth projection fields flat, or the honest
{status:'unavailable', reason:'comms-health-unreadable'} member when
the read throws; the default prints the same lines \`phm comms
health\` prints through the shared commsHealthLines renderer. Unknown
stays unknown: a missing health file reports null timestamps and
pollerAlive false — never-polled is a fact, not an error. The config
and comms state stay server-owned under the process home — no caller
root, path or clock is accepted. Read-only — it writes nothing,
sends nothing, polls nothing and grants no send, pair, setup, cycle,
dispatch or delivery authority. Exit 0 read, 1 unavailable, 2 usage.`;

export interface FleetCommsHealthDeps extends CommsHealthDeps {
  /** The shared read; tests inject bound cfg/health seams or a spy. Production runs `readCommsHealth` over the same server-owned roots `phm comms health` and both comms-health MCP tools use — built lazily so an injected seam never touches the real home. */
  read?: () => Promise<CommsHealthResult>;
  output?: (text: string) => void;
  error?: (text: string) => void;
}

export async function cmdFleetCommsHealth(args: string[], deps: FleetCommsHealthDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs, ahead of the argument check so a
  // help token can never be mistaken for a value.
  if (args.includes('--help') || args.includes('-h')) { output(usage); return 0; }
  // The health read takes no arguments but --json — the same surface
  // `phm comms health [--json]` offers; every other token is a usage
  // error, a write-looking one included, never a silently dropped
  // argument. A refused read answers --json with the standard command
  // envelope on stdout — {schemaVersion, command, readOnly,
  // error:{code,message,fix}} — the same shape the dispatcher-gated fleet
  // verbs print, so a --json consumer never parses prose on stderr for
  // the verdict. --json is read off raw argv because the failing token
  // can precede it.
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    if (args.includes('--json')) output(JSON.stringify({ schemaVersion: 1, command: 'comms-health', readOnly: true,
      error: { code: 'usage', message: usage, fix: 'Run: phm fleet comms-health --help' } }));
    error(usage);
    return 2;
  }
  let result: CommsHealthResult;
  try {
    result = await (deps.read ?? (() => readCommsHealth(deps)))();
  } catch {
    // The same honest verdict the inbox and both MCP surfaces report when
    // the projection itself cannot complete — a read that throws frames
    // nothing and never invents an all-clear.
    result = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: new Date().toISOString(),
      status: 'unavailable', reason: 'comms-health-unreadable',
    };
  }
  // --json prints the readCommsHealth document verbatim — the same
  // document fleet_comms_health returns over MCP; the default prints
  // the same commsHealthLines `phm comms health` renders, so the
  // surfaces can never disagree. An unavailable verdict exits 1 —
  // the read could not produce its document — while every ok member
  // exits 0, never-polled included.
  if (args[0] === '--json') output(JSON.stringify(result));
  else output(commsHealthLines(result).join('\n'));
  return 'status' in result ? 1 : 0;
}
