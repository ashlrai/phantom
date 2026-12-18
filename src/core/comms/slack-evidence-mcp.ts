/**
 * Comms Slack-evidence MCP adapter: the durable per-thread Slack
 * evidence bundle — `readSlackEvidenceBundle`, the same collector
 * `phm fleet slack-evidence` and the isolated fleet server's
 * `fleet_slack_evidence` run. Served twice off this one implementation:
 * `fleet_slack_evidence` on the isolated phantom-fleet server (through
 * the `src/mcp/fleet-slack-evidence.ts` shim) and
 * `ashlr_comms_slack_evidence` on the native `phm mcp` gateway
 * (`handleCommsSlackEvidenceTool`), so the two surfaces can never
 * disagree on the argument rule, the row projection or the honest
 * coverage.
 *
 * `ashlr_comms_channel_health` reports the Slack bridge's one
 * LIVE/DEGRADED/BLOCKED/UNKNOWN verdict with its request-coverage
 * proof, `ashlr_comms_slack_status` the whole offline bridge report
 * (journal buckets, reply-binding counters, work items, readiness)
 * and `ashlr_comms_channels` the owner-channel matrix row — none
 * answers the per-thread question in one call: "for this Slack thread,
 * which ingested requests have a same-thread `sent` receipt and which
 * do not — answered, uncertain, bus-failed or unanswered — with the
 * journal/send-store source states and the matched/omitted coverage of
 * the bounded reads" — so an MCP-connected agent on the native gateway
 * had to shell out to `phm fleet slack-evidence` or reach for the
 * isolated fleet server.
 *
 * `thread` is required — the Slack thread root ts the bundle is
 * restricted to — `channelId` an optional Slack channel id narrowing
 * the rows (counts and freshness recomputed over the filtered rows,
 * the CLI `--channel` rule), `messageTs` an optional Slack message ts
 * that requires `channelId` and selects exactly one request — rows,
 * counts and freshness recomputed for the selected message only with a
 * `selection` echo, the CLI `--message` rule — and `maxAgeSeconds` an
 * optional positive safe-integer freshness bound reported as
 * fresh/stale/unknown over persisted ingress observation times. The
 * bundle keeps its `phantom.fleet.slack-evidence.v1` schema, scope,
 * thread, collectionScope, asOf, rows, counts, sources
 * (journal/sends state) and optional freshness verbatim — persisted
 * local journal and send-store evidence only, never proof of current
 * runtime reachability, durable task ownership, execution or a live
 * claim. A throwing collector degrades to fixed unavailable evidence —
 * empty rows, degraded sources, `sourceState: 'unavailable'` and the
 * requested selection echo — never raw exception text, private paths
 * or an invented answered result.
 *
 * No caller root, path, cwd, directory, send, enqueue or claim option
 * is accepted: every runs/state root stays server-owned — the Slack
 * journal under the runs root and the send store under the fleet state
 * root, the same roots the CLI reads — and unknown keys are refused
 * before any store read. Read-only: the collector only joins the
 * bounded journal tail and the send-store receipts, writes nothing,
 * sends nothing, enqueues nothing, claims nothing, probes nothing and
 * alters no comms configuration; a `sent` receipt is recorded send
 * evidence, never delivery proof, and the tool grants no send,
 * dispatch, claim or merge authority. Message text, author ids,
 * request ids and paths never leave through the read — rows carry ids
 * and timestamps only.
 */
import { isSlackChannelId, isSlackTs } from '../agents/slack-network.js';
import { readSlackEvidenceBundle } from '../agents/slack-evidence-bundle.js';
import type { SlackRequestTraceOptions } from '../agents/slack-request-trace.js';

const SCOPE = 'Local journal and send evidence only; does not prove current runtime reachability, durable task ownership, or execution.';
export const SLACK_EVIDENCE_DEADLINE_MS = 5_000;

export interface CommsSlackEvidenceArgs {
  /** Validated Slack thread root ts the bundle is restricted to. */
  thread: string;
  /** Optional Slack channel id; the collector filters rows and recomputes counts/freshness. */
  channelId?: string;
  /** Optional Slack message ts selecting one request; requires channelId (CLI `--message`). */
  messageTs?: string;
  /** Optional freshness bound; the collector reports fresh/stale/unknown. */
  maxAgeSeconds?: number;
}

export type CommsSlackEvidenceBundle = ReturnType<typeof readSlackEvidenceBundle> & {
  failureReason?: 'slack-evidence-timeout' | 'slack-evidence-unavailable';
};
type CommsSlackEvidenceOptions = SlackRequestTraceOptions & { maxAgeSeconds?: number; channelId?: string };

export interface CommsSlackEvidenceDeps {
  /** Slack runs root; default server-owned root (test seam). */
  runsDir?: string;
  /** Send-store state root; default server-owned root (test seam). */
  stateRoot?: string;
  /** Clock override forwarded to the collector (test seam). */
  now?: () => Date;
  /** Bundle collector; default readSlackEvidenceBundle (test seam). */
  readBundle?: (thread: string, options: CommsSlackEvidenceOptions) => CommsSlackEvidenceBundle | Promise<CommsSlackEvidenceBundle>;
  /** Asynchronous collector deadline in milliseconds (test seam). */
  deadlineMs?: number;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `thread`
 * is a required Slack ts, `channelId` an optional Slack channel id,
 * `messageTs` an optional Slack message ts that requires `channelId`
 * (matching the CLI `--message` rule) and `maxAgeSeconds` an optional
 * positive safe integer; every other key — including any caller root,
 * path, cwd, directory, send, enqueue or claim option — is an argument
 * error, rejected before any read.
 */
export function parseCommsSlackEvidenceArgs(args: Record<string, unknown>): CommsSlackEvidenceArgs | null {
  const thread = args['thread'];
  const channelId = args['channelId'];
  const messageTs = args['messageTs'];
  const maxAgeSeconds = args['maxAgeSeconds'];
  if (Object.keys(args).some(key => key !== 'thread' && key !== 'channelId' && key !== 'messageTs' && key !== 'maxAgeSeconds') ||
    args['thread'] === null || args['channelId'] === null || args['messageTs'] === null || args['maxAgeSeconds'] === null ||
    typeof thread !== 'string' || !isSlackTs(thread) ||
    (channelId !== undefined && (typeof channelId !== 'string' || !isSlackChannelId(channelId))) ||
    (messageTs !== undefined &&
      (typeof messageTs !== 'string' || !isSlackTs(messageTs) || channelId === undefined)) ||
    (maxAgeSeconds !== undefined &&
      (typeof maxAgeSeconds !== 'number' || !Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds <= 0))) return null;
  return { thread,
    ...(channelId !== undefined ? { channelId: channelId as string } : {}),
    ...(messageTs !== undefined ? { messageTs: messageTs as string } : {}),
    ...(maxAgeSeconds !== undefined ? { maxAgeSeconds: maxAgeSeconds as number } : {}) };
}

type CommsSlackEvidenceRow = CommsSlackEvidenceBundle['rows'][number];

function countSelectedRows(rows: readonly CommsSlackEvidenceRow[]) {
  const counts = { total: rows.length, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 };
  for (const row of rows) {
    if (row.outcome === 'answered') counts.answered++;
    else if (row.outcome === 'uncertain') counts.uncertain++;
    else if (row.outcome === 'bus-failed') counts.busFailed++;
    else counts.unanswered++;
  }
  return counts;
}

/**
 * The CLI `--message` post-filter: keep only the rows for the selected
 * channel+message, recompute counts, echo the selection and — when a
 * freshness bound was requested — recompute the verdict over the
 * selected rows only (empty selection is 'unknown', never inherited
 * from siblings).
 */
function selectCommsSlackEvidenceMessage(
  bundle: CommsSlackEvidenceBundle,
  input: CommsSlackEvidenceArgs & { messageTs: string; channelId: string },
): CommsSlackEvidenceBundle {
  const rows = bundle.rows.filter(row => row.channelId === input.channelId && row.messageTs === input.messageTs);
  const maxAgeSeconds = input.maxAgeSeconds;
  const asOfMs = Date.parse(bundle.asOf);
  return {
    ...bundle,
    rows,
    counts: countSelectedRows(rows),
    selection: { channelId: input.channelId, messageTs: input.messageTs },
    ...(maxAgeSeconds !== undefined ? { freshness: {
      maxAgeSeconds,
      verdict: rows.length === 0 ? 'unknown' : rows.every(row => {
        const observed = Date.parse(row.at);
        const age = asOfMs - observed;
        return Number.isFinite(observed) && age >= 0 && age / 1000 <= maxAgeSeconds;
      }) ? 'fresh' : 'stale',
      basis: 'Persisted ingress observation times; asOf is collection time, not a live probe.',
    } } : {}),
  } as CommsSlackEvidenceBundle;
}

/**
 * Delegates to `readSlackEvidenceBundle` and returns its bundle
 * verbatim — schema, scope, thread, collectionScope, asOf, rows,
 * counts, sources and optional freshness keep their meaning, the same
 * document `phm fleet slack-evidence`, `fleet_slack_evidence` and
 * `ashlr_comms_slack_evidence` serve. With `messageTs` the collected
 * bundle is filtered to the single selected request before returning,
 * exactly like the CLI `--message` flag. A throwing collector degrades
 * to fixed unavailable evidence: empty rows, degraded sources and
 * `sourceState` 'unavailable', never raw exception text, private paths
 * or an invented answered result. The deadline bounds asynchronous waiting;
 * it cannot interrupt synchronous filesystem blocking.
 */
export async function readCommsSlackEvidence(
  input: CommsSlackEvidenceArgs,
  deps: CommsSlackEvidenceDeps = {},
): Promise<CommsSlackEvidenceBundle> {
  const options: CommsSlackEvidenceOptions = {
    ...(deps.runsDir !== undefined ? { runsDir: deps.runsDir } : {}),
    ...(deps.stateRoot !== undefined ? { stateRoot: deps.stateRoot } : {}),
    ...(deps.now !== undefined ? { now: deps.now } : {}),
    ...(input.channelId !== undefined ? { channelId: input.channelId } : {}),
    ...(input.maxAgeSeconds !== undefined ? { maxAgeSeconds: input.maxAgeSeconds } : {}),
  };
  let bundle: CommsSlackEvidenceBundle;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = Symbol('slack evidence deadline');
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(timeout), deps.deadlineMs ?? SLACK_EVIDENCE_DEADLINE_MS);
    });
    const collection = Promise.resolve().then(() => (deps.readBundle ?? readSlackEvidenceBundle)(input.thread, options));
    bundle = await Promise.race([collection, deadline]);
  } catch (error) {
    let asOf: string;
    try { asOf = (deps.now ?? (() => new Date()))().toISOString(); }
    catch { asOf = new Date(0).toISOString(); }
    return {
      schema: 'phantom.fleet.slack-evidence.v1', scope: SCOPE, thread: input.thread,
      collectionScope: { thread: input.thread,
        ...(input.channelId !== undefined ? { channelId: input.channelId } : {}) },
      ...(input.messageTs !== undefined && input.channelId !== undefined
        ? { selection: { channelId: input.channelId, messageTs: input.messageTs } } : {}),
      asOf,
      rows: [], counts: { total: 0, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 },
      sources: { journal: 'degraded', sends: 'degraded' }, sourceState: 'unavailable',
      failureReason: error === timeout ? 'slack-evidence-timeout' : 'slack-evidence-unavailable',
    } as CommsSlackEvidenceBundle;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (input.messageTs === undefined || input.channelId === undefined) return bundle;
  return selectCommsSlackEvidenceMessage(bundle, { ...input, messageTs: input.messageTs, channelId: input.channelId });
}

/**
 * Execute one `ashlr_comms_slack_evidence` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * evidence bundle — a throwing collector keeps its own fixed
 * `unavailable` evidence rather than an invented answered result.
 */
export async function handleCommsSlackEvidenceTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsSlackEvidenceArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsSlackEvidence(parsed);
}
