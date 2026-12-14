import { readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { parseReadyTsv } from '../core/fleet/lane-console.js';
import { queueShape } from '../core/fleet/queue-shape.js';
import { readLaneTargets } from '../core/fleet/runs-lane-targets.js';
import { runsRoot } from '../core/metrics/loop-collect.js';
export { queueShape };
export type { QueueShapeLane, QueueShapeReport, QueueShapeRepo } from '../core/fleet/queue-shape.js';

const MAX_BYTES = 4 * 1024 * 1024;
/** router-queue.md is append-mostly Markdown history; same 32 MiB bound the other market readers use. */
const ROUTER_QUEUE_MAX_BYTES = 32 * 1024 * 1024;
const usage = 'Usage: phm fleet queue-shape [--queue-dir <abs>] [--factor <n>] [--json]\nPer-lane ready-queue depth against slot targets, the repos filling it, and how old each lane\'s oldest READY row is (from its at timestamp; rows without one are counted, not aged). READY rows the work market leaves lane-open (no lane hint) are reported as open supply — any capable lane may claim them — never as a lane\'s depth. Reads <queue-dir>/ready.tsv plus the queue\'s slots.json lane targets (default <ASHLR_RUNS_DIR or ~/.ashlr-runs>/queue). A lane is OVER-DEEP when ready > factor x target (default 3) or the target is 0 with ready rows. Read-only: no writes, no child processes, no network.';

export async function cmdFleetQueueShape(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  let queueDir: string | undefined, factor: number | undefined, json = false;
  // --json can sit after the flag that fails, so the usage refusal reads it
  // off raw argv — the same rule fleet supply's work mode follows. A usage
  // refusal is not queue evidence, so it answers with the report envelope
  // rather than fabricating a degraded queue reading.
  const usageFail = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: 'fleet.queue-shape.v1', readOnly: true, error: usage.split('\n')[0] }));
    console.error(usage);
    return 2;
  };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json' && !json) json = true;
    else if (args[i] === '--queue-dir' && !queueDir && args[i + 1] && isAbsolute(args[i + 1]!)) queueDir = args[++i];
    else if (args[i] === '--factor' && factor === undefined && args[i + 1] && !args[i + 1]!.startsWith('-')) {
      factor = Number(args[++i]);
      if (!Number.isFinite(factor) || factor <= 0) return usageFail();
    } else return usageFail();
  }
  const dir = queueDir ?? join(runsRoot(), 'queue');
  let text: string;
  let routerQueue: string | null = null;
  try {
    const path = join(dir, 'ready.tsv');
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_BYTES) throw new Error('not a readable ready.tsv');
    text = await readFile(path, 'utf8');
    try {
      const router = await stat(join(dir, 'router-queue.md'));
      if (router.isFile() && router.size <= ROUTER_QUEUE_MAX_BYTES) routerQueue = await readFile(join(dir, 'router-queue.md'), 'utf8');
    } catch { /* absent or unreadable envelopes leave the lane column */ }
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    if (json) {
      // --json always answers with the report shape: an absent ready.tsv is a
      // missing source (exit 0), anything else unreadable is degraded (exit 1).
      console.log(JSON.stringify(queueShape([], [], { sourceState: missing ? 'missing' : 'degraded' })));
      if (!missing) console.error('queue: unreadable (ready.tsv)');
      return missing ? 0 : 1;
    }
    if (missing) { console.log('queue: missing (ready.tsv)'); return 0; }
    console.error('queue: unreadable (ready.tsv)');
    return 1;
  }
  const parsed = parseReadyTsv(text, routerQueue);
  const targets = await readLaneTargets({ runsDir: dirname(dir) });
  const report = queueShape(
    parsed.rows,
    targets.lanes.map(row => ({ lane: row.lane, target: row.target, held: row.held })),
    { ...(factor === undefined ? {} : { overDeepFactor: factor }), ...(parsed.truncated ? { sourceState: 'degraded' as const } : {}), now: Date.now() },
    parsed.unhintedRows,
  );
  if (json) { console.log(JSON.stringify(report)); return 0; }
  if (report.lanes.length === 0 && report.openReady === 0) console.log('queue: empty (no lanes)');
  for (const lane of report.lanes) {
    const depth = lane.target === null ? 'no target' : `target ${lane.target}${lane.ratio === null ? '' : ` (${lane.ratio.toFixed(1)}x)`}`;
    const flags = `${lane.overDeep ? '  OVER-DEEP' : ''}${lane.held ? ' HELD' : ''}`;
    const top = lane.topRepos.length === 0 ? '' : `  top: ${lane.topRepos.map(r => `${r.repo} ${Math.round(r.share * 100)}%`).join(', ')}`;
    const oldest = lane.oldestReadyAgeSeconds === null ? '' : `  oldest ready ${formatAge(lane.oldestReadyAgeSeconds)}`;
    console.log(`${lane.lane}  ready ${lane.ready} / ${depth}${oldest}${flags}${top}`);
  }
  if (report.openReady > 0) {
    const top = report.openRepos.length === 0 ? '' : `  top: ${report.openRepos.map(r => `${r.repo} ${Math.round(r.share * 100)}%`).join(', ')}`;
    console.log(`open  ready ${report.openReady}  lane-open, any capable lane may claim${top}`);
  }
  return 0;
}

/** Plain-words age: 45s, 12m, 3h, 2d. */
function formatAge(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}
