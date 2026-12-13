/**
 * Read-only subagent record reads — the fleet-CLI spelling of
 * `phm subagent list|result`, running the same `listSubagents`/
 * `readSubagentResult` projections through the shared
 * `readSubagentRecordTool` adapter the isolated fleet server's
 * `fleet_subagent` and the native `ashlr_subagent` MCP tools serve, so
 * the surfaces can never disagree. The unified inbox's `subagents`
 * source itemizes only unsettled records fleet-wide, `fleet bus-status`'s
 * subagents probe reports counts only and the live session roster folds
 * the store into the session tree — none answers "which children did
 * this parent spawn, or what did one record resolve to" in one read, so
 * an agent confined to `ashlr fleet` that planned a bounded child through
 * `phm subagent spawn` had to leave the surface for the child's state,
 * lane, scope or result reference (docs/SUBAGENTS.md). `list` answers
 * every persisted child of one parent oldest-first — the
 * `subagent.list.v1` projection verbatim — and `result <id>` answers one
 * record's outcome fields — the `subagent.result.v1` projection with
 * `found:false` a proven-absent record, never a malformed argument.
 * Every value validates through `parseSubagentArgs`, the same parser
 * both MCP surfaces run — the CLI flags and the MCP `op`/`parent`/`id`
 * arguments can never disagree on the parent or record-id grammar.
 * The store root stays server-owned under the process home
 * (`<home>/.ashlr/subagents`, the same resolution `phm subagent`
 * applies): there is no `--root`, `--home`, `--dir` or clock flag a
 * caller could retarget, and `spawn` — the only verb that writes or
 * plans — stays on `phm subagent spawn`, so a write-looking token is a
 * usage error here, never a silently dropped argument. `--json` prints
 * the read document verbatim; `--frame <cli>` (${BUS_CLIS.join(', ')})
 * prints the same document as one bounded untrusted block under the
 * shared SUBAGENT RECORDS markers — record fields are agent- or
 * router-authored routing data, never execution authority — with
 * `--json` carrying it as `framed` beside the full read, and an
 * `unavailable` verdict frames nothing because there is no record to
 * mark. Records coordinate planned scope only and grant no execution,
 * claim, merge, push, spend or dispatch authority. Exit 0 read, 1
 * unavailable, 2 usage.
 */
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameSubagentRecords } from '../core/agents/bus-cli-adapters.js';
import {
  parseSubagentArgs, readSubagentRecordTool,
  type SubagentDeps,
} from '../core/subagent/subagent-mcp.js';

const usage = `Usage: ashlr fleet subagent list --parent <id> [--frame <cli>] [--json] [--help]
Usage: ashlr fleet subagent result <id> [--frame <cli>] [--json] [--help]
The read-only record verbs only — spawn stays on \`phm subagent spawn\`.
list requires --parent <id>, the same session/job identifier grammar
\`phm subagent list --parent\` and the spawn record's parent_id share,
and answers every persisted child oldest-first; result takes one
positional <id> under the store's own sa-<16 lowercase hex> record-id
grammar, so a well-formed absent id reports found:false — a proven
absent record, never a malformed argument. --frame <cli> (${BUS_CLIS.join(', ')})
prints the same document as one bounded untrusted block under BEGIN/END
UNTRUSTED SUBAGENT RECORDS markers; an unavailable read frames nothing.
The store root stays server-owned (<home>/.ashlr/subagents) — no
--root, --home or clock retarget.`;

/** The read ops — every other first token, `spawn` included, is a usage error. */
const OPS = new Set(['list', 'result']);

interface SubagentRead {
  status?: string;
}

export async function cmdFleetSubagent(args: string[], deps: SubagentDeps = {}): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape the fleet-read verbs print, read off raw argv since the
  // failing token can precede the flag; stderr keeps the prose usage and
  // exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'subagent', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet subagent --help' } }));
    console.error(usage); return 2;
  };
  const [op, ...rest] = args;
  if (op === undefined || !OPS.has(op)) return invalid();
  let json = false;
  let frame: string | undefined;
  let parent: string | undefined;
  let id: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (token === '--json') {
      if (json) return invalid();
      json = true;
      continue;
    }
    if (!token.startsWith('-')) {
      // One positional record id, and only on `result` — a second
      // positional or one on `list` is a usage error, never a dropped arg.
      if (id !== undefined || op !== 'result') return invalid();
      id = token;
      continue;
    }
    const equal = token.indexOf('=');
    const flag = equal > 0 ? token.slice(0, equal) : token;
    if (flag === '--parent') {
      // list's one value flag — on `result` it is a usage error, the same
      // scoping `phm subagent` and both MCP arg parsers keep.
      if (op !== 'list' || parent !== undefined) return invalid();
      let value: string;
      if (equal > 0) value = token.slice(equal + 1);
      else {
        const next = rest[++i];
        if (next === undefined || next.startsWith('-')) return invalid();
        value = next;
      }
      if (value === '') return invalid();
      parent = value;
      continue;
    }
    if (flag === '--frame') {
      if (frame !== undefined) return invalid();
      let value: string;
      if (equal > 0) value = token.slice(equal + 1);
      else {
        const next = rest[++i];
        if (next === undefined || next.startsWith('-')) return invalid();
        value = next;
      }
      if (value === '') return invalid();
      frame = value;
      continue;
    }
    return invalid();
  }
  if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) return invalid();

  // Both verbs validate through the same parser the MCP tools run — the
  // CLI flags and the MCP `op`/`parent`/`id` arguments can never disagree
  // on the parent identifier or record-id grammar, and `list` without
  // --parent or `result` without its id is the same refusal.
  const record: Record<string, unknown> = { op };
  if (parent !== undefined) record.parent = parent;
  if (id !== undefined) record.id = id;
  const parsed = parseSubagentArgs(record);
  if (parsed === null) return invalid();

  const result = await readSubagentRecordTool(parsed, deps) as SubagentRead;
  // Only a completed read carries record fields worth framing — an
  // `unavailable` verdict holds no store rows to mark, so it frames
  // nothing, the same discipline every fleet read keeps.
  const unavailable = result.status === 'unavailable';
  const cli = frame as BusCli | undefined;
  const framed = cli === undefined || unavailable ? undefined
    : frameSubagentRecords(cli, JSON.stringify(result, null, 2).split('\n'));
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed !== undefined) console.log(framed);
  else console.log(JSON.stringify(result, null, 2));
  return unavailable ? 1 : 0;
}
