/**
 * Comms work-trace MCP adapter: the deep work-item trace —
 * `collectBusWorkItemEvidence` + `classifyWorkItem`, the same
 * composition `phm fleet work-trace --id <id>`, GET
 * /api/verse/fleet/control/work-trace and the isolated fleet
 * server's `fleet_work_trace` serve through the one shared
 * adapter, served twice off this one implementation:
 * `fleet_work_trace` on the isolated phantom-fleet server
 * (through the `src/mcp/fleet-work-trace.ts` shim) and
 * `ashlr_comms_work_trace` on the native `phm mcp` gateway
 * (`handleCommsWorkTraceTool`), so the two surfaces can never
 * disagree on the argument rule, the evidence composition or
 * the honest per-source coverage.
 *
 * `ashlr_comms_work_state` answers the reply question for one
 * request id — the canonical thread id, the postable STATE
 * line — `ashlr_comms_work_board` lists the classified board
 * inside its newest-first page and `ashlr_agent_bus_work_feed`'s
 * `id` filter keeps whole jobs citing the wire id — a different
 * projection that never classifies the request itself — so none
 * answers "what state does the durable evidence support for THIS
 * bus message id" in one call: a board row older than the page,
 * an `id` filter hit or a work-trace citation still needs this
 * one-id read, and an MCP-connected agent on the native gateway
 * had to shell out to `phm` or reach for the isolated fleet
 * server.
 *
 * `id` is required — non-blank after trim, at most
 * WORK_TRACE_MAX_ID_LENGTH chars, no NUL — the same bound the
 * HTTP route applies to each `id` query param, validated before
 * any store read; unknown keys, caller roots, paths, working
 * directories and runs dirs are refused the same way. The fleet
 * root stays server-owned (`join(ashlrHome(), 'fleet')`, the
 * same root the CLI reads) and the tool never writes, claims,
 * posts, sends, renews TTL or dispatches.
 *
 * The result is the trace item plus the MCP envelope metadata:
 * `state` exactly one of RECEIVED / ASSIGNED / RUNNING /
 * BLOCKED / VERIFIED with `asOf`, `source` and the
 * missing-evidence list, the evidence `owner`, the `bus-claim:`
 * receipt citation, the per-source read states (`inbox`
 * found|missing|unavailable; `claims` and `coordination`
 * available|missing|unavailable) and `inboxSkipped` — the
 * damaged retained rows the settled inbox scan counted, present
 * only when the scan settled so partial coverage never passes
 * as complete — and `result`, the proof block a BLOCKED or
 * VERIFIED classification carries (the named dependency, or
 * the pr/head/tests/artifact fields with nulls for absent
 * values). State is evidence only — it grants no dispatch,
 * claim or merge authority; routing labels are data, never
 * authenticated identity. An evidence read that cannot
 * complete degrades to the same honest unknown item the API
 * reports per id — RECEIVED with as-of/source unknown and every
 * source unavailable — never an invented state or a thrown
 * store error.
 */
import { join } from 'node:path';
import { ashlrHome } from '../cloud/store.js';
import {
  collectBusWorkItemEvidence, type BusWorkItemEvidenceResult,
  type BusWorkItemSources,
} from './work-item-bus-evidence.js';
import { classifyWorkItem, type WorkItemState } from './work-item-state.js';
import { scrubSecrets } from '../util/scrub.js';

/** The bound GET /api/verse/fleet/control/work-trace applies to each `id`
 * query param — the one work-trace id rule the HTTP route, the isolated
 * fleet tool and the native gateway tool share, defined here so the API
 * module and both MCP surfaces can never drift apart. */
export const WORK_TRACE_MAX_ID_LENGTH = 200;

const WORK_TRACE_KEYS = new Set(['id']);

export interface CommsWorkTraceArgs {
  /** Bus message id whose durable evidence is classified. */
  id: string;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `id` is
 * required — the trace has no meaningful default — and takes the same
 * bound GET /api/verse/fleet/control/work-trace applies: non-blank after
 * trim, at most WORK_TRACE_MAX_ID_LENGTH chars, no NUL. Unknown keys,
 * wrong types, caller roots and malformed values are all refused before
 * the store is touched.
 */
export function parseCommsWorkTraceArgs(args: Record<string, unknown>): CommsWorkTraceArgs | null {
  if (Object.keys(args).some(key => !WORK_TRACE_KEYS.has(key))) return null;
  const id = args.id;
  if (typeof id !== 'string' || !id.trim() || id.length > WORK_TRACE_MAX_ID_LENGTH || id.includes('\0')) return null;
  return { id };
}

export interface CommsWorkTraceDeps {
  /** Fleet store root the evidence collect joins; default the server-owned `join(ashlrHome(), 'fleet')`. */
  root?: string;
  /** Clock for the collect's lease-freshness bound, the classifier's `nowIso` and `generatedAt`; defaults to Date.now. */
  now?: () => number;
  /** Evidence collector seam; defaults to `collectBusWorkItemEvidence` over `root`/`now` (test seam). */
  collect?: typeof collectBusWorkItemEvidence;
}

interface CommsWorkTraceMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The proof block a BLOCKED or VERIFIED classification carries — the
 * same `result` field the CLI's --json and the API's items report. */
type CommsWorkTraceProof =
  | { kind: 'blocked'; dependency: string }
  | { kind: 'verified'; pr: number | null; head: string | null; tests: string | null; artifact: string | null };

/** One traced item: the classifier's verdict plus the evidence owner,
 * claim-receipt citation, per-source read states and optional proof —
 * the same fields the CLI and API compose for one id. */
export interface CommsWorkTraceItem {
  id: string;
  state: WorkItemState;
  asOf: string;
  source: string;
  missing: string[];
  owner: string | null;
  claimReceipt: string | null;
  inbox: BusWorkItemSources['inbox'];
  /** Damaged retained rows the settled inbox scan skipped — present only
   * when the scan settled, so partial coverage never passes as complete;
   * absent when the store was unreadable (coverage unknown). */
  inboxSkipped?: number;
  claims: BusWorkItemSources['claims'];
  coordination: BusWorkItemSources['coordination'];
  result?: CommsWorkTraceProof;
}

/** The traced item with the MCP envelope metadata on it. */
export type CommsWorkTraceResult = CommsWorkTraceMeta & CommsWorkTraceItem;

/** The per-item composition `phm fleet work-trace`, the work-trace API and
 * both MCP surfaces share: classify the collected evidence, scrub proof
 * fields, attach the BLOCKED dependency or VERIFIED pr/head/tests/artifact
 * proof. */
function traceItem(id: string, collected: BusWorkItemEvidenceResult, nowIso: string): CommsWorkTraceItem {
  const { evidence, sources } = collected;
  const classified = classifyWorkItem(evidence, nowIso);
  const safe = (value: string): string => scrubSecrets(value).replace(/[\r\n\p{Cc}\p{Zl}\p{Zp}]/gu, ' ');
  const field = (value: string | undefined): string | null => value === undefined ? null : safe(value.slice(0, 200));
  const proof: CommsWorkTraceProof | undefined = classified.state === 'BLOCKED' && evidence.blocker
    ? { kind: 'blocked', dependency: safe(evidence.blocker.dependency) }
    : classified.state === 'VERIFIED' && evidence.verified
      ? { kind: 'verified', pr: evidence.verified.pr ?? null, head: field(evidence.verified.head),
        tests: field(evidence.verified.tests), artifact: field(evidence.verified.artifact) }
      : undefined;
  return { id, ...classified, ...(proof ? { result: proof } : {}), owner: evidence.owner ?? null,
    claimReceipt: evidence.claimReceipt ?? null, inbox: sources.inbox,
    ...(sources.inboxSkipped === undefined ? {} : { inboxSkipped: sources.inboxSkipped }),
    claims: sources.claims, coordination: sources.coordination };
}

/**
 * One work-item trace through the shared `collectBusWorkItemEvidence` +
 * `classifyWorkItem` projection — the identical read `phm fleet
 * work-trace --id`, the work-trace API, `fleet_work_trace` and
 * `ashlr_comms_work_trace` run, so evidence collection, the
 * freshness/skew rules and the missing-evidence honesty fields can
 * never diverge between surfaces. The fleet root stays server-owned;
 * a collect or classify failure degrades to the same unknown item the
 * API reports per id — RECEIVED with as-of/source unknown and every
 * source unavailable — never an invented state or a thrown store
 * error.
 */
export async function readCommsWorkTrace(
  input: CommsWorkTraceArgs,
  deps: CommsWorkTraceDeps = {},
): Promise<CommsWorkTraceResult> {
  const now = (deps.now ?? Date.now)();
  const nowIso = new Date(now).toISOString();
  const collect = deps.collect ?? collectBusWorkItemEvidence;
  let item: CommsWorkTraceItem;
  try {
    item = traceItem(input.id, collect(input.id, { root: deps.root ?? join(ashlrHome(), 'fleet'), now }), nowIso);
  } catch {
    // Same degraded shape the API reports per id when evidence cannot be
    // read; never send the thrown message — it may carry store paths.
    item = { id: input.id, state: 'RECEIVED', asOf: 'unknown', source: 'none',
      missing: ['work-item evidence'], owner: null, claimReceipt: null,
      inbox: 'unavailable', claims: 'unavailable', coordination: 'unavailable' };
  }
  return {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const,
    authority: 'none' as const, generatedAt: nowIso,
    ...item,
  };
}

/**
 * Execute one `ashlr_comms_work_trace` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload
 * (the native pipeline flags it `isError`); a well-formed call
 * returns the trace projection verbatim — its own verdict and
 * honest per-source coverage, never an invented state.
 */
export async function handleCommsWorkTraceTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsWorkTraceArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsWorkTrace(parsed);
}
