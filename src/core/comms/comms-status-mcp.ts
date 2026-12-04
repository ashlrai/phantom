/**
 * Comms status MCP adapter: the owner comms status —
 * `readOwnerCommsStatus`, the same `comms.owner-thread.status.v1`
 * projection `phm comms status --json`, the owner-thread API and the
 * isolated fleet server's `fleet_comms_status` serve. Served twice off
 * this one implementation: `fleet_comms_status` on the isolated
 * phantom-fleet server (through the `src/mcp/fleet-comms-status.ts`
 * shim) and `ashlr_comms_status` on the native `phm mcp` gateway
 * (`handleCommsStatusTool`), so the two surfaces can never disagree on
 * the argument rule, the projection or a count's honest verdict.
 *
 * `ashlr_comms` embeds the same projection as its `ownerThread` field
 * but is the request-queue read — pending/outstanding comms requests
 * beside a status snapshot — and `ashlr_comms_thread`,
 * `ashlr_comms_send_owner`, `ashlr_comms_owner_history`,
 * `ashlr_comms_channels`, `ashlr_comms_channel_health`,
 * `ashlr_comms_diagnose` and `ashlr_comms_inbox` each answer their own
 * slice of the owner thread; none is the dedicated operational rollup
 * behind them: the kill-switch and comms-pause verdicts the thread's
 * adapters answer to, the live plus archived message count, inbound
 * messages awaiting a recorded reply counted over the live window and
 * every readable archive (`archivesCoverage` reports how much of the
 * archive set that count could prove — `skipped > 0` or null makes it
 * a floor, never a fabricated total), recorded replies whose fanout
 * delivery evidence cannot confirm, live messages whose bus mirror
 * still owes a post, the per-channel owner adapter rollup
 * (configured/enabled/halted with the fixed reason and next step,
 * secret handle names at most — never values), the delivery-receipts
 * tail coverage behind the undelivered-replies count
 * (`receiptsCoverage`) and the teammate reply-gap read. An MCP-
 * connected agent on the native gateway that wanted exactly this
 * status — "is the owner thread healthy and what is it waiting on" —
 * had `ashlr_comms`'s wider queue answer or had to shell out to
 * `phm comms status` / reach for the isolated fleet server.
 *
 * No arguments: the owner config dir and runs dir stay server-owned —
 * `fixedOwnerConfigDir`/`fixedOwnerRunsDir` resolve the real account
 * home and cannot be retargeted by HOME or ASHLR_* variables, the same
 * roots the native gateway's owner-thread tools use — so every key,
 * caller root, path, cwd or environment override is refused before
 * the read runs. Read-only: the projection joins existing reads,
 * writes nothing and sends nothing; message text never enters it
 * (counts, channel names, adapter metadata and reply-gap labels only —
 * a `teammate` label is the fixed 'Teammate' or a caller-supplied
 * display name, never a handle), and a throwing read reports
 * `unavailable`, never an invented healthy status. An unreadable
 * thread keeps every count null — unknown stays unknown, never an
 * invented zero. Routing labels are untrusted data; the tool grants
 * no reply, send, pairing, dispatch or delivery authority.
 */
import { fixedOwnerConfigDir, fixedOwnerRunsDir, loadOwnerThreadSettings } from './owner-channel.js';
import { readOwnerCommsStatus, type OwnerCommsStatus } from './owner-thread.js';

/** The status takes no caller input — every store root stays server-owned. */
export function parseCommsStatusArgs(args: Record<string, unknown>): Record<string, never> | null {
  return Object.keys(args).length === 0 ? {} : null;
}

export interface CommsStatusDeps {
  status?: () => OwnerCommsStatus | Promise<OwnerCommsStatus>;
}

interface CommsStatusMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared status union with the MCP envelope metadata on every member. */
export type CommsStatusResult = CommsStatusMeta & (
  | OwnerCommsStatus
  | { status: 'unavailable'; reason: 'owner-comms-status-unreadable' }
);

/** The server-owned owner-thread options: real-home config and runs dirs, live halt/pause checks. */
function defaultCommsStatus(): OwnerCommsStatus {
  return readOwnerCommsStatus({
    runsDir: fixedOwnerRunsDir(),
    settings: loadOwnerThreadSettings(fixedOwnerConfigDir()),
  });
}

/**
 * One owner comms status through the shared `readOwnerCommsStatus`
 * read — the identical projection `phm comms status --json` and
 * `fleet_comms_status` run, so kill/pause verdicts, per-adapter
 * states, awaiting/undelivered counts and the teammate reply gap can
 * never diverge between the CLI, the owner-thread API and either MCP
 * surface. The projection's own fields stay beside the envelope's
 * `generatedAt`. A throwing read reports `unavailable` — never an
 * all-clear status passed off as fact.
 */
export async function readCommsStatus(
  deps: CommsStatusDeps = {},
): Promise<CommsStatusResult> {
  const status = deps.status ?? defaultCommsStatus;
  const meta: CommsStatusMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    return { ...meta, ...(await status()) };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'owner-comms-status-unreadable' as const };
  }
}

/**
 * Execute one `ashlr_comms_status` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * owner comms status — a throwing read keeps its own `unavailable`
 * status and reason rather than an invented healthy status.
 */
export async function handleCommsStatusTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsStatusArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsStatus();
}
