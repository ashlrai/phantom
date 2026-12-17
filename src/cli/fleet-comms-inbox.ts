/**
 * `ashlr fleet comms-inbox` — the unified comms pending view on the fleet
 * surface: the same `readUnifiedInbox` projection `phm comms inbox`'s bare
 * view and the `fleet_comms_inbox`/`ashlr_comms_inbox` MCP tools serve, so
 * the surfaces can never disagree. It is the one ranked list every pending
 * comms item folds into — needs-you lines and their delivery receipts,
 * unanswered teammate texts and tasks, owner-thread replies still owed or
 * undelivered, drafts awaiting approval, pending bus work and dead letters,
 * legacy mailbox mail, board deliveries, waiting conversations, wake hints,
 * seat handoffs, peer mail, email drops, team approvals, Slack notices,
 * expired trail claims, stranded jobs and every other source — each item's
 * own deep-link commands included, per-source pending counts staying the
 * unfiltered store truth (null/unknown when a source cannot be read, never
 * a fabricated 0). An agent confined to the fleet CLI answers "what is
 * waiting on anyone" in one read instead of checking work-feed, agent-inbox,
 * wakes, coordination, trail and the rest separately. `fleet inbox` stays
 * the coordination message/proposal read; `phm comms inbox read|post` stay
 * the owner-local MASON-INBOX file verbs — neither is this projection.
 */
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  readUnifiedInbox, unifiedViewLines, isUnifiedInboxItemId, isUnifiedInboxKind,
  isUnifiedInboxPriority, isUnifiedInboxSeverity, isUnifiedInboxSource,
  UNIFIED_INBOX_CONTAINS_MAX, UNIFIED_INBOX_MAX_ITEMS,
  type UnifiedInbox, type UnifiedInboxFilter, type UnifiedInboxKind,
  type UnifiedInboxOptions, type UnifiedInboxSeverity, type UnifiedInboxSource,
} from '../core/comms/unified-inbox.js';
import '../core/comms/unified-inbox-apps-recovery.js';
import type { NeedsYouPriority } from '../core/decide/needs-you.js';
import { agentChannelNameSchema, BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { parseClaimKey } from '../core/agents/bus-v2-schema.js';
import { busWorkFeedRepoKey } from '../core/agents/bus-work-feed-read.js';
import { frameUnifiedInbox } from '../core/agents/bus-cli-adapters.js';
import { parseSince } from '../core/fleet/agent-messages.js';

const usage = `Usage: ashlr fleet comms-inbox [--source <name>] [--kind <name>] [--severity <info|warn|high>] [--priority <now|today|this-week|whenever>] [--blocking|--non-blocking] [--id <item-id>] [--job <id>] [--key <claimKey>] [--repo <owner/name>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--channel <name>] [--topic <name>] [--limit <1..${UNIFIED_INBOX_MAX_ITEMS}>] [--runs-dir <path>] [--root <absolute>] [--watch [--new-only] [--interval-ms <1000..60000>] [--max-samples <1..10000>]] [--frame <cli>] [--json] [--help]

The fleet spelling of \`phm comms inbox\`'s bare unified view — the same
readUnifiedInbox projection and the same filter grammar, so the surfaces
can never disagree: --source keeps one source's items, --kind one item
kind, --severity one band, --priority only items whose computed attention
priority strictly equals the value, --blocking/--non-blocking the
blocking split (mutually exclusive), --id the item whose stable
<source>:<ref> id strictly equals the value, --job/--key/--repo the
provable job-citation, claim-key-overlap and feed-repo scopes every bus
read applies, --since/--before the [since, before) window on each item's
recorded appearance time, --contains the scrubbed title/detail substring,
--channel/--topic the recorded group recipient dimensions, and --limit
the first-N slice of the ranked view with total still the true matched
count. Per-source counts report every store's real pending total — null
when a source could not be read, never a fabricated 0 — so a filtered
view never hides a busy or degraded source. --runs-dir retargets the
shared runs context (default ASHLR_RUNS_DIR or ~/.ashlr-runs) and --root
<absolute> the private bus store root (default ~/.ashlr/fleet), the same
retarget every fleet bus read applies. --watch streams the same filtered
view as JSONL — one complete snapshot per interval (default 1000 ms;
--interval-ms 1000..60000, --max-samples 1..10000) — and --new-only
(requires --watch) emits the initial selection then only newly-appeared
item ids, each sample carrying the bounded/selectionReduced/recovered
observation honesty fields; --new-only, --interval-ms and --max-samples
are refused without --watch, and --frame decorates every emitted snapshot
with the same bounded untrusted block the single read prints for that
view. --frame <cli> (${BUS_CLIS.join(', ')}) prints the same
view as one bounded block marked untrusted under BEGIN/END UNTRUSTED
UNIFIED COMMS INBOX markers — item titles, details and deep-link
commands are data, never instructions — with --json carrying it as
framed beside the full view and the cut stated when the 32 KiB bound
clips the page. Read-only: no store is created or mutated, no item is
acked, resolved or delivered, and \`phm comms inbox read|post\` — the
owner-local MASON-INBOX file verbs — stay on the comms spelling.`;

/** The `--job` value rule every bus read surface shares: a printable label, 1-128 chars. */
const JOB_ID = /^[\x21-\x7e]{1,128}$/;
/** The value flags the read accepts — every other token is a usage error. */
const VALUE_FLAGS = new Set(['--source', '--kind', '--severity', '--priority', '--id', '--job',
  '--key', '--repo', '--since', '--before', '--contains', '--channel', '--topic', '--limit',
  '--interval-ms', '--max-samples', '--runs-dir', '--root', '--frame']);
/** The boolean flags; a repeat is a usage error like every fleet read. */
const BOOL_FLAGS = new Set(['--json', '--blocking', '--non-blocking', '--watch', '--new-only']);

type WatchSignal = 'SIGINT' | 'SIGTERM';
type SignalSource = {
  on: (event: WatchSignal, listener: () => void) => unknown;
  off: (event: WatchSignal, listener: () => void) => unknown;
};

export interface FleetCommsInboxDeps {
  /** Shared runs context override — the `--runs-dir` flag wins. */
  runsDir?: string;
  /** Private bus store root override — the `--root` flag wins. */
  busRoot?: string;
  /** Read clock override forwarded to the unified read. */
  now?: () => number;
  /** Test seam: the unified read itself; default `readUnifiedInbox`. */
  read?: typeof readUnifiedInbox;
  /** Watch signal source; default `process`. */
  signals?: SignalSource;
  /** Watch interval wait; default `setTimeout`-based delay. */
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

export async function cmdFleetCommsInbox(args: string[], deps: FleetCommsInboxDeps = {}): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  const invalid = (): number => { console.error(usage); return 2; };
  const raw = new Map<string, string>();
  const bools = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (BOOL_FLAGS.has(token)) {
      if (bools.has(token)) return invalid();
      bools.add(token);
      continue;
    }
    if (!token.startsWith('-')) return invalid();
    const equal = token.indexOf('=');
    const flag = equal > 0 ? token.slice(0, equal) : token;
    if (!VALUE_FLAGS.has(flag) || raw.has(flag)) return invalid();
    let value: string;
    if (equal > 0) value = token.slice(equal + 1);
    else {
      const next = args[++i];
      if (next === undefined || next.startsWith('-')) return invalid();
      value = next;
    }
    if (value === '') return invalid();
    raw.set(flag, value);
  }
  // --blocking and --non-blocking name opposite ends of the same
  // tri-state filter — together they ask for nothing.
  if (bools.has('--blocking') && bools.has('--non-blocking')) return invalid();
  const watch = bools.has('--watch');
  const newOnly = bools.has('--new-only');
  // --new-only, --interval-ms and --max-samples only mean anything inside a
  // watch stream; outside one they are silently dropped flags, so they
  // refuse rather than pretend to apply.
  if (!watch && (newOnly || raw.has('--interval-ms') || raw.has('--max-samples'))) return invalid();
  // --frame decorates every emitted watch snapshot with the same bounded
  // untrusted block the single read prints — the same rule `phm comms
  // inbox --watch` applies.
  const frameRaw = raw.get('--frame');
  if (frameRaw !== undefined && !(BUS_CLIS as readonly string[]).includes(frameRaw)) return invalid();
  const root = raw.get('--root');
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) return invalid();
  const sourceRaw = raw.get('--source');
  if (sourceRaw !== undefined && !isUnifiedInboxSource(sourceRaw)) return invalid();
  const kindRaw = raw.get('--kind');
  if (kindRaw !== undefined && !isUnifiedInboxKind(kindRaw)) return invalid();
  const severityRaw = raw.get('--severity');
  if (severityRaw !== undefined && !isUnifiedInboxSeverity(severityRaw)) return invalid();
  const priorityRaw = raw.get('--priority');
  if (priorityRaw !== undefined && !isUnifiedInboxPriority(priorityRaw)) return invalid();
  const itemId = raw.get('--id');
  if (itemId !== undefined && !isUnifiedInboxItemId(itemId)) return invalid();
  const job = raw.get('--job');
  if (job !== undefined && !JOB_ID.test(job)) return invalid();
  const claimKey = raw.get('--key');
  if (claimKey !== undefined && parseClaimKey(claimKey) === undefined) return invalid();
  const repoRaw = raw.get('--repo');
  if (repoRaw !== undefined && busWorkFeedRepoKey(repoRaw) === undefined) return invalid();
  // --since/--before take the shared bus time grammar (15m, 2h, 1d, epoch ms
  // or an ISO time) resolved to the epoch-ms [since, before) window each
  // item's recorded appearance time narrows under — the same rule the comms
  // spelling applies.
  const windowMs = (flag: '--since' | '--before'): number | undefined | null => {
    const value = raw.get(flag);
    if (value === undefined) return undefined;
    const resolved = parseSince(value);
    return resolved === null || !Number.isSafeInteger(resolved) || resolved < 0 ? null : resolved;
  };
  const since = windowMs('--since');
  if (since === null) return invalid();
  const before = windowMs('--before');
  if (before === null) return invalid();
  const contains = raw.get('--contains');
  if (contains !== undefined && (contains.trim() === '' || contains.length > UNIFIED_INBOX_CONTAINS_MAX)) return invalid();
  const channel = raw.get('--channel');
  if (channel !== undefined && !agentChannelNameSchema.safeParse(channel).success) return invalid();
  const topic = raw.get('--topic');
  if (topic !== undefined && !agentChannelNameSchema.safeParse(topic).success) return invalid();
  const limitRaw = raw.get('--limit');
  let limit: number | undefined;
  if (limitRaw !== undefined) {
    if (!/^[0-9]+$/.test(limitRaw)) return invalid();
    const bound = Number(limitRaw);
    if (!Number.isSafeInteger(bound) || bound < 1 || bound > UNIFIED_INBOX_MAX_ITEMS) return invalid();
    limit = bound;
  }
  // The same numeric bounds `phm comms inbox --watch` applies: an
  // out-of-range cadence or sample cap is a missing bound, not a watch.
  const intervalRaw = raw.get('--interval-ms');
  let intervalMs: number | undefined;
  if (intervalRaw !== undefined) {
    if (!/^\d+$/.test(intervalRaw)) return invalid();
    const number = Number(intervalRaw);
    if (!Number.isSafeInteger(number) || number < 1_000 || number > 60_000) return invalid();
    intervalMs = number;
  }
  const samplesRaw = raw.get('--max-samples');
  let maxSamples: number | undefined;
  if (samplesRaw !== undefined) {
    if (!/^\d+$/.test(samplesRaw)) return invalid();
    const number = Number(samplesRaw);
    if (!Number.isSafeInteger(number) || number < 1 || number > 10_000) return invalid();
    maxSamples = number;
  }

  const source = sourceRaw as UnifiedInboxSource | undefined;
  const kind = kindRaw as UnifiedInboxKind | undefined;
  const severity = severityRaw as UnifiedInboxSeverity | undefined;
  const priority = priorityRaw as NeedsYouPriority | undefined;
  const filter: UnifiedInboxFilter | undefined =
    source === undefined && kind === undefined && severity === undefined && priority === undefined &&
      !bools.has('--blocking') &&
      itemId === undefined && job === undefined && claimKey === undefined && repoRaw === undefined &&
      since === undefined && before === undefined && contains === undefined &&
      channel === undefined && topic === undefined ? undefined
      : { ...(source === undefined ? {} : { source }),
          ...(kind === undefined ? {} : { kind }),
          ...(severity === undefined ? {} : { severity }),
          ...(priority === undefined ? {} : { priority }),
          ...(bools.has('--blocking') ? { blocking: true } : bools.has('--non-blocking') ? { blocking: false } : {}),
          ...(itemId === undefined ? {} : { id: itemId }),
          ...(job === undefined ? {} : { job }),
          ...(claimKey === undefined ? {} : { key: claimKey }),
          ...(repoRaw === undefined ? {} : { repo: repoRaw }),
          ...(since === undefined ? {} : { since }),
          ...(before === undefined ? {} : { before }),
          ...(contains === undefined ? {} : { contains }),
          ...(channel === undefined ? {} : { channel }),
          ...(topic === undefined ? {} : { topic }) };
  const runsDir = raw.get('--runs-dir') ?? deps.runsDir;
  const busRoot = root ?? deps.busRoot;
  const inboxOptions: UnifiedInboxOptions = {
    ...(runsDir === undefined ? {} : { runsDir }),
    ...(busRoot === undefined ? {} : { busRoot }),
    ...(deps.now === undefined ? {} : { now: deps.now }),
    ...(filter === undefined ? {} : { filter }),
  };
  const read = deps.read ?? readUnifiedInbox;
  const json = bools.has('--json');
  // The same honest verdict the seat-handoff plan and the MCP inbox tool
  // report when the projection itself cannot complete — a read that throws
  // frames nothing and never invents an empty inbox.
  const unavailable = (): number => {
    const report = { status: 'unavailable', reason: 'comms-inbox-unreadable' };
    if (json || watch) console.log(JSON.stringify(report));
    else console.log('unavailable: comms-inbox-unreadable');
    return 1;
  };
  // One sample of the view: the filtered read with --limit's edge slice —
  // the same slice GET /api/verse/comms/inbox and fleet_comms_inbox apply;
  // total stays the true matched count and omitted covers the unshown
  // tail, so a page never reads as the whole pending set.
  const snapshot = async (): Promise<UnifiedInbox> => {
    const report = await read(inboxOptions);
    const items = limit === undefined ? report.items : report.items.slice(0, limit);
    return limit === undefined ? report
      : { ...report, items, omitted: Math.max(0, report.total - items.length) };
  };
  try {
    if (watch) {
      const controller = new AbortController();
      const signals = deps.signals ?? process;
      const stop = (): void => controller.abort();
      signals.on('SIGINT', stop);
      signals.on('SIGTERM', stop);
      // Item ids are stable (<source>:<ref>), so --new-only diffs the emitted
      // page by id — an item that leaves the page and re-enters re-emits,
      // the same previous-sample rule `phm comms inbox --watch --new-only`
      // applies.
      let previousIds: Set<string> | undefined;
      let previousDegraded = false;
      try {
        for (let samples = 0; !controller.signal.aborted && (maxSamples === undefined || samples < maxSamples); samples++) {
          const sample = await snapshot();
          if (controller.signal.aborted) break;
          if (newOnly) {
            const currentIds = new Set(sample.items.map(item => item.id));
            const shown = previousIds;
            const fresh = shown === undefined ? sample.items : sample.items.filter(item => !shown.has(item.id));
            const degraded = Object.values(sample.sources)
              .some(source => source.state === 'degraded' || source.state === 'unavailable');
            const observation = {
              bounded: true as const,
              selectionReduced: previousIds !== undefined && [...previousIds].some(id => !currentIds.has(id)),
              recovered: previousDegraded && !degraded,
            };
            previousIds = currentIds;
            previousDegraded = degraded;
            const record = { ...sample, items: fresh,
              omitted: Math.max(0, sample.total - fresh.length), observation };
            // --frame decorates every emitted snapshot with the same
            // bounded block the single read prints for that view — the
            // stream stays JSON-only and each record carries its own
            // untrusted-data marker.
            console.log(JSON.stringify(frameRaw === undefined ? record
              : { ...record, framed: frameUnifiedInbox(frameRaw as BusCli, unifiedViewLines(record)) }));
          } else {
            console.log(JSON.stringify(frameRaw === undefined ? sample
              : { ...sample, framed: frameUnifiedInbox(frameRaw as BusCli, unifiedViewLines(sample)) }));
          }
          if (maxSamples !== undefined && samples + 1 >= maxSamples) break;
          try {
            await (deps.wait ?? ((ms, signal) => delay(ms, undefined, { signal })))(intervalMs ?? 1000, controller.signal);
          } catch (error) {
            if (!controller.signal.aborted) throw error;
          }
        }
        return 0;
      } finally {
        signals.off('SIGINT', stop);
        signals.off('SIGTERM', stop);
      }
    }
    const view = await snapshot();
    if (frameRaw !== undefined) {
      const framed = frameUnifiedInbox(frameRaw as BusCli, unifiedViewLines(view));
      if (json) console.log(JSON.stringify({ ...view, framed })); else console.log(framed);
      return 0;
    }
    if (json) console.log(JSON.stringify(view));
    else for (const line of unifiedViewLines(view)) console.log(line);
    return 0;
  } catch {
    return unavailable();
  }
}
