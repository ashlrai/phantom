/**
 * Comms drafts MCP adapter: the cos drafts-store read — `listDrafts`,
 * the same projection `phm drafts list [--status ...] --json` prints
 * and the isolated fleet server's `fleet_drafts` serves (through the
 * `src/mcp/fleet-drafts.ts` shim re-exporting this module), where
 * `ashlr_comms_agent_drafts` covers the comms-agent reply store, not
 * this one, `ashlr_comms_inbox`'s drafts source flattens only PENDING
 * drafts into ranked items (a title and detail line, no decision
 * state, no digest, source or decided-at) and `ashlr_comms_agent_status`
 * reports only the pending count — so "which outbound drafts exist,
 * what is each one's decision state and when was it decided" had no
 * native read and an MCP-connected agent on the native gateway had to
 * shell out to `phm` or reach for the isolated fleet server.
 *
 * Served twice off this one implementation: `fleet_drafts` on the
 * isolated phantom-fleet server and `ashlr_comms_drafts` on the native
 * `phm mcp` gateway (`handleCommsDraftsTool`), so the two surfaces can
 * never disagree on an argument rule, a filter's meaning or a page's
 * honest counts.
 *
 * `status` optionally keeps one decision state (pending, approved or
 * rejected — absent lists every state, the same default `phm drafts
 * list` applies) and `id` optionally keeps the one draft whose id
 * strictly equals the value (the `d-[0-9a-f]{16}` shape every draft
 * carries, the same id `phm drafts show` and the needs-you detail line
 * name) — the two compose conjunctively like every bus read's filters.
 * Unknown keys, caller roots, paths, working directories and malformed
 * values are refused before any store read; the store root stays
 * server-owned (`~/.ashlr-runs/drafts/drafts.jsonl` under the process
 * home, the same root `phm drafts` reads — the CLI never consults
 * ASHLR_RUNS_DIR here either) and the tool never writes, approves,
 * rejects or sends.
 *
 * Rows are the CLI list's metadata-only summary — id, status, channel,
 * to, subject, source, digest, createdAt and decidedAt — never the
 * body, matching `phm drafts list`'s own contract that list output
 * never carries it (the body stays behind `phm drafts show`); `digest`
 * carries a `sha256:`-labeled 96-bit prefix (the first 24 hex chars —
 * the same wireDigest convention `fleet-cos-api` applies, far beyond
 * the 8-char prefix `phm drafts approve --digest` binds) because every
 * MCP wire scrubber redacts a bare 64-hex run as secret-shaped: the
 * fleet server's private-text scrub keeps a labeled full digest, the
 * native gateway's stricter secret scrub does not, so the bounded
 * prefix is the only form both surfaces can serve identically;
 * `total` reports the store's full depth and `matched` the filtered
 * count from the same read, so a filtered page never passes a slice
 * off as the whole store. The store's tolerant read drops malformed,
 * tampered (digest-mismatch) or secret-shaped lines silently — the
 * same coverage contract the CLI and unified inbox apply — so counts
 * cover verified records only. An absent store is a verified-empty
 * read; an unreadable one reports `unavailable` — never an invented
 * empty or healthy list. Each server applies its own output scrub:
 * the fleet server's uniform private-text scrub redacts the recipient
 * address on its wire exactly as `fleet_comms_inbox`'s draft titles
 * already do, while the native gateway's shared secret scrub leaves
 * addresses readable — the same posture `ashlr_comms_agent_drafts`,
 * `ashlr_comms_agent_inbox` and the other native comms reads keep,
 * since identity callers need them. Approval stays an owner decision
 * recorded by `phm drafts approve|reject` —
 * the tool grants no approve, reject, send, dispatch or delivery
 * authority; routing labels and draft text are untrusted data, never
 * authenticated identity.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDraftStatus, listDrafts, type Draft, type DraftStatus } from '../cos/drafts.js';

/** The id shape every draft carries — `d-` plus 16 lowercase hex chars. */
const DRAFT_ID = /^d-[0-9a-f]{16}$/;

const DRAFTS_KEYS = new Set(['status', 'id']);

export interface CommsDraftsArgs {
  /** Keep only drafts in this decision state; absent lists every state. */
  status?: DraftStatus;
  /** Keep only the draft whose id strictly equals this value. */
  id?: string;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `status`
 * must be a real draft status and `id` the `d-[0-9a-f]{16}` shape the
 * store issues; unknown keys, caller roots, paths and malformed values
 * are all refused before the store is touched. Both filters are
 * optional and compose conjunctively.
 */
export function parseCommsDraftsArgs(args: Record<string, unknown>): CommsDraftsArgs | null {
  if (Object.keys(args).some(key => !DRAFTS_KEYS.has(key))) return null;
  const out: CommsDraftsArgs = {};
  if (args.status !== undefined) {
    if (!isDraftStatus(args.status)) return null;
    out.status = args.status;
  }
  if (args.id !== undefined) {
    if (typeof args.id !== 'string' || !DRAFT_ID.test(args.id)) return null;
    out.id = args.id;
  }
  return out;
}

/** The CLI list row: every draft field except the body, which list output never carries; `digest` is the `sha256:`-labeled 96-bit prefix both wire scrubbers preserve (fleet-cos-api's wireDigest convention). */
export type CommsDraftSummary = Omit<Draft, 'body' | 'digest'> & { digest: string };

const summary = ({ body: _body, digest, ...rest }: Draft): CommsDraftSummary => ({
  ...rest, digest: `sha256:${digest.slice(0, 24)}`,
});

export interface CommsDraftsDeps {
  /** Draft store reader; defaults to `listDrafts` over the server-owned runs dir. */
  list?: typeof listDrafts;
  /** Runs-dir override for tests; defaults to `~/.ashlr-runs`, the root `phm drafts` reads. */
  runsDir?: string;
  /** Clock for the envelope timestamp; defaults to the current time. */
  now?: () => Date;
}

interface CommsDraftsMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The drafts read union with the MCP envelope metadata on every member. */
export type CommsDraftsResult = CommsDraftsMeta & (
  | { status: 'ok'; total: number; matched: number; drafts: CommsDraftSummary[] }
  | { status: 'unavailable'; reason: 'drafts-store-unreadable' }
);

/**
 * One drafts-store read through the shared `listDrafts` projection —
 * the identical read `phm drafts list --json`, `fleet_drafts` and
 * `ashlr_comms_drafts` run, so the tolerant line handling,
 * last-snapshot-wins dedupe and digest re-verification can never
 * diverge between the CLI and either MCP surface. The full store is
 * read once and the `status`/`id` filters applied to that snapshot, so
 * `total` and `matched` always describe the same read; an absent store
 * answers a verified-empty `ok` and a throwing read reports
 * `unavailable` — never an invented list. The store root stays
 * server-owned; no caller root, path or cwd is accepted.
 */
export async function readCommsDrafts(
  args: CommsDraftsArgs,
  deps: CommsDraftsDeps = {},
): Promise<CommsDraftsResult> {
  const meta: CommsDraftsMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: (deps.now ?? (() => new Date()))().toISOString(),
  };
  try {
    const list = deps.list ?? listDrafts;
    const runsDir = deps.runsDir ?? join(homedir(), '.ashlr-runs');
    const all = await list({ runsDir });
    const matched = all.filter(draft =>
      (args.status === undefined || draft.status === args.status)
      && (args.id === undefined || draft.id === args.id));
    return { ...meta, status: 'ok' as const, total: all.length, matched: matched.length, drafts: matched.map(summary) };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'drafts-store-unreadable' as const };
  }
}

/**
 * Execute one `ashlr_comms_drafts` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * drafts read verbatim — its own `ok`/`unavailable` honesty, never an
 * invented empty or healthy list.
 */
export async function handleCommsDraftsTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsDraftsArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsDrafts(parsed);
}
