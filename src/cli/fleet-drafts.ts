/**
 * Read-only drafts-store list — the same `readCommsDrafts` projection
 * `phm drafts list`, `fleet_drafts` and `ashlr_comms_drafts` serve.
 * An agent confined to `ashlr fleet` answers "which outbound drafts exist,
 * what is each one's decision state and when was it decided" in one call
 * instead of shelling out to `phm drafts` or reaching for an MCP server:
 * the unified comms inbox's drafts source flattens only PENDING drafts
 * into ranked items — a title and detail line with no decision state,
 * digest, source or decided-at — `fleet pending-approvals` lists pending
 * drafts only as approval rows, and `fleet comms-agent drafts` covers the
 * comms-agent reply store, not this cos store `rememberDraft` mirrors
 * into for email recipients. `list` is the only read verb — `show`,
 * `approve` and `reject` stay on `phm drafts` (show carries the body the
 * list contract never returns; approve/reject are owner writes), and a
 * write-looking token or bare operand is a usage error here, never a
 * silently dropped argument. `--status` keeps one decision state
 * (`pending`, `approved` or `rejected` — absent lists every state, the
 * `phm drafts list` default) and `--id` keeps the one draft whose id
 * strictly equals the `d-[0-9a-f]{16}` value `phm drafts show` names —
 * the two compose conjunctively; every value validates through
 * `parseCommsDraftsArgs`, the same rule both MCP tools run, so the CLI
 * flags and the MCP `status`/`id` arguments can never disagree on a
 * filter's meaning. The store root stays server-owned at
 * `~/.ashlr-runs/drafts/drafts.jsonl` under the process home — the same
 * root `phm drafts` reads and the CLI never consults ASHLR_RUNS_DIR
 * here either — so there is no `--root`, `--runs-dir`, `--dir` or clock
 * flag a caller could retarget. `--frame <cli>` prints the matched rows
 * as one bounded untrusted block under the shared OUTBOUND DRAFT
 * markers — recipient, subject and every field are agent- or
 * channel-authored draft data, never authenticated identity or
 * authority — with `--json` carrying it as `framed` beside the full
 * read. Output is the same comms-drafts document the MCP tools return —
 * schemaVersion/snapshotKind/authority metadata, `generatedAt`, `status`
 * `ok` with `total` (the store's full depth), `matched` (the filtered
 * count from the same read) and metadata-only `drafts` rows (id, status,
 * channel, to, subject, source, a `sha256:`-labeled 96-bit digest
 * prefix, createdAt, decidedAt — never the body, which stays behind
 * `phm drafts show`), or its own honest `unavailable` verdict with
 * reason `drafts-store-unreadable` — so `--json` prints it verbatim and
 * unknown stays unknown: an absent store answers a verified-empty `ok`,
 * an unreadable one `unavailable`, never an invented empty or healthy
 * list, and the tolerant read's skipped damaged rows never pass as the
 * complete store. Read-only: the projection only joins the store read,
 * writes nothing, approves nothing, rejects nothing, sends nothing and
 * grants no approve, reject, send, dispatch or delivery authority —
 * approval stays an owner decision recorded by `phm drafts approve`.
 * Exit 0 read, 1 unavailable, 2 usage.
 */
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameOutboundDraftList } from '../core/agents/bus-cli-adapters.js';
import {
  parseCommsDraftsArgs, readCommsDrafts,
  type CommsDraftsArgs, type CommsDraftsDeps, type CommsDraftsResult,
} from '../core/comms/drafts-mcp.js';

const usage = `Usage: ashlr fleet drafts list [--status pending|approved|rejected] [--id <draft-id>] [--frame <cli>] [--json]
The read-only drafts-store list only — show, approve and reject stay on \`phm drafts\`.
--status keeps one decision state (absent lists every state), --id keeps the one draft
whose id strictly equals the value, and the two compose conjunctively. --frame <cli>
(${BUS_CLIS.join(', ')}) prints the matched rows as one bounded block marked untrusted
under the shared OUTBOUND DRAFT markers — data only, never execution authority — with
--json carrying it as framed beside the full read. The store root stays server-owned
(~/.ashlr-runs) — no --root, --runs-dir or clock retarget.`;

/** The read deps — tests inject a bound read or a spy; production runs the
 * shared `readCommsDrafts` projection both MCP tools serve. */
export interface FleetDraftsDeps {
  read?: (args: CommsDraftsArgs, deps?: CommsDraftsDeps) => Promise<CommsDraftsResult>;
}

export async function cmdFleetDrafts(args: string[], deps: FleetDraftsDeps = {}): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape fleet bots and the fleet-read verbs print, read off
  // raw argv since the failing token can precede the flag; stderr keeps
  // the prose usage and exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'drafts', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet drafts --help' } }));
    console.error(usage); return 2;
  };
  const [op, ...rest] = args;
  // `list` is the only read — every other token, the `phm drafts`
  // write/show verbs included, is a usage error rather than a silently
  // dropped argument.
  if (op !== 'list') return invalid();
  let json = false;
  let frame: string | undefined;
  const raw = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (token === '--json') {
      if (json) return invalid();
      json = true;
      continue;
    }
    // The list read takes no positional — any bare token is a usage
    // error, never a dropped argument.
    if (!token.startsWith('-')) return invalid();
    const equal = token.indexOf('=');
    const flag = equal > 0 ? token.slice(0, equal) : token;
    const takeValue = (): string | null => {
      let value: string;
      if (equal > 0) value = token.slice(equal + 1);
      else {
        const next = rest[++i];
        if (next === undefined || next.startsWith('-')) return null;
        value = next;
      }
      return value === '' ? null : value;
    };
    if (flag === '--frame') {
      if (frame !== undefined) return invalid();
      const value = takeValue();
      if (value === null) return invalid();
      frame = value;
      continue;
    }
    if ((flag !== '--status' && flag !== '--id') || raw.has(flag)) return invalid();
    const value = takeValue();
    if (value === null) return invalid();
    raw.set(flag, value);
  }
  if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) return invalid();
  // The collected flags become the MCP argument record the shared parser
  // validates — `--status`/`--id` reach it as the strings they are, and a
  // value its own rule refuses is a usage error before any store read.
  const callArgs: Record<string, unknown> = {};
  if (raw.has('--status')) callArgs.status = raw.get('--status');
  if (raw.has('--id')) callArgs.id = raw.get('--id');
  const parsed = parseCommsDraftsArgs(callArgs);
  if (parsed === null) return invalid();
  const read = deps.read ?? readCommsDrafts;
  let result: CommsDraftsResult;
  try {
    result = await read(parsed);
  } catch {
    // A store that cannot be read reports the same unavailable verdict the
    // MCP tools answer — never an invented empty or healthy list.
    result = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: new Date().toISOString(),
      status: 'unavailable', reason: 'drafts-store-unreadable',
    };
  }
  const cli = frame as BusCli | undefined;
  // Only an ok read carries rows worth framing — unavailable frames
  // nothing, the same discipline every fleet read keeps.
  const framed = cli === undefined || result.status !== 'ok' ? undefined
    : frameOutboundDraftList(cli, result.drafts);
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed !== undefined) console.log(framed);
  else console.log(JSON.stringify(result, null, 2));
  return result.status === 'unavailable' ? 1 : 0;
}
