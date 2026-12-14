/**
 * `ashlr fleet bus-mailbox` is the fleet spelling of `phm bus` — the
 * legacy durable mailbox's send, inbox and ack on one shared runner.
 * Both spellings run the same `runBusMailboxCli` parse-and-dispatch
 * `src/cli/bus.ts` exports, so they can never disagree on the
 * send/inbox/ack grammar, the whole inbox filter set, the JSON
 * envelopes or the exit codes (0 success, 1 operational error, 2
 * usage).
 *
 * The gap this closes: the unified comms reads already report this
 * mailbox's pending mail to fleet-confined agents — `fleet work-mine`'s
 * `mailbox` section, `fleet comms-inbox`'s mailbox-mail items and
 * `fleet bus-status`'s mailbox leg list its pending rows and name
 * `phm bus ack` as the drain hint — but until now no `ashlr fleet` verb
 * could send, list or acknowledge it, so the hint was unexecutable
 * without shelling out to `phm`. `fleet bus` is already the BusBoard
 * thread/task store — a different store — so the mailbox keeps its own
 * `bus-mailbox` name. The store resolves under the process home exactly
 * as `phm bus` resolves it (`ashlrHome()`, default `~/.ashlr`): no
 * `--root`, path or cwd retarget is accepted. `send` posts one validated
 * envelope and `ack` records one idempotent acknowledgment — both write;
 * `inbox` only reads pending mail. Routing labels are never authenticated
 * identity and bodies are opaque untrusted JSON, never executed.
 */
import type { BusMailbox } from '../core/fleet/bus-mailbox.js';
import { BUS_MAILBOX_USAGE_BODY, runBusMailboxCli } from './bus.js';

const usage = `Usage: ashlr fleet bus-mailbox <send|inbox|ack> [--json]
${BUS_MAILBOX_USAGE_BODY}`;

export interface FleetBusMailboxDeps {
  /** Factory injection keeps parsing tests independent of persistence; production always uses the real core. */
  readonly load?: () => BusMailbox;
}

export async function cmdFleetBusMailbox(args: string[], deps: FleetBusMailboxDeps = {}): Promise<number> {
  return runBusMailboxCli(args, usage, { label: 'fleet bus-mailbox', load: deps.load });
}
