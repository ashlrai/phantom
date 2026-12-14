/**
 * Subagent record MCP adapter: the `subagent.v1` store reads — the same
 * `listSubagents`/`readSubagentResult` projections `phm subagent list`
 * and `phm subagent result` serve, where the unified inbox's `subagents`
 * source itemizes only unsettled records fleet-wide, `agents bus status`'s
 * subagents probe reports counts only and `fleet live-sessions` folds the
 * store into the session tree — none answers "which children did this
 * parent spawn, or what did one record resolve to" in one call, so an
 * MCP-connected agent that planned a bounded child through
 * `phm subagent spawn --apply` had to shell out to `phm` for the child's
 * state, lane, scope or result reference (docs/SUBAGENTS.md).
 *
 * `op` is required and picks one of the two `phm subagent` read verbs —
 * `list` (`phm subagent list --parent <id>`, every persisted child of one
 * parent, oldest first) and `result` (`phm subagent result <id>`, one
 * record's outcome fields) — and every argument takes the same value
 * rule the matching CLI shape shares, all validated before any store
 * read: `parent` is required on `list` and refused on `result`, taking
 * the same session/job identifier grammar `phm subagent list --parent`
 * enforces; `id` is required on `result` and refused on `list`, taking
 * the same `sa-<16 hex>` record-id grammar the store's own filename
 * rule keeps, so a well-formed call's `found:false` means a proven
 * absent record, never a malformed argument. Unknown keys, wrong types,
 * caller roots, paths, cwds, homes and clocks are all refused before
 * the store is touched.
 *
 * The store root stays server-owned under the process home —
 * `<home>/.ashlr/subagents`, the same resolution `phm subagent` applies
 * — and no caller root, path, cwd, dir, home or clock is accepted. The
 * reads are the store's own tolerant projections: a missing directory
 * is a verified-empty list, malformed/oversized/symlinked/mismatched
 * record files are ignored (counts cover verified records only, the
 * same coverage the CLI and docs/SUBAGENTS.md state), and a record
 * carries a task SHA-256 digest, never raw task text. Read-only: the
 * tool never spawns, applies, transitions a result, writes a record or
 * dispatches; records coordinate planned scope only and grant no
 * execution, claim, merge, push, spend or dispatch authority. Lane,
 * model, write_scope, tools_allowed, reason_codes and result_ref are
 * agent- or router-authored routing data — never authenticated identity
 * — and every native result still passes the shared secret scrub.
 *
 * Served twice off this one implementation: `fleet_subagent` on the
 * isolated phantom-fleet server and `ashlr_subagent` on the native
 * `phm mcp` gateway (`handleSubagentTool`), so the two surfaces can
 * never disagree on an argument rule, a read's meaning or a record's
 * fields.
 */
import {
  listSubagents, type SubagentOptions, type SubagentRecord,
} from './store.js';
import { readSubagentResult } from './result.js';

/** The `phm subagent` read verbs the tool mirrors — spawn stays a CLI-only write/plan. */
export const SUBAGENT_OPS = ['list', 'result'] as const;
export type SubagentOp = (typeof SUBAGENT_OPS)[number];

/** The parent/session/job identifier grammar `phm subagent list --parent` and the spawn parent field share. */
const SUBAGENT_PARENT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** The `sa-<16 lowercase hex>` record-id grammar the store's own filename and `subagentRecordSchema.id` keep. */
const SUBAGENT_ID = /^sa-[a-f0-9]{16}$/;

const SUBAGENT_KEYS = new Set(['op', 'parent', 'id']);

export interface SubagentArgs {
  /** Which `phm subagent` read verb to run — `list` a parent's children, `result` one record's outcome. */
  op: SubagentOp;
  /** `list` only: the parent/session/job identifier whose persisted children list — required on `list`, refused on `result`. */
  parent?: string;
  /** `result` only: the `sa-<16 hex>` record id to resolve — required on `result`, refused on `list`. */
  id?: string;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `op` is
 * required and must be one of the closed SUBAGENT_OPS set; `parent`
 * takes the same identifier grammar the CLI `--parent` flag and the
 * spawn record's `parent_id` field share and is required on `list`
 * while refused on `result`; `id` takes the store's own `sa-<16 hex>`
 * record-id grammar and is required on `result` while refused on
 * `list`. Unknown keys — including every caller root, path, cwd, home,
 * dir, runs-root or clock override — wrong types and malformed values
 * are all refused before the store is touched.
 */
export function parseSubagentArgs(args: Record<string, unknown>): SubagentArgs | null {
  if (Object.keys(args).some(key => !SUBAGENT_KEYS.has(key))) return null;
  const op = args.op;
  if (typeof op !== 'string' || !(SUBAGENT_OPS as readonly string[]).includes(op)) return null;
  const parsed: SubagentArgs = { op: op as SubagentOp };
  const parent = args.parent;
  if (parent !== undefined) {
    if (typeof parent !== 'string' || !SUBAGENT_PARENT.test(parent)) return null;
    parsed.parent = parent;
  }
  const id = args.id;
  if (id !== undefined) {
    if (typeof id !== 'string' || !SUBAGENT_ID.test(id)) return null;
    parsed.id = id;
  }
  if (parsed.op === 'list') {
    if (parsed.parent === undefined || parsed.id !== undefined) return null;
    return parsed;
  }
  if (parsed.id === undefined || parsed.parent !== undefined) return null;
  return parsed;
}

export interface SubagentDeps {
  /** Store options the reads resolve under — `home` places `<home>/.ashlr/subagents`; tests inject a temp home. Spawn-only gates (kill/paused/runsRoot/nowMs) are ignored by the reads. */
  options?: SubagentOptions;
  /** The children read — `listSubagents` by default; tests inject a fixture. */
  list?: typeof listSubagents;
  /** The outcome read — `readSubagentResult` by default; tests inject a fixture. */
  result?: typeof readSubagentResult;
}

interface SubagentMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

export interface SubagentListResult extends SubagentMeta {
  op: 'list';
  /** The `phm subagent list --parent` projection verbatim — `subagent.list.v1` schema, parent_id, count and the persisted child records oldest-first. */
  schema: 'subagent.list.v1';
  parent_id: string;
  count: number;
  subagents: SubagentRecord[];
}

export interface SubagentResultResult extends SubagentMeta {
  op: 'result';
  /** The `phm subagent result` projection verbatim — `subagent.result.v1` schema plus id, found, state, result_ref, lane, depth and reason_codes; a proven-absent record reports found:false with null state/reference/lane/depth. */
  schema: 'subagent.result.v1';
  id: string;
  found: boolean;
  state: SubagentRecord['state'] | null;
  result_ref: string | null;
  lane: string | null;
  depth: number | null;
  reason_codes: string[];
}

/** The op-discriminated result union with the MCP envelope metadata on every member. */
export type SubagentResult = SubagentListResult | SubagentResultResult;

const subagentMeta = (): SubagentMeta => ({
  schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
  generatedAt: new Date().toISOString(),
});

/**
 * One subagent record read. `list` runs the shared `listSubagents`
 * projection — the identical read `phm subagent list --parent` serves,
 * so the persisted-children ordering, the verified-record filtering and
 * the missing-store-as-empty honesty can never diverge between the
 * surfaces — while `result` runs the shared `readSubagentResult`
 * projection `phm subagent result` serves, so a proven-absent record
 * reports `found:false` with null fields on both surfaces. Both reads
 * are the store's own tolerant projections and never throw on a missing,
 * corrupt or partially-readable store; a throwing read still reports an
 * honest `unavailable` status rather than an invented empty or healthy
 * record set.
 */
export async function readSubagentRecordTool(
  args: SubagentArgs,
  deps: SubagentDeps = {},
): Promise<SubagentResult | { status: 'unavailable'; op: SubagentOp }> {
  const meta = subagentMeta();
  const options = deps.options ?? {};
  try {
    if (args.op === 'list') {
      const list = deps.list ?? listSubagents;
      const view = await list(args.parent!, options);
      return { ...meta, op: 'list', schema: view.schema, parent_id: view.parent_id,
        count: view.count, subagents: view.subagents };
    }
    const result = deps.result ?? readSubagentResult;
    const view = await result(args.id!, options);
    return { ...meta, op: 'result', schema: view.schema, id: view.id, found: view.found,
      state: view.state, result_ref: view.result_ref, lane: view.lane,
      depth: view.depth, reason_codes: view.reason_codes };
  } catch {
    return { ...meta, status: 'unavailable' as const, op: args.op };
  }
}

/**
 * Execute one `ashlr_subagent`/`fleet_subagent` call. Malformed arguments
 * come back as an `{ error }` refusal payload (the native pipeline flags
 * it `isError`); a well-formed call returns the op's projection verbatim
 * — `found:false` and the verified-empty list keep their own honesty
 * rather than an invented record set.
 */
export async function handleSubagentTool(args: Record<string, unknown>, deps: SubagentDeps = {}): Promise<unknown> {
  const parsed = parseSubagentArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readSubagentRecordTool(parsed, deps);
}
