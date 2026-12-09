/**
 * Comms mason-thread MCP adapter: the merged cross-channel owner thread —
 * `readMasonThread`, the same `phantom.mason.thread.v1` projection
 * `phm mason thread`, the Verse mason-thread API and the web pane serve.
 * `ashlr_comms_thread` reads only the single owner thread's live window
 * with per-channel delivery receipts; `ashlr_comms_owner_history` the
 * archived owner pages; `ashlr_comms_inbox` the ranked pending items
 * across every source — none answers "what did Mason send across every
 * channel, deduplicated into one item per request, and where does each
 * stand" in one call, so an MCP-connected agent on the native gateway
 * had to shell out to `phm mason thread` or reach for the isolated
 * fleet server.
 *
 * Served twice off this one implementation: `fleet_mason_thread` on the
 * isolated phantom-fleet server (through the
 * `src/mcp/fleet-mason-thread.ts` shim) and
 * `ashlr_comms_mason_thread` on the native `phm mcp` gateway
 * (`handleCommsMasonThreadTool`), so the two surfaces can never
 * disagree on the argument rule, the window bounds, the merged item's
 * fields or the honest verdicts.
 *
 * `since` keeps items at or after the cutoff (15m, 2h, 1d, epoch ms or
 * an ISO time — default 1d, the same grammar and default
 * `phm mason thread --since` applies); `before` keeps items strictly
 * before its own cutoff — the exclusive ceiling pairing with `since`
 * into the same `[since, before)` window every other comms read
 * applies. `channel` keeps only items with a sighting on that channel —
 * the item's own channel or any `also_on` entry, so a request seen on
 * two channels stays whole under either name — under the same lowercase
 * channel-name grammar the CLI flag enforces. `direction` keeps inbound
 * (what Mason sent) or outbound (the leader's replies). `contains`
 * keeps only items whose clipped display text carries the needle as a
 * case-insensitive substring — the same `--contains` rule the thread
 * CLI and every comms read apply. `job` keeps only items whose
 * `job_ids` citation set names that job — the order-trace links the
 * merged item already reports — under the same printable-label rule
 * every bus read's `job` argument shares, so "everything Mason asked
 * that routed to job X" is one filtered read.
 *
 * The result is the `phantom.mason.thread.v1` view plus MCP metadata:
 * `as_of` the read clock, `since`/`before` echoing the resolved window,
 * `items` each carrying `at`, `dir`, `channel`, the scrubbed clipped
 * `text`, the reply `state` (RECEIVED/ASSIGNED/RUNNING/BLOCKED/VERIFIED
 * for inbound items — UNKNOWN when no source proves one, null for the
 * leader's own replies), `job_ids` and `also_on`, and `gaps` naming
 * every source that could not be read — an unreadable owner thread,
 * shared inbox, order trace or bus inbox is a named gap, never an
 * invented empty or complete thread.
 *
 * The runs dir, fleet bus root and owner config dir stay server-owned —
 * `fixedOwnerRunsDir`/`fixedOwnerConfigDir` resolve the real account
 * home and cannot be retargeted by HOME or ASHLR_* variables, the same
 * roots the native gateway's owner-thread tools and the CLI read — so
 * every key outside `since`/`before`/`channel`/`direction`/`contains`/`job`,
 * caller root, path, cwd or environment override is refused before the
 * read runs. Read-only: the projection merges existing reads, writes
 * nothing and sends nothing; message text is the stored scrubbed intake
 * content — never a secret value — and routing labels are untrusted
 * data. The tool grants no reply, send, pairing, dispatch or delivery
 * authority; a throwing read reports `status: "unavailable"`, never an
 * invented thread.
 */
import { join } from 'node:path';
import { ashlrHome } from '../cloud/store.js';
import { parseSince } from '../fleet/agent-messages.js';
import {
  fixedOwnerConfigDir, fixedOwnerRunsDir, loadOwnerThreadSettings,
} from './owner-channel.js';
import { OWNER_THREAD_CONTAINS_MAX, type OwnerThreadOptions } from './owner-thread.js';
import { MASON_THREAD_CHANNEL, MASON_THREAD_JOB, readMasonThread } from './mason-thread.js';
import type { MasonThread } from './mason-thread-model.js';

const MASON_THREAD_KEYS = new Set(['since', 'before', 'channel', 'direction', 'contains', 'job']);

/** The same default window `phm mason thread` and the Verse API apply. */
export const COMMS_MASON_THREAD_DEFAULT_SINCE = '1d';

export interface CommsMasonThreadArgs {
  /** Resolved epoch-ms floor of the `[since, before)` window the read applies. */
  sinceMs: number;
  /** Resolved epoch-ms exclusive ceiling; absent reads up to now. */
  beforeMs?: number;
  /** Keep only items with a sighting on this channel — own channel or `also_on`. */
  channel?: string;
  /** Keep only what Mason sent (inbound) or only the leader's replies (outbound). */
  direction?: 'inbound' | 'outbound';
  /** Case-insensitive substring over the item's clipped display text. */
  contains?: string;
  /** Keep only items whose `job_ids` citation set names this job id. */
  job?: string;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. Only the
 * six view dimensions are accepted; any other key — including caller
 * dir, root, cwd, path, config, send, post or frame options — is an
 * argument error rejected before any store read. `since` takes the same
 * 15m/2h/1d/epoch-ms/ISO grammar `phm mason thread --since` parses and
 * defaults to `1d`; `before` the same grammar as the exclusive ceiling.
 * `now` anchors relative durations so the parsed window and the read's
 * own clock describe one instant.
 */
export function parseCommsMasonThreadArgs(
  args: Record<string, unknown>,
  now: number = Date.now(),
): CommsMasonThreadArgs | null {
  if (Object.keys(args).some(key => !MASON_THREAD_KEYS.has(key))) return null;
  const sinceRaw = args.since === undefined ? COMMS_MASON_THREAD_DEFAULT_SINCE : args.since;
  if (typeof sinceRaw !== 'string') return null;
  const sinceMs = parseSince(sinceRaw, now);
  if (sinceMs === null || !Number.isSafeInteger(sinceMs) || sinceMs < 0) return null;
  let beforeMs: number | undefined;
  if (args.before !== undefined) {
    if (typeof args.before !== 'string') return null;
    const parsed = parseSince(args.before, now);
    if (parsed === null || !Number.isSafeInteger(parsed) || parsed < 0) return null;
    beforeMs = parsed;
  }
  if (args.channel !== undefined &&
      (typeof args.channel !== 'string' || !MASON_THREAD_CHANNEL.test(args.channel))) return null;
  if (args.direction !== undefined && args.direction !== 'inbound' && args.direction !== 'outbound') return null;
  if (args.contains !== undefined &&
      (typeof args.contains !== 'string' || args.contains.trim() === '' ||
        args.contains.length > OWNER_THREAD_CONTAINS_MAX)) return null;
  if (args.job !== undefined &&
      (typeof args.job !== 'string' || !MASON_THREAD_JOB.test(args.job))) return null;
  return {
    sinceMs,
    ...(beforeMs === undefined ? {} : { beforeMs }),
    ...(args.channel === undefined ? {} : { channel: args.channel as string }),
    ...(args.direction === undefined ? {} : { direction: args.direction as 'inbound' | 'outbound' }),
    ...(args.contains === undefined ? {} : { contains: args.contains as string }),
    ...(args.job === undefined ? {} : { job: args.job as string }),
  };
}

export interface CommsMasonThreadDeps {
  /** Owner runs dir (MASON-INBOX.md, order trace, owner thread); default the fixed real-home runs dir. */
  runsDir?: string;
  /** Bus root the reply-state join reads; default `join(ashlrHome(), 'fleet')`, the same root the CLI reads. */
  busRoot?: string;
  /** Full owner-thread options; tests inject crafted runs dirs, transports and clocks. */
  owner?: OwnerThreadOptions;
  /** Read clock (epoch ms); default Date.now() — the same `now` the window parse anchored to. */
  now?: number;
  /** The shared read; tests inject a spy or a bound real read. */
  read?: typeof readMasonThread;
}

interface CommsMasonThreadMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared thread union with the MCP envelope metadata on every member. */
export type CommsMasonThreadResult = CommsMasonThreadMeta & (
  | MasonThread
  | { status: 'unavailable'; reason: 'mason-thread-unreadable' }
);

/**
 * One merged mason-thread slice through the shared `readMasonThread`
 * read — the identical projection `phm mason thread` and the Verse API
 * run, so the cross-channel dedupe, the reply-state join, the job links
 * and the named `gaps` can never diverge between surfaces. The
 * projection's own fields stay beside the envelope's `generatedAt`; a
 * throwing read or options build reports `unavailable` — never an
 * invented empty or complete thread.
 */
export async function readCommsMasonThread(
  args: CommsMasonThreadArgs,
  deps: CommsMasonThreadDeps = {},
): Promise<CommsMasonThreadResult> {
  const meta: CommsMasonThreadMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    const runsDir = deps.runsDir ?? fixedOwnerRunsDir();
    const view = await (deps.read ?? readMasonThread)({
      runsDir,
      busRoot: deps.busRoot ?? join(ashlrHome(), 'fleet'),
      owner: deps.owner ?? {
        runsDir,
        settings: loadOwnerThreadSettings(fixedOwnerConfigDir()),
      },
      sinceMs: args.sinceMs,
      now: deps.now ?? Date.now(),
      ...(args.beforeMs === undefined ? {} : { beforeMs: args.beforeMs }),
      ...(args.channel === undefined ? {} : { channel: args.channel }),
      ...(args.direction === undefined ? {} : { direction: args.direction }),
      ...(args.contains === undefined ? {} : { contains: args.contains }),
      ...(args.job === undefined ? {} : { job: args.job }),
    });
    return { ...meta, ...view };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'mason-thread-unreadable' as const };
  }
}

/**
 * Execute one `ashlr_comms_mason_thread` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * merged thread read verbatim — its own `items`, `gaps` and window echo,
 * or the fixed `unavailable` verdict a throwing read degrades to, never
 * an invented empty thread.
 */
export async function handleCommsMasonThreadTool(args: Record<string, unknown>): Promise<unknown> {
  const now = Date.now();
  const parsed = parseCommsMasonThreadArgs(args, now);
  if (parsed === null) return { error: 'invalid' };
  return readCommsMasonThread(parsed, { now });
}
