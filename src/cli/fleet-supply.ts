/** Read-only: counts what each batch did in the last 24 h, per hour; with --lane and --n it suggests READY queue lines, with --contributor it lists open starter work for an outside contributor. Never changes dispatch or merge authority. */
import { readTaskCheckJobs, skipKindOf, taskBatch, type TaskCheckReader } from './fleet-task-check.js';
import { ledgerEventName, ledgerPhase, ledgerPrUrl, ledgerRows } from '../core/fleet/empty-cause.js';

const usage = 'Usage: ashlr fleet supply [--json] | fleet supply --lane <lane> --n <N> [--json] | fleet supply --contributor [--n <N>] [--skip <n>] [--json]';
const HOUR_MS = 3_600_000;
const WINDOW_HOURS = 24;
const COUNTS = ['launch', 'skipped_empty', 'precheck_skip', 'pr_opened', 'merged'] as const;
type Count = (typeof COUNTS)[number];
const LABELS: Record<Count, string> = {
  launch: 'launched', skipped_empty: 'skipped empty', precheck_skip: 'precheck skipped', pr_opened: 'PRs opened', merged: 'merged',
};

export type SupplyReader = TaskCheckReader;
export type SupplyCounts = Record<Count, number>;
export interface SupplyHour extends SupplyCounts { hour: string }
export interface SupplyBatch { batch: string; total: SupplyCounts; hours: SupplyHour[] }
export interface SupplyReport {
  schema: 'fleet.supply.v1';
  /** The report only reads — metrics, git TODOs and the issue tracker — and
   *  writes nothing, the same readOnly marker the sibling fleet read reports
   *  carry so a --json consumer knows the command mutates no state. */
  readOnly: true;
  /** false when the metrics file could not be read; batches is then 'unknown', never an empty list. */
  known: boolean;
  window_hours: 24;
  batches: SupplyBatch[] | 'unknown';
  /** Present only when known is false — an unreadable metrics file is the
   *  outside contributor's normal state, a machine no fleet has run on, so
   *  the bare known:false would dead-end a --json consumer the way text mode
   *  does not. Names the same `phm fleet supply --contributor --json`
   *  work-discovery command formatSupply prints and the contributor plan
   *  carries as `workDiscovery` — CONTRIBUTOR_WORK_COMMAND — so the agent
   *  that lands here first gets the actionable pointer in the field the
   *  other contributor surfaces already teach. Absent when known is true:
   *  real batch data needs no contributor detour. */
  workDiscovery?: string;
  /** The rest of the contributor pointer set, emitted under the same
   *  known:false condition as `workDiscovery`: `repo`/`repoUrl` name the
   *  tracker every repo-relative pointer resolves against, `readiness` the
   *  read-only contributor-readiness command, `nodeJoin` the works-today
   *  compute join, `guide`/`guideUrl` the contribution-flow walkthrough's
   *  repo-relative path and fetchable URL — the same fields the contributor
   *  plan, every verb answer and the `--contributor` report itself carry,
   *  so a --json consumer that lands on this fleetless-machine report gets
   *  the complete runnable pointer set rather than only the work-discovery
   *  command. Absent when known is true. */
  repo?: string;
  repoUrl?: string;
  readiness?: string;
  nodeJoin?: string;
  guide?: string;
  guideUrl?: string;
}

const empty = (): SupplyCounts => ({ launch: 0, skipped_empty: 0, precheck_skip: 0, pr_opened: 0, merged: 0 });

/** Which counts one metrics row adds to. Reads the jobs ledger's full dialect
 * (event|type|kind, phase|state|outcome|status|result|conclusion, the jobId
 * alias and every timestamp/PR-link spelling) through the shared empty-cause
 * readers, so reconciler and PUBLISHED rows count like the dispatcher's own. */
function classify(row: Record<string, unknown>): Count[] {
  const event = ledgerEventName(row);
  const phase = ledgerPhase(row);
  const hit: Count[] = [];
  if (event === 'launch' || phase === 'LAUNCH') hit.push('launch');
  const skip = skipKindOf(row);
  if (skip !== null) hit.push(skip);
  // A publish claim — the publish event or a PUBLISHED phase — carrying a PR
  // link is a PR opened. A resolved phase on a publish-spelled row is the
  // reconciler's verdict on an already-open PR, never a fresh open.
  const resolved = phase === 'MERGED' || phase === 'CLOSED';
  if (!resolved && (event === 'publish' || phase === 'PUBLISHED') && ledgerPrUrl(row) !== null) hit.push('pr_opened');
  // Merge evidence is the terminal phase on any event spelling — the
  // metrics-outcomes reconciler keeps the publish row's event (or none)
  // while swapping in MERGED — or a bare `merged` event name, the same read
  // queue/job-outcomes' outcomeState makes.
  if (phase === 'MERGED' || (phase === null && event === 'merged')) hit.push('merged');
  return hit;
}

export async function fleetSupply(read: SupplyReader, now = Date.now()): Promise<SupplyReport> {
  const base = { schema: 'fleet.supply.v1', readOnly: true, window_hours: WINDOW_HOURS } as const;
  let text: string | null;
  try { text = await read(); } catch { text = null; }
  // The contributor pointers come from drive/nodes/contributor.ts — the
  // canonical contributor-surface constants every other --json surface
  // shares — imported lazily because that module pulls the node router's
  // module graph, which this metrics-counting report has no other use for.
  // The import runs only on this fleetless-machine path, the one place the
  // pointers are emitted, so the common report pays nothing for them.
  if (text === null) {
    const contributor = await import('../core/drive/nodes/contributor.js');
    return { ...base, known: false, batches: 'unknown',
      repo: contributor.CONTRIBUTOR_REPO, repoUrl: contributor.CONTRIBUTOR_REPO_URL,
      workDiscovery: contributor.CONTRIBUTOR_WORK_COMMAND,
      readiness: contributor.CONTRIBUTOR_READINESS_COMMAND,
      nodeJoin: contributor.CONTRIBUTOR_NODE_JOIN_COMMAND,
      guide: contributor.CONTRIBUTOR_GUIDE,
      guideUrl: `${contributor.CONTRIBUTOR_REPO_URL}/blob/master/${contributor.CONTRIBUTOR_GUIDE}` };
  }
  const byBatch = new Map<string, Map<string, SupplyHour>>();
  const { rows } = ledgerRows(text, now, WINDOW_HOURS);
  for (const { row, id, at } of rows) {
    const hit = classify(row);
    if (!hit.length) continue;
    const batch = taskBatch(id);
    const hour = new Date(Math.floor(at / HOUR_MS) * HOUR_MS).toISOString();
    const hours = byBatch.get(batch) ?? new Map<string, SupplyHour>();
    byBatch.set(batch, hours);
    const bucket = hours.get(hour) ?? { hour, ...empty() };
    hours.set(hour, bucket);
    for (const key of hit) bucket[key]++;
  }
  const batches = [...byBatch].map(([batch, hours]): SupplyBatch => {
    const list = [...hours.values()].sort((a, b) => a.hour.localeCompare(b.hour));
    const total = empty();
    for (const h of list) for (const key of COUNTS) total[key] += h[key];
    return { batch, total, hours: list };
  }).sort((a, b) => a.batch.localeCompare(b.batch));
  return { ...base, known: true, batches };
}

/** One plain line per batch: "RQ-X-FILLQ: 5 launched, 2 skipped empty, ...".
 *  An unreadable metrics file is the outside contributor's normal state —
 *  no fleet has ever run on the machine — so the unknown verdict names the
 *  --contributor mode that lists pickable work without one rather than
 *  dead-ending on a report only a fleet operator can read. */
export function formatSupply(report: SupplyReport): string {
  if (report.batches === 'unknown') return 'unknown (metrics unreadable). For open starter work an outside contributor can pick up, run `phm fleet supply --contributor`';
  if (!report.batches.length) return 'no batch activity in the last 24 hours';
  return report.batches.map(b => `${b.batch}: ${COUNTS.map(key => `${b.total[key]} ${LABELS[key]}`).join(', ')}`).join('\n');
}

export async function cmdFleetSupply(args: string[], read: SupplyReader = readTaskCheckJobs, now = Date.now()): Promise<number> {
  // --lane=<v>, --n=<v>, --contributor=<v> and --skip=<v> spell the same
  // flags as their space forms — the form the node, org, nodes, pool and
  // unfed parsers already take. The '=' suffix keeps lookalikes (--lanes,
  // --node, --nonsense, --skipjack) out. --skip routes too so an orphaned
  // one reaches the work parser's "--skip needs --contributor" refusal
  // instead of the batch report's generic argument error.
  if (args.some(arg => arg === '--lane' || arg === '--n' || arg === '--contributor' || arg === '--skip' ||
      arg.startsWith('--lane=') || arg.startsWith('--n=') || arg.startsWith('--contributor=') || arg.startsWith('--skip='))) {
    const { cmdFleetSupplyWork } = await import('../core/fleet/supply-command.js');
    return cmdFleetSupplyWork(args);
  }
  // --help/-h print usage wherever they appear — the same help contract the
  // work mode (supply-command.ts), cmdNodeContributor, cmdNodes and cmdOrg
  // keep — so `phm fleet supply --json --help` is a help request, never a
  // usage error. Only the bare token counts; a valued spelling like
  // --help=x stays an argument error in the validation below.
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`${usage}\nDefault: counts launches, skipped_empty, precheck_skip, opened PRs and MERGED outcomes per batch (job id minus its trailing number) and hour over the last 24 hours. Reads ~/.ashlr-runs/metrics/jobs.jsonl; an unreadable file prints unknown, never zero, and --json names the contributor pointer set — workDiscovery, readiness, nodeJoin, guide/guideUrl and repo/repoUrl — so a contributor's agent on a fleetless machine is not dead-ended. --json adds the per-hour rows. The --lane/--n form suggests READY queue lines from open issues, ROADMAP.md and TODO comments, writes nothing, and names queue/router-queue.md as the paste target; issue candidates an open pull request already closes are skipped as in-flight and named under inFlight — claimed work is not open supply — and issue candidates a merged pull request already referenced rank behind verified-clean supply, emitted lines naming the PRs to verify against, with the landed set under mergedRefs and incomplete checks under mergedRefsUnknown, pull requests that referenced an issue but closed without merging surface under unmergedRefs — a prior attempt that landed nothing, check-first evidence that never demotes, emitted lines naming the PRs to check — and issue candidates the tracker has assigned, locked, triage-held or labelled not-workable rank behind verified and landed supply — the marks can be stale, so nothing drops — emitted lines naming the marks to verify, with the flagged set under flagged; docs/QUEUE.md "Suggest work for an idle lane". The --contributor form lists the same open work as items an outside contributor can pick up — issue refs carry their GitHub URL, a bounded opening excerpt of the issue body and the scan's guidance, including the "Fixes #N" PR-body reference that closes the issue on merge, items an open pull request already closes are marked in flight, issues the tracker has assigned are marked assigned — claimed work before any PR exists — issues carrying a triage hold label ('needs-info' or 'needs-triage') beside a supply label are marked triageHold so possibly-stale ready marks read as check-first, and issues carrying a not-workable label ('duplicate', 'invalid', 'question' or 'wontfix') beside a supply label are marked notWorkable so possibly-unpickable work reads as check-first — items a merged pull request referenced are marked mergedRefs so possibly-landed work reads as verify-first, issues whose landed-work check cannot run are named under mergedRefsUnknown rather than reading as verified-clean, and pull requests that referenced an issue but closed without merging are marked unmergedRefs — a prior attempt that landed nothing, so the item keeps its tier and reads as check-first evidence under unmergedRefs — while items carrying assigned, locked, triage-hold or not-workable marks rank behind verified and landed supply — demoted, never dropped — with the flagged set under flagged, and a GitHub search the tracker flagged incomplete carries partial on its source so counts and marks read as lower bounds — with no lane and no queue write; --skip <n> pages the same ranked list past the first --n items, the report's skip/nextSkip fields naming the window and the next offset so supply beyond the first page stays reachable; the report names repo/repoUrl and guideUrl and items carry fetchable urls — issue pages for tracker refs, blob URLs for checkout-local file:line refs — so nothing repo-relative dead-ends on a machine with no clone, and docs/CONTRIBUTE-WITH-AN-AGENT.md names the contribution flow.`);
    return 0;
  }
  if (args.some(arg => arg !== '--json') || args.length > 1) {
    // --json answers the same standard command envelope the work mode and
    // the node/org/fleet-usage verbs print — {schemaVersion, command,
    // readOnly, error:{code,message,fix}} — so a --json consumer never
    // parses prose on stderr for the usage verdict. This report only reads,
    // so the envelope carries the same readOnly marker the success report
    // does; text mode and the exit code are unchanged.
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'supply', readOnly: true,
      error: { code: 'usage', message: usage, fix: 'Run: phm fleet supply --help' } }));
    else console.error(`error: invalid fleet supply arguments\n${usage}`);
    return 2;
  }
  const report = await fleetSupply(read, now);
  console.log(args.length ? JSON.stringify(report) : formatSupply(report));
  return 0;
}
