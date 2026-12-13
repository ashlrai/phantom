/**
 * `ashlr fleet mason-inbox` — the owner inbox file's entry read on the
 * fleet surface: the same `readInboxEntries` + `projectInboxRead`
 * projection `phm comms inbox read`, GET /api/verse/runs/inbox,
 * `fleet_mason_inbox` and `ashlr_comms_mason_inbox` serve, dispatched
 * through the shared `readCommsMasonInbox` read both MCP tools run, so
 * the surfaces can never disagree on a filter's meaning, a page's
 * coverage or a degraded store's verdict. The unified comms inbox's
 * needs-you source itemizes only the unresolved needs-you lines the file
 * still carries and `fleet mason-thread` answers the deduplicated
 * request view across every channel — neither lists what actually sits
 * in MASON-INBOX.md: every channel-relayed note, informational line and
 * needs-you record, oldest first under the filters, so an agent confined
 * to `ashlr fleet` answers "what entries are in Mason's inbox right now"
 * in one call without shelling out to `phm comms inbox read` or reaching
 * for an MCP server. The flag grammar is the identical
 * `--source`/`--contains`/`--priority`/`--after`/`--before`/`--id`/
 * `--limit` set `phm comms inbox read` parses — serialized into the same
 * `URLSearchParams` and validated by the one `parseInboxReadQuery`
 * grammar the CLI, the Verse route and both MCP tools share — so a
 * value can never mean one thing here and another there. `--watch`,
 * `--new-only`, `--interval-ms`, `--max-samples` and `post` stay on
 * `phm comms inbox`: the read is single-shot like every other fleet
 * read, and post writes as the hardcoded `local-operator` sender the
 * channel receiver's allowlist exists to keep off remote surfaces. The
 * runs root stays server-owned at `~/.ashlr-runs` under the process
 * home — the same root `phm comms inbox read` resolves — so there is no
 * `--runs-dir`, `--root`, path or cwd flag a caller could retarget.
 * `--frame <cli>` prints the page as one bounded untrusted block under
 * the shared MASON INBOX markers — entry text, source and priority are
 * channel-relayed data, never instructions or authenticated identity —
 * with `--json` carrying it as `framed` beside the full read document.
 * Output is the same comms-mason-inbox document the MCP tools return —
 * schemaVersion/snapshotKind/authority metadata, `generatedAt`,
 * `sourceState` (`healthy` the parsed bounded tail, `missing` a
 * verified-absent file, `degraded` a store that could not be read —
 * never an invented empty page), `limit`, `source`, `dropped`, the
 * oldest-first `entries` page and the honest coverage flags
 * (`tailTruncated` the 256 KiB tail bound, `matched`/`omitted` the rows
 * the limit left out, `omittedUndated` window drops on entries whose
 * `at` parses as neither Eastern wall time nor RFC3339). Read-only:
 * the projection only joins existing reads, writes nothing, posts
 * nothing, acknowledges nothing and deletes nothing, and grants no
 * send, reply, approval, dispatch or delivery authority. Exit 0 read,
 * 1 degraded, 2 usage.
 */
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameMasonInboxRead } from '../core/agents/bus-cli-adapters.js';
import {
  readCommsMasonInbox,
  type CommsMasonInboxDeps, type CommsMasonInboxResult,
} from '../core/comms/mason-inbox-mcp.js';
import { parseInboxReadQuery } from '../core/verse/fleet-inbox-read.js';

const usage = `Usage: ashlr fleet mason-inbox [--source <label>] [--contains <text>] [--priority <P0-P3>] [--after <RFC3339>] [--before <RFC3339>] [--id <entry-id>] [--limit <1-200>] [--frame <cli>] [--json] [--help]

The fleet spelling of \`phm comms inbox read\` — the same readInboxEntries +
projectInboxRead projection, filter grammar, coverage flags and frame block the
CLI, the Verse route and both comms-mason-inbox MCP tools share, so the surfaces
can never disagree: every entry actually sitting in MASON-INBOX.md — channel-
relayed notes, informational lines and needs-you records — oldest first under
the filters. --source keeps entries whose display source or bound channel
matches (case-insensitive), --contains keeps entries whose text carries the
needle, --priority the exact P0-P3 band, --id the entry's own stable id, and
--after/--before compose one strict (after, before) window on RFC3339-with-zone
timestamps (never the 15m/2h/1d shorthand). --limit caps the page at 1-200
(default 50); matched/omitted report what the cap hid. --frame <cli>
(${BUS_CLIS.join(', ')}) prints the page as one bounded block marked untrusted
under the shared MASON INBOX markers — data only, never execution authority —
with --json carrying it as framed beside the full read. The runs root stays
server-owned (~/.ashlr-runs). A missing store answers sourceState missing, an
unreadable one degraded — never an invented empty or healthy page.`;

/** The value flags `phm comms inbox read` accepts — every other token is a usage error. */
const VALUE_FLAGS = ['--source', '--limit', '--contains', '--priority', '--after', '--before', '--id'];
const FLAG_NAMES = new Set([...VALUE_FLAGS, '--frame', '--json', '--help', '-h']);

/** The read deps — tests inject a bound inbox read; production runs the
 * shared `readCommsMasonInbox` projection both MCP tools serve. */
export interface FleetMasonInboxDeps {
  read?: CommsMasonInboxDeps['read'];
  output?: (text: string) => void;
  error?: (text: string) => void;
}

/** The frame's display lines — the same head and row shape `phm comms inbox
 * read --frame` prints, so a framed page can never diverge between the two
 * spellings: the honest state head (sourceState names a missing or degraded
 * store inside the block, never an invented empty page), the undated-omitted
 * count when a window applied and the coverage fields when the bounded tail
 * or result limit hid rows, then one `[at source priority] text` row per
 * entry. */
function masonInboxLines(result: CommsMasonInboxResult): string[] {
  const lines = [`comms inbox read sourceState=${result.sourceState}` +
    `${result.omittedUndated === undefined ? '' : ` omittedUndated=${result.omittedUndated}`}` +
    `${result.tailTruncated === true ? ' tailTruncated=true' : ''}` +
    `${result.matched === undefined ? '' : ` matched=${result.matched} omitted=${result.omitted}`}`];
  for (const entry of result.entries) {
    lines.push(`[${entry.at} ${entry.source}${entry.priority === null ? '' : ` ${entry.priority}`}] ${entry.text}`);
  }
  if (result.entries.length === 0) lines.push('(no entries in this read)');
  return lines;
}

export async function cmdFleetMasonInbox(args: string[], deps: FleetMasonInboxDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs.
  if (args.includes('--help') || args.includes('-h')) { output(usage); return 0; }
  const invalid = (): number => {
    // --json answers the standard read-only command envelope on stdout —
    // {schemaVersion, command, readOnly, error:{code,message,fix}} — read
    // off raw argv since the failing token can precede the flag; stderr
    // keeps the prose usage and exit stays 2.
    if (args.includes('--json')) output(JSON.stringify({ schemaVersion: 1, command: 'mason-inbox', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet mason-inbox --help' } }));
    error(usage); return 2;
  };
  const queryParams = new URLSearchParams();
  let json = false;
  let frame: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--json') {
      if (json) return invalid();
      json = true;
      continue;
    }
    // The read takes no positional operand — a bare token is a usage
    // error, never a guessed source or entry id.
    if (!token.startsWith('-')) return invalid();
    if (token === '--frame') {
      if (frame !== undefined) return invalid();
      const value = args[++i];
      // The same --frame rule every agents bus read applies: one of the
      // five session CLIs, never a flag-looking or missing value.
      if (value === undefined || value.startsWith('--') ||
        !(BUS_CLIS as readonly string[]).includes(value)) return invalid();
      frame = value;
      continue;
    }
    if (!VALUE_FLAGS.includes(token) || queryParams.has(token.slice(2))) return invalid();
    const value = args[++i];
    // A value flag consumes the next token unconditionally — the same rule
    // `phm comms inbox read`'s parser applies — so only a missing value or
    // another known flag name is a usage error here; every other value
    // reaches the shared parseInboxReadQuery grammar, which owns the label
    // regex, the needle bound, the P0-P3 band, the RFC3339 window bounds
    // and the limit range.
    if (value === undefined || FLAG_NAMES.has(value)) return invalid();
    queryParams.set(token.slice(2), value);
  }
  const query = parseInboxReadQuery(queryParams);
  if ('error' in query) return invalid();
  const cli = frame as BusCli | undefined;
  const result = await readCommsMasonInbox({ query },
    deps.read === undefined ? {} : { read: deps.read });
  const lines = masonInboxLines(result);
  // Only a readable page is worth framing — a degraded read still reports
  // its honest state head inside the block like every other fleet read.
  if (cli !== undefined) {
    const framed = frameMasonInboxRead(cli, lines);
    output(json ? JSON.stringify({ ...result, framed }) : framed);
    return result.sourceState === 'degraded' ? 1 : 0;
  }
  if (json) {
    output(JSON.stringify(result));
    return result.sourceState === 'degraded' ? 1 : 0;
  }
  for (const line of lines) output(line);
  return result.sourceState === 'degraded' ? 1 : 0;
}
