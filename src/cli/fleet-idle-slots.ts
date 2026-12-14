import { constants } from 'node:fs';
import { lstat, open, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { laneLaunchTarget } from '../core/fleet/lane-launch-target.js';
import { localTimestamp } from '../core/fleet/runs-parked-queue.js';

const usage = `Usage: phm fleet idle-slots [--hours N] [--json]
Per lane, over the last N hours (default 2) of dispatchd.log ticks: average running,
launch target (queue/slots.json target tightened by the controller's effective_target shed),
and idle slot-hours (launch target minus running, summed over tick gaps).
Gaps over 15 minutes are skipped as dispatcher downtime. dispatchd.log is read as a bounded
tail sized to the window; --json reports logTruncated/windowTruncated/coveredFrom when the
tail cannot reach the window start. ASHLR_RUNS_DIR overrides the root.
Exit 2 on bad flags or when dispatchd.log cannot be read; the failure names the
probed path — a fleet.idle-slots.v1 error envelope under --json, the same
sentence in text.`;
const MAX_GAP_MS = 15 * 60_000;

/**
 * dispatchd.log is append-only and never rotated, so an unbounded read grows with uptime.
 * The tail is sized to the window — a tick line is a few hundred bytes and 512 KiB/hour
 * leaves an order of magnitude of headroom for event lines — clamped so --hours cannot
 * force a multi-hundred-megabyte read. When the cap cuts into the window the report says
 * so (logTruncated/windowTruncated) instead of silently shortening it.
 */
export const IDLE_SLOTS_LOG_TAIL_MIN_BYTES = 4 * 1024 * 1024;
export const IDLE_SLOTS_LOG_TAIL_MAX_BYTES = 64 * 1024 * 1024;
export const IDLE_SLOTS_LOG_TAIL_BYTES_PER_HOUR = 512 * 1024;

export interface FleetIdleSlotsLane {
  lane: string;
  averageRunning: number | null;
  /** The launch target: queue/slots.json target tightened by the controller's effective_target shed. */
  target: number | null;
  idleSlotHours: number | null;
}
export interface FleetIdleSlots {
  schema: 'fleet.idle-slots.v1';
  hours: number;
  windowStart: string;
  windowEnd: string;
  ticks: number;
  skippedGaps: number;
  /** True when dispatchd.log exceeded the bounded tail read; older ticks were not read. */
  logTruncated: boolean;
  /** True when the retained tail cannot prove tick coverage back to windowStart. */
  windowTruncated: boolean;
  /** Earliest tick line retained in dispatchd.log (ISO), or null when none was read; may precede windowStart. */
  coveredFrom: string | null;
  lanes: FleetIdleSlotsLane[];
  totalIdleSlotHours: number | null;
}
export interface FleetIdleSlotsOptions {
  runsDir?: string;
  hours?: number;
  now?: number;
}

const round = (n: number) => Math.round(n * 100) / 100;

/** Bounded tail of a regular file (no symlink follow); null when absent or unreadable. */
async function readLogTail(path: string, maxBytes: number): Promise<{ text: string; truncated: boolean } | null> {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile()) return null;
    // Read one byte before the window: a '\n' proof byte means the window
    // opens on a line boundary and the first retained line is complete.
    const start = Math.max(0, info.size - maxBytes - 1);
    const bytes = Buffer.alloc(info.size - start);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, start);
    let text = bytes.subarray(0, bytesRead).toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') < 0 ? text.length : text.indexOf('\n') + 1);
    return { text, truncated: start > 0 };
  } catch { return null; } finally { await file?.close(); }
}

const nonNeg = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

function parseTargets(raw: unknown): Map<string, number> {
  const out = new Map<string, number>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const map = (raw as { lanes?: unknown }).lanes && typeof (raw as { lanes?: unknown }).lanes === 'object'
    ? (raw as { lanes: Record<string, unknown> }).lanes : raw as Record<string, unknown>;
  for (const [lane, row] of Object.entries(map)) {
    const fields = row && typeof row === 'object' ? row as { target?: unknown; effective_target?: unknown } : {};
    const target = nonNeg(fields.target);
    if (target === null) continue;
    // A lane the fleet controller shed below its configured target has no
    // phantom room: idle counts against the launch target dispatchd publishes,
    // the same reading fleet lane-idle, lane-starve and launchable use.
    out.set(lane, laneLaunchTarget(target, nonNeg(fields.effective_target)));
  }
  return out;
}

/** The runs root readFleetIdleSlots probes — opts.runsDir, then
 * ASHLR_RUNS_DIR, then ~/.ashlr-runs — resolved once so a failure message
 * names the exact dispatchd.log the read missed. */
function runsRoot(opts: FleetIdleSlotsOptions): string {
  return opts.runsDir ?? process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs');
}

/** Read-only: never writes files. Returns null when dispatchd.log is unreadable. */
export async function readFleetIdleSlots(opts: FleetIdleSlotsOptions = {}): Promise<FleetIdleSlots | null> {
  const root = runsRoot(opts);
  const hours = opts.hours ?? 2;
  const now = opts.now ?? Date.now();
  const since = now - hours * 3_600_000;
  const tailBytes = Math.min(IDLE_SLOTS_LOG_TAIL_MAX_BYTES,
    Math.max(IDLE_SLOTS_LOG_TAIL_MIN_BYTES, Math.ceil(hours * IDLE_SLOTS_LOG_TAIL_BYTES_PER_HOUR)));
  const log = await readLogTail(join(root, 'dispatchd.log'), tailBytes);
  if (!log) return null;
  let targets = new Map<string, number>();
  try { targets = parseTargets(JSON.parse(await readFile(join(root, 'queue', 'slots.json'), 'utf8'))); } catch { /* targets unknown */ }

  const ticks: { ms: number; run: Record<string, number> }[] = [];
  let earliestTickMs: number | null = null;
  for (const line of log.text.split(/\r?\n/)) {
    const m = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) tick run=(\{.*?\}) q=\d+ launched=\d+/.exec(line);
    if (!m) continue;
    const ms = localTimestamp(m[1]!).ms;
    if (!Number.isFinite(ms)) continue;
    if (earliestTickMs === null || ms < earliestTickMs) earliestTickMs = ms;
    if (ms < since || ms > now) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(m[2]!); } catch { continue; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const run: Record<string, number> = {};
    for (const [lane, n] of Object.entries(parsed)) if (typeof n === 'number' && Number.isFinite(n) && n >= 0) run[lane] = n;
    ticks.push({ ms, run });
  }
  ticks.sort((a, b) => a.ms - b.ms);

  const names = new Set([...targets.keys(), ...ticks.flatMap(t => Object.keys(t.run))]);
  const acc = new Map<string, { runMs: number; idleMs: number; ms: number }>();
  let skippedGaps = 0;
  for (let i = 0; i + 1 < ticks.length; i++) {
    const gap = ticks[i + 1]!.ms - ticks[i]!.ms;
    if (gap <= 0) continue;
    if (gap > MAX_GAP_MS) { skippedGaps++; continue; }
    for (const lane of names) {
      const running = ticks[i]!.run[lane] ?? 0;
      const a = acc.get(lane) ?? { runMs: 0, idleMs: 0, ms: 0 };
      a.runMs += running * gap; a.ms += gap;
      a.idleMs += Math.max(0, (targets.get(lane) ?? 0) - running) * gap;
      acc.set(lane, a);
    }
  }
  const lanes = [...names].sort().map((lane): FleetIdleSlotsLane => {
    const a = acc.get(lane);
    const target = targets.get(lane) ?? null;
    return { lane, target, averageRunning: a ? round(a.runMs / a.ms) : null,
      idleSlotHours: a && target !== null ? round(a.idleMs / 3_600_000) : null };
  });
  const known = lanes.filter(l => l.idleSlotHours !== null);
  const logTruncated = log.truncated;
  const windowTruncated = logTruncated && !(earliestTickMs !== null && earliestTickMs <= since);
  return { schema: 'fleet.idle-slots.v1', hours, windowStart: new Date(since).toISOString(), windowEnd: new Date(now).toISOString(),
    ticks: ticks.length, skippedGaps, logTruncated, windowTruncated,
    coveredFrom: earliestTickMs === null ? null : new Date(earliestTickMs).toISOString(),
    lanes, totalIdleSlotHours: known.length ? round(known.reduce((s, l) => s + l.idleSlotHours!, 0)) : null };
}

/**
 * Why dispatchd.log could not be read, for the failure sentence — the same
 * missing/unreadable split queueStatusFailureMessage draws for
 * queue/status.json: ENOENT/ENOTDIR means no dispatcher has written a log at
 * the probed path (the community first-run case), anything else means the
 * path resolves but the read was refused. Best-effort: the bounded read
 * already failed, so this stat only names which side of the split the path
 * sits on now.
 */
async function dispatchdLogFailure(path: string): Promise<'missing' | 'unreadable'> {
  try {
    await lstat(path);
    return 'unreadable';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable';
  }
}

/** The operator-facing sentence for a failed dispatchd.log read, naming the
 * exact path probed — the same wording family the queue/status.json reports
 * print, so the commands can never disagree about what "no fleet" means. */
function idleSlotsFailureMessage(path: string, failure: 'missing' | 'unreadable'): string {
  if (failure === 'missing') {
    return `No dispatchd.log at ${path}: this machine has no fleet dispatcher log. `
      + 'phm fleet idle-slots reads the local dispatcher\'s tick history — run it on a node running the fleet, or set ASHLR_RUNS_DIR to a runs root that has one.';
  }
  return `Cannot read dispatchd.log: ${path} exists but cannot be read.`;
}

export async function cmdFleetIdleSlots(args: string[], opts: FleetIdleSlotsOptions = {}): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  // A refused invocation answers --json with the same typed envelope the
  // dispatchd.log read failure below emits, so a parser never sees bare
  // usage text — the raw argv check catches --json even when it follows the
  // flag that broke parsing.
  const usageFail = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: 'fleet.idle-slots.v1', readOnly: true, error: usage.split('\n')[0] }));
    console.error(usage);
    return 2;
  };
  let hours = 2, json = false, seenHours = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json' && !json) { json = true; continue; }
    // --hours <n> and --hours=<n> spell the same flag — the = form the node,
    // org, nodes, pool, unfed and idle-lanes parsers already take.
    const inline = arg.startsWith('--hours=') ? arg.slice('--hours='.length) : undefined;
    const raw = inline ?? (arg === '--hours' ? args[i + 1] : undefined);
    if ((arg === '--hours' || inline !== undefined) && !seenHours &&
        raw !== undefined && /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw) && Number(raw) > 0) {
      hours = Number(raw); seenHours = true;
      if (inline === undefined) i++; // skip the separate value token
      continue;
    }
    return usageFail();
  }
  const report = await readFleetIdleSlots({ ...opts, hours });
  if (!report) {
    // The whole report is this one read, so its failure is classified and
    // answered the way every sibling lane report answers a missing
    // dispatcher read — the schema'd error envelope under --json, the same
    // sentence in text, on stdout, exit 2 — instead of the content-free
    // stderr line a first run dead-ends on.
    const logPath = join(runsRoot(opts), 'dispatchd.log');
    const error = idleSlotsFailureMessage(logPath, await dispatchdLogFailure(logPath));
    console.log(json ? JSON.stringify({ schema: 'fleet.idle-slots.v1', readOnly: true, error }) : error);
    return 2;
  }
  if (json) { console.log(JSON.stringify(report)); return 0; }
  const cell = (n: number | null) => n === null ? 'unknown' : String(n);
  const note = report.windowTruncated
    ? report.coveredFrom === null
      ? 'Note: dispatchd.log exceeded the read cap and the retained tail has no tick lines; coverage is unknown.'
      : `Note: dispatchd.log exceeded the read cap; tick coverage starts at ${report.coveredFrom}, inside the ${hours} hour window.`
    : null;
  console.log([`Idle slots over the last ${hours} hours (${report.ticks} ticks):`,
    ...report.lanes.map(l => `${l.lane}: average running ${cell(l.averageRunning)}, target ${cell(l.target)}, idle ${cell(l.idleSlotHours)} slot-hours`),
    `Total idle: ${cell(report.totalIdleSlotHours)} slot-hours`,
    ...(note ? [note] : [])].join('\n'));
  return 0;
}
