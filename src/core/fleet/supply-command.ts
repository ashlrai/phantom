import { join } from 'node:path';
import { defaultRunsDir } from './landed-closes-read.js';
import { readSource } from './runs-parked-queue.js';
import { planSupply, phantomCheckoutRoot, readIssues, readRoadmap, readTodos, type SupplyCandidate, type SupplySource } from './supply.js';

const usage = 'Usage: phm fleet supply --lane <lane> --n <1-100> [--json]';
// router-queue.md is append-mostly Markdown history; the same 32 MiB bound the
// unfed report and the queue order read it under — over it, dedupe cannot be
// verified and the queue reports unknown rather than suggesting queued work.
const ROUTER_QUEUE_MAX_BYTES = 32 * 1024 * 1024;

export interface SupplyWorkDeps {
  /** Runs root holding queue/router-queue.md. Default: ASHLR_RUNS_DIR, else ~/.ashlr-runs. */
  runsDir?: string;
  readIssues?: typeof readIssues;
  readRoadmap?: typeof readRoadmap;
  readTodos?: typeof readTodos;
  /** Resolves the phantom checkout containing the working directory; null outside one. Default: phantomCheckoutRoot(process.cwd()). */
  checkoutRoot?: (startDir: string) => Promise<string | null>;
}

export async function cmdFleetSupplyWork(args: string[], deps: SupplyWorkDeps = {}): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  let lane = '', n = 0, json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    // --flag=value spells the same flag as --flag value — the form the node,
    // org, nodes, pool and unfed parsers already take (fleet-unfed.ts). A
    // valued flag keeps its space form too, so mixed spellings in one
    // invocation parse identically.
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    if (name === '--json' && inline === undefined && !json) json = true;
    else if (name === '--lane' && !lane) lane = inline ?? args[++i] ?? '';
    else if (name === '--n' && !n) {
      const raw = inline ?? args[i + 1];
      if (raw === undefined || !/^[1-9]\d{0,2}$/.test(raw)) { console.error(usage); return 2; }
      n = Number(raw);
      if (inline === undefined) i++;
    }
    else { console.error(usage); return 2; }
  }
  // The lane id is the work market's: a leading letter, then letters, digits
  // and hyphens. Embedded digits are fine — planSupply emits those as
  // preferred_lane= because the queue's pool= tag cannot carry them; a leading
  // digit is no lane id at all and is refused here.
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(lane)) {
    console.error(`--lane must be a lane id (leading letter, then letters, digits and hyphens): ${usage}`);
    return 2;
  }
  if (n < 1 || n > 100) { console.error(usage); return 2; }
  const sources: Record<string, SupplySource> = {};
  const candidates: SupplyCandidate[] = [];
  // Every emitted line is stamped repo=phantom, so the checkout-local sources
  // may only read a phantom tree: the working directory can sit inside the
  // checkout at any depth, or inside a foreign repository entirely. Outside a
  // phantom checkout both report unknown — work borrowed from another project's
  // ROADMAP.md or src/ tree would be mislabeled repo=phantom.
  const checkout = await (deps.checkoutRoot ?? phantomCheckoutRoot)(process.cwd());
  const outside = () => Promise.reject<SupplyCandidate[]>(new Error('cwd is outside a phantom checkout'));
  const scans = await Promise.allSettled([
    (deps.readIssues ?? readIssues)(),
    checkout === null ? outside() : (deps.readRoadmap ?? readRoadmap)(checkout),
    checkout === null ? outside() : (deps.readTodos ?? readTodos)(checkout),
  ]);
  for (const [i, name] of ['issues', 'roadmap', 'todos'].entries()) {
    const scan = scans[i]!;
    sources[name] = scan.status === 'fulfilled' ? { status: 'ok', count: scan.value.length } : { status: 'unknown', count: null };
    if (scan.status === 'fulfilled') candidates.push(...scan.value);
  }
  const queuePath = join(deps.runsDir ?? defaultRunsDir(), 'queue', 'router-queue.md');
  const queueSource = await readSource(queuePath, ROUTER_QUEUE_MAX_BYTES, false);
  // 'missing' is a positive read — the file is absent, so the queue holds no
  // proposals and the dedupe set is verifiably empty (a first run emits its
  // candidates). 'degraded' means the file exists but cannot be read within
  // the bound, so dedupe cannot be verified and no lines are suggested.
  const queue = queueSource.state === 'healthy' ? queueSource.text
    : queueSource.state === 'missing' ? ''
    : null;
  sources.queue = { status: queue === null ? 'unknown' : 'ok', count: null };
  const lines = queue === null ? [] : planSupply(candidates, queue, lane, n);
  const report = { schema: 'fleet.supply-work.v1', requested: n, emitted: lines.length, gap: n - lines.length, sources, lines };
  if (json) console.log(JSON.stringify(report));
  else {
    for (const line of lines) console.log(line);
    console.log(`Requested ${n}; found ${lines.length}; gap ${n - lines.length}.`);
    for (const [name, source] of Object.entries(sources)) console.log(`${name}: ${source.status === 'unknown' ? 'unknown' : source.count ?? 'available'}`);
    console.log(`Suggestions only — nothing was written. Paste READY lines into ${queuePath} to queue them.`);
  }
  return 0;
}
