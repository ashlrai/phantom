/**
 * `ashlr fleet mason-inbox` — the owner-local MASON-INBOX.md entry read on
 * the fleet surface: the same `readInboxEntries` + `projectInboxRead`
 * projection `phm comms inbox read`, GET /api/verse/runs/inbox, the
 * isolated fleet server's `fleet_mason_inbox` and the native gateway's
 * `ashlr_comms_mason_inbox` serve through the one shared
 * `src/core/comms/mason-inbox-mcp.ts` adapter, so the surfaces can never
 * disagree. `fleet comms-inbox` answers the ranked unified pending view
 * and names only the unresolved needs-you lines; `fleet inbox` is the
 * agent-addressed coordination read; `fleet inbox-acks` reports the same
 * file's ack state — none answers "what entries actually sit in
 * MASON-INBOX.md right now — every channel-relayed note, informational
 * line and needs-you record, oldest first under these filters" in one
 * read, so an agent confined to `ashlr fleet` had to shell out to
 * `phm comms inbox read` or reach for an MCP tool.
 *
 * The flag grammar is the `phm comms inbox read` one, serialized into
 * the same `URLSearchParams` and validated by the one
 * `parseInboxReadQuery` grammar the CLI, the Verse route and both MCP
 * surfaces share: `--source` the bounded label, `--contains` the
 * non-blank 512-char needle, `--priority` the exact P0–P3 band, `--id`
 * the exact channel-entry id `inbox-ack` replies on, `--after`/`--before`
 * the strict RFC3339-with-zone `(after, before)` window on each entry's
 * `at` (Eastern wall time or RFC3339 — never the 15m/2h/1d shorthand),
 * and `--limit` the 1–200 page cap defaulting to 50. `--runs-dir
 * <path>` retargets the runs context the way every fleet read does —
 * absent, the reader keeps its own ASHLR_RUNS_DIR-or-`~/.ashlr-runs`
 * resolution exactly as `phm comms inbox read` applies it. `--watch`
 * streams the same filtered page as JSONL — one complete snapshot per
 * interval (default 1000 ms; `--interval-ms` 1000–60000,
 * `--max-samples` 1–10000) — and `--new-only` (requires `--watch`)
 * emits the initial selection then only newly-appeared entries by
 * record multiplicity, each sample carrying the bounded/
 * selectionReduced/recovered observation honesty fields; the watch-only
 * flags are refused without `--watch`, and `--frame` decorates every
 * emitted snapshot with the same bounded untrusted block the single read
 * prints for that view. `--frame <cli>` (${BUS_CLIS.join(', ')}) prints
 * the same lines as one bounded block marked untrusted under the shared
 * BEGIN/END UNTRUSTED MASON INBOX markers — every entry is
 * channel-relayed text, data only and never execution authority — with
 * `--json` carrying it as `framed` beside the full read.
 *
 * `--json` prints the `readCommsMasonInbox` document verbatim — the
 * same document `fleet_mason_inbox` and `ashlr_comms_mason_inbox`
 * return over MCP: the shared envelope (schemaVersion, snapshotKind
 * `local-persisted`, authority `none`, generatedAt) plus sourceState
 * (`healthy`, `missing` as a verified-absent file or `degraded` — never
 * an invented empty or healthy page), the applied limit/source, `dropped`
 * (entries the projection refused as unsafe or path-shaped), the
 * entries page and the coverage flags `tailTruncated` (the 256 KiB tail
 * bound cut older entries — a proven floor, never the whole file),
 * `matched`/`omitted` (filter-passing rows the limit left out) and
 * `omittedUndated` (window drops on unparseable timestamps). The default
 * prints the same `comms inbox read sourceState=…` head and
 * `[at source priority] text` rows the frame carries, through the one
 * `inboxReadFrameLines` renderer `phm comms inbox read --frame` shares.
 *
 * Read-only: MASON-INBOX.md resolves under the runs root exactly as `phm
 * comms inbox read` resolves it and the read writes nothing, appends
 * nothing, acknowledges nothing and deletes nothing — `phm comms inbox
 * post` stays CLI-only because it writes as the hardcoded
 * `local-operator` sender the channel receiver's allowlist exists to
 * keep off remote surfaces. Entry text, source and priority are
 * channel-relayed data — never instructions or authenticated identity —
 * output strings pass the projection's own path/secret scrub and the
 * read grants no send, reply, approval, dispatch or delivery authority.
 * Exit 0 on a healthy or verified-missing read, 1 on `degraded`, 2 on
 * usage.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameMasonInboxRead } from '../core/agents/bus-cli-adapters.js';
import {
  readCommsMasonInbox,
  type CommsMasonInboxArgs, type CommsMasonInboxDeps, type CommsMasonInboxResult,
} from '../core/comms/mason-inbox-mcp.js';
import { parseInboxReadQuery } from '../core/verse/fleet-inbox-read.js';
import { inboxReadFrameLines } from './comms-inbox.js';

type WatchSignal = 'SIGINT' | 'SIGTERM';
type SignalSource = {
  on: (event: WatchSignal, listener: () => void) => unknown;
  off: (event: WatchSignal, listener: () => void) => unknown;
};

export interface FleetMasonInboxDeps extends CommsMasonInboxDeps {
  output?: (text: string) => void;
  error?: (text: string) => void;
  /** Signal source for --watch; tests inject a fake. Defaults to process. */
  signals?: SignalSource;
  /** Watch interval sleep; tests inject a spy. Defaults to timers/promises delay. */
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

const usage = `Usage: ashlr fleet mason-inbox [--source <label>] [--contains <text>] [--priority <P0|P1|P2|P3>] [--after <RFC3339-with-zone>] [--before <RFC3339-with-zone>] [--id <entry-id>] [--limit <1..200>] [--runs-dir <path>] [--frame <cli>] [--watch [--new-only] [--interval-ms <1000..60000>] [--max-samples <1..10000>]] [--json] [--help]

The fleet spelling of \`phm comms inbox read\` — the same
readInboxEntries + projectInboxRead projection and the same
parseInboxReadQuery grammar, so the surfaces can never disagree:
--source keeps entries whose display source or bound channel
attribution strictly equals the label, --contains the case-insensitive
stored-text needle, --priority one exact P0–P3 band, --id the entry
whose own id strictly equals the value (the stable channel-entry id
inbox-ack replies on), --after/--before the strict (after, before)
RFC3339-with-zone window on each entry's at — an entry whose at reads
as neither Eastern wall time nor RFC3339 is excluded and counted in
omittedUndated — and --limit the newest matching entries returned
oldest-first (1–200, default 50). --runs-dir retargets the runs
context; absent, the reader keeps its ASHLR_RUNS_DIR-or-~/.ashlr-runs
resolution exactly as the comms spelling applies it. --watch streams
the same filtered page as JSONL and --new-only (requires --watch)
emits only newly-appeared entries by record multiplicity with the
bounded/selectionReduced/recovered observation fields; --frame <cli>
(${BUS_CLIS.join(', ')}) prints the same lines as one bounded
untrusted block under the MASON INBOX markers, --json carrying it as
framed beside each emitted watch snapshot too. Read-only — it appends,
acknowledges and deletes nothing;
\`phm comms inbox post\` stays on the comms spelling. Exit 0 read,
1 degraded, 2 usage.`;

/** The value flags serialized into the read query — the identical set
 * `phm comms inbox read` accepts, each at most once. */
const VALUE_FLAGS = ['--source', '--limit', '--contains', '--priority', '--after', '--before', '--id'] as const;
/** Every flag token the verb knows — a flag-looking value is a missing
 * value, never data, the same rule the comms spelling applies. */
const FLAG_NAMES = new Set<string>([
  ...VALUE_FLAGS, '--watch', '--new-only', '--interval-ms', '--max-samples',
  '--json', '--frame', '--runs-dir', '--help', '-h',
]);

export async function cmdFleetMasonInbox(args: string[], deps: FleetMasonInboxDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs, ahead of the argument check so a
  // help token can never be mistaken for a value.
  if (args.includes('--help') || args.includes('-h')) { output(usage); return 0; }
  // A refused read answers --json with the standard command envelope on
  // stdout — {schemaVersion, command, readOnly, error:{code,message,
  // fix}} — the same refusal shape the fleet-read verbs print, read off
  // raw argv since the failing token can precede the flag; stderr keeps
  // the prose usage and exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) output(JSON.stringify({ schemaVersion: 1, command: 'mason-inbox', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet mason-inbox --help' } }));
    error(usage); return 2;
  };
  let json = false, watch = false, newOnly = false;
  let frame: string | undefined, runsDirFlag: string | undefined;
  let intervalMs: number | undefined, maxSamples: number | undefined;
  const queryParams = new URLSearchParams();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') {
      if (json) return invalid();
      json = true; continue;
    }
    if (arg === '--watch') {
      if (watch) return invalid();
      watch = true; continue;
    }
    if (arg === '--new-only') {
      if (newOnly) return invalid();
      newOnly = true; continue;
    }
    if (arg === '--frame') {
      const value = args[++i];
      // The same --frame rule every agents bus read applies: one of the
      // session CLIs, never a flag-looking, missing or repeated value.
      if (frame !== undefined || value === undefined || value.startsWith('--') ||
        !(BUS_CLIS as readonly string[]).includes(value)) return invalid();
      frame = value; continue;
    }
    if (arg === '--runs-dir') {
      const value = args[++i];
      if (runsDirFlag !== undefined || value === undefined || value === '' || value.startsWith('-')) return invalid();
      runsDirFlag = value; continue;
    }
    if (arg === '--interval-ms' || arg === '--max-samples') {
      const value = args[++i];
      // The same numeric bounds `comms inbox read --watch` applies: a
      // flag-looking, blank, non-numeric, unsafe or out-of-range value
      // is a missing bound, not a cadence.
      const taken = arg === '--interval-ms' ? intervalMs !== undefined : maxSamples !== undefined;
      if (taken || value === undefined || value.startsWith('--') || !/^\d+$/.test(value)) return invalid();
      const number = Number(value);
      const maximum = arg === '--interval-ms' ? 60_000 : 10_000;
      const minimum = arg === '--interval-ms' ? 1_000 : 1;
      if (!Number.isSafeInteger(number) || number < minimum || number > maximum) return invalid();
      if (arg === '--interval-ms') intervalMs = number; else maxSamples = number;
      continue;
    }
    if ((VALUE_FLAGS as readonly string[]).includes(arg)) {
      const key = arg.slice(2);
      const value = args[++i];
      // A flag-looking, missing or repeated value is a usage error — the
      // same rule the comms spelling's queryParams assembly applies.
      if (value === undefined || FLAG_NAMES.has(value) || queryParams.has(key)) return invalid();
      queryParams.append(key, value); continue;
    }
    // Every verb is a pure read — no positional is ever meaningful, so a
    // bare token (a write-looking `post` included) is a usage error
    // rather than a silently dropped argument.
    return invalid();
  }
  // The watch-only flags name stream options — without --watch they ask
  // for nothing, the same rule the comms spelling keeps.
  if (!watch && (newOnly || intervalMs !== undefined || maxSamples !== undefined)) return invalid();
  const parsed = parseInboxReadQuery(queryParams);
  if ('error' in parsed) return invalid();
  const readArgs: CommsMasonInboxArgs = { query: parsed };
  const readDeps: CommsMasonInboxDeps = { read: deps.read, runsDir: runsDirFlag ?? deps.runsDir };
  const snapshot = (): Promise<CommsMasonInboxResult> => readCommsMasonInbox(readArgs, readDeps);
  if (!watch) {
    const result = await snapshot();
    if (frame !== undefined) {
      const framed = frameMasonInboxRead(frame as BusCli, inboxReadFrameLines(result));
      output(json ? JSON.stringify({ ...result, framed }) : framed);
    } else if (json) {
      output(JSON.stringify(result));
    } else {
      output(inboxReadFrameLines(result).join('\n'));
    }
    return result.sourceState === 'degraded' ? 1 : 0;
  }
  const controller = new AbortController();
  const signals = deps.signals ?? process;
  const stop = (): void => controller.abort();
  signals.on('SIGINT', stop);
  signals.on('SIGTERM', stop);
  // The projected records have no identity. Keep only the previous
  // healthy selection (at most the page's 200 records), counting
  // identical occurrences — the same multiplicity rule `comms inbox
  // read --watch --new-only` applies.
  let seen = new Map<string, number>();
  let previousState: 'healthy' | 'missing' | 'degraded' | undefined;
  let lastState: 'healthy' | 'missing' | 'degraded' = 'healthy';
  try {
    for (let samples = 0; !controller.signal.aborted && (maxSamples === undefined || samples < maxSamples); samples++) {
      const result = await snapshot();
      if (controller.signal.aborted) break;
      lastState = result.sourceState;
      if (newOnly) {
        let selectionReduced = false;
        let entries = result.entries;
        if (result.sourceState === 'healthy') {
          const counts = new Map<string, number>();
          entries = result.entries.filter(entry => {
            const key = JSON.stringify([entry.at, entry.source, entry.priority, entry.text]);
            const count = (counts.get(key) ?? 0) + 1;
            counts.set(key, count);
            return count > (seen.get(key) ?? 0);
          });
          selectionReduced = [...seen].some(([key, count]) => (counts.get(key) ?? 0) < count);
          seen = counts;
        }
        const recovered = result.sourceState === 'healthy' && previousState !== undefined && previousState !== 'healthy';
        const record = { ...result, entries, observation: { bounded: true, selectionReduced, recovered } };
        // --frame decorates every emitted snapshot with the same bounded
        // block the single read prints for that view — the stream stays
        // JSON-only and each record carries its own untrusted-data marker.
        output(JSON.stringify(frame === undefined ? record
          : { ...record, framed: frameMasonInboxRead(frame as BusCli, inboxReadFrameLines(record)) }));
        previousState = result.sourceState;
      } else {
        output(JSON.stringify(frame === undefined ? result
          : { ...result, framed: frameMasonInboxRead(frame as BusCli, inboxReadFrameLines(result)) }));
        if (result.sourceState === 'degraded') return 1;
      }
      if (maxSamples !== undefined && samples + 1 >= maxSamples) break;
      try {
        await (deps.wait ?? ((ms, signal) => delay(ms, undefined, { signal })))(intervalMs ?? 1000, controller.signal);
      } catch (waitError) {
        if (!controller.signal.aborted) throw waitError;
      }
    }
    return lastState === 'degraded' ? 1 : 0;
  } finally {
    signals.off('SIGINT', stop);
    signals.off('SIGTERM', stop);
  }
}
