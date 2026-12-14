/** `phm node capacity` and `phm node route` (RQ-NODE-AUTOSCALE-1). Thin: parse argv, delegate to core. */
import { constants } from 'node:fs';
import { lstat, mkdir, open, opendir, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { computeNodeCapacity, NODE_CAPACITY_SCHEMA, parseNodeCapacityDoc, type NodeCapacityDoc } from '../core/drive/nodes/capacity-model.js';
import { measureNode } from '../core/drive/nodes/node-measure.js';
import { fleetRunnable, planAutoscaleRoutes, type HarnessModelCost, type RouteJob, type RouteNode } from '../core/drive/nodes/autoscale-router.js';
import { nodeFleetListItems } from '../core/drive/nodes/commands.js';
import { readRouteLaneOutcomes, type RouteLaneOutcomes } from '../core/drive/nodes/route-outcomes.js';

export const NODE_CAPACITY_USAGE = `Usage: phm node capacity [--node <id>] [--out <file>] [--previous <file>] [--json]
       phm node route (--capacity <file> | --capacity-dir <dir>)... --costs <file> --jobs <file> [--outcomes <file>] [--outcomes-ledger] [--runs-dir <dir>] [--nodes <file>] [--exhausted <provider[,provider]>] [--json]

capacity measures this node (CPU, memory, swap, swap growth, per-harness session footprint)
and prints agents runnable now per harness. The document's node defaults to this
computer's sanitized hostname — the same id a bare join advertises; --node
overrides it. A hostname that cannot form a node id is refused instead of
writing a document route would reject. --out writes the document atomically (mode 0600,
creating missing parent directories); the previous document (default: --out) supplies swap growth and learned footprints.
An explicit --previous that cannot be read or is not a capacity document is refused by
name like route's file flags; an unusable --out default is only recorded in basis.notes.
route scores (node, provider, model) per job from capacity documents, a cost/latency file
and lane outcomes, and reports the fleet-wide runnable sessions per harness
(fleet_runnable). --capacity-dir reads every *.json file in a directory as one
capacity document each — the drop folder a fleet sync fills with each node's
capacity --out — and every *.json there must be a phantom.node-capacity.v1
document. Limits: 4096 entries per directory and 256 directory documents total.
--capacity and --capacity-dir may mix. --outcomes is a hand-maintained
{provider: {attempts, merged}} file;
--outcomes-ledger derives the same tallies from <runs-dir>/metrics/jobs.jsonl
(default ASHLR_RUNS_DIR, then ~/.ashlr-runs) and usable --outcomes entries win per provider.
Both are local and read-only apart from --out: no network, no launches.`;

const MAX_INPUT = 1024 * 1024;
/** Node id shape `parseNodeCapacityDoc` accepts. `--node` and the hostname
 * default both have to pass it, or `phm node route` rejects the file. */
const NODE_DOC_ID = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,199}$/;
const MAX_CAPACITY_DIR_ENTRIES = 4096;
const MAX_CAPACITY_DIR_DOCS = 256;

function flagValues(args: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === name) { if (i + 1 < args.length) out.push(args[++i]!); continue; }
    // --flag=value spells the same flag as --flag value — the form the fleet
    // and pool parsers already take — so both reach the same downstream checks.
    if (arg.startsWith(`${name}=`)) out.push(arg.slice(name.length + 1));
  }
  return out;
}

/** Argv check shared by both verbs. A valued flag in `repeatable` may appear
 * more than once (route's --capacity documents and --exhausted lists); every
 * other valued flag takes exactly one value, so a repeat is a usage error
 * rather than a silently ignored second file — the same rule self-update's
 * flag table already follows. A bare flag follows the same once-only rule:
 * --json and --outcomes-ledger are switches, so a doubled spelling is a
 * usage error like every other `phm node` verb gives, never a silently
 * accepted second --json. --flag=value counts as the same flag: the name
 * before the first '=' is what the tables match, a repeat across spellings is
 * still a duplicate, and a bare flag with '=' (--json=x) stays unknown. */
function validate(args: string[], valued: string[], bare: string[], repeatable: readonly string[] = []): string | null {
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (valued.includes(name)) {
      if (eq === -1) {
        if (i + 1 >= args.length || args[i + 1]!.startsWith('--')) return `${name} needs a value`;
        i++;
      }
      if (!repeatable.includes(name)) {
        if (seen.has(name)) return `${name} was given more than once`;
        seen.add(name);
      }
      continue;
    }
    if (bare.includes(arg)) {
      if (seen.has(arg)) return `${arg} was given more than once`;
      seen.add(arg);
      continue;
    }
    return `unknown argument ${arg}`;
  }
  return null;
}

async function readJsonFile(path: string): Promise<unknown> {
  const handle = await open(resolve(path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_INPUT) throw new Error(`${path} is not a regular file under 1 MiB`);
    return JSON.parse(await handle.readFile('utf8')) as unknown;
  } finally { await handle.close(); }
}

/** The operator-facing reason for an fs error code; shared by the file and
 * directory reads so both name failures the same way. */
function fsReason(code: unknown): string {
  if (typeof code !== 'string') return 'unreadable input';
  return code === 'ENOENT' ? 'no such file or directory'
    : code === 'EACCES' || code === 'EPERM' ? 'permission denied'
    : code === 'EISDIR' ? 'is a directory'
    : code === 'ENOTDIR' ? 'a path component is not a directory'
    : code;
}

/** One route input file read, attributed to the flag that named it. A raw fs
 * error resolves the path to an absolute one the operator never typed, and a
 * JSON.parse SyntaxError can embed a slice of the file's contents while naming
 * no file at all — with five file flags in play the reply must say which input
 * failed. The path stays exactly as typed. */
async function readRouteFile(flag: string, path: string): Promise<unknown> {
  try {
    return await readJsonFile(path);
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`${flag}: ${path} is not valid JSON`);
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') throw new Error(`${flag}: cannot read ${path} (${fsReason(code)})`);
    throw new Error(`${flag}: ${error instanceof Error ? error.message : 'unreadable input'}`);
  }
}

/** Every `*.json` file in a `--capacity-dir`, in sorted-name order, each a
 * capacity document. A collection surface is still strict: a `.json` file
 * that is not a `phantom.node-capacity.v1` document fails the read naming the
 * file, because silently dropping it would under-report the fleet — keep
 * costs, jobs and outcomes files out of the drop folder or name them without
 * the `.json` suffix. Non-`.json` entries — a `.tmp` file a crashed
 * `capacity --out` left behind, notes, locks — are not capacity inputs and
 * are ignored. */
async function readCapacityDir(flag: string, dir: string, remaining: number): Promise<NodeCapacityDoc[]> {
  const info = await lstat(dir).catch((error: unknown) => {
    throw new Error(`${flag}: cannot read ${dir} (${fsReason((error as { code?: unknown }).code)})`);
  });
  if (!info.isDirectory()) throw new Error(`${flag}: ${dir} is not a directory`);
  const names: string[] = [];
  let scanned = 0;
  let problem: string | undefined;
  try {
    for await (const entry of await opendir(dir)) {
      if (++scanned > MAX_CAPACITY_DIR_ENTRIES) {
        problem = `${dir} exceeds ${MAX_CAPACITY_DIR_ENTRIES} directory entries`;
        break;
      }
      if (!entry.name.endsWith('.json')) continue;
      if (names.length >= remaining) {
        problem = `${dir} exceeds the ${MAX_CAPACITY_DIR_DOCS} total directory document limit`;
        break;
      }
      names.push(entry.name);
    }
  } catch (error) {
    throw new Error(`${flag}: cannot read ${dir} (${fsReason((error as { code?: unknown }).code)})`);
  }
  if (problem) throw new Error(`${flag}: ${problem}`);
  names.sort();
  if (!names.length) throw new Error(`${flag}: ${dir} holds no *.json files`);
  const docs: NodeCapacityDoc[] = [];
  for (const name of names) {
    const path = join(dir, name);
    const doc = parseNodeCapacityDoc(await readRouteFile(flag, path));
    if (!doc) throw new Error(`${flag}: ${path} is not a ${NODE_CAPACITY_SCHEMA} document`);
    docs.push(doc);
  }
  return docs;
}

/** The implicit previous document at the --out path. Absent is a normal first
 * run; anything else unusable is a named problem the caller records in
 * basis.notes — never silently treated as "no previous sample". */
type PreviousRead =
  | { kind: 'doc'; doc: NodeCapacityDoc }
  | { kind: 'absent' }
  | { kind: 'problem'; reason: string };

async function readPreviousDoc(path: string): Promise<PreviousRead> {
  let raw: unknown;
  try {
    raw = await readJsonFile(path);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'absent' };
    if (error instanceof SyntaxError) return { kind: 'problem', reason: 'not valid JSON' };
    if (typeof code === 'string') return { kind: 'problem', reason: fsReason(code) };
    return { kind: 'problem', reason: error instanceof Error ? error.message : 'unreadable' };
  }
  const doc = parseNodeCapacityDoc(raw);
  return doc === null ? { kind: 'problem', reason: `not a ${NODE_CAPACITY_SCHEMA} document` } : { kind: 'doc', doc };
}

/** Atomic replace in the target's own directory; never follows a symlink at the target.
 * Missing parent directories are created (mode 0700) so the documented
 * `~/.ashlr-runs/metrics/` path works on a fresh install — only fleet
 * machinery otherwise makes the runs dir, and a node that only measures
 * itself would fail every scheduled write. */
export async function writeCapacityDoc(path: string, doc: NodeCapacityDoc): Promise<void> {
  const target = resolve(path);
  const existing = await lstat(target).catch(() => null);
  if (existing && !existing.isFile()) throw new Error(`${path} exists and is not a regular file`);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const temp = join(dirname(target), `.node-capacity-${randomUUID()}.tmp`);
  const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try { await handle.writeFile(`${JSON.stringify(doc, null, 2)}\n`); } finally { await handle.close(); }
    await rename(temp, target);
  } catch (error) { await unlink(temp).catch(() => {}); throw error; }
}

/** Verbs under this handler that never mutate state mark their JSON
 * read-only, the same marker the node-fleet reads (status/list/plan/result)
 * and the fleet reports print. `route` plans over caller-supplied files and
 * writes nothing, so it is always marked. `capacity` writes only through
 * --out, so its marker follows the would-be invocation instead: a bare
 * measurement and a usage failure that names no --out carry readOnly, while
 * an --out spelling — even one the validator rejects — stays unmarked
 * because the command it names persists a document. */
const READ_ONLY_VERBS = new Set(['route']);

function fail(json: boolean, command: string, message: string, exit = 2, code: 'usage' | 'error' = 'usage', readOnly?: boolean): number {
  if (json) console.log(JSON.stringify({ schemaVersion: 1, command,
    ...((readOnly ?? READ_ONLY_VERBS.has(command)) ? { readOnly: true } : {}),
    error: { code, message, fix: code === 'usage' ? `Run: phm node ${command} --help` : 'Check the reported path or input and retry.' } }));
  else console.error(message);
  return exit;
}

/** Text-mode rendering of a capacity document. Display precision only: the
 * document and --json keep every measured digit for the route planner, while a
 * human reading `phm node capacity` gets load/headroom/rate at two decimals
 * and the same `unknown` marker every other unmeasured field uses. */
export function nodeCapacityText(doc: NodeCapacityDoc): string {
  const gib = (n: number | null) => n === null ? 'unknown' : `${(n / 1024 ** 3).toFixed(1)} GiB`;
  const gibMin = (n: number | null) => n === null ? 'unknown' : `${(n / 1024 ** 3).toFixed(2)} GiB/min`;
  const num = (n: number | null) => n === null ? 'unknown' : n.toFixed(2);
  // `growing` is the verdict behind every harness's `swap-growth` limiter and
  // its runnable 0 — the swap line carries it (and the growth rate feeding it)
  // so a reader does not have to infer the hold from swapouts/min against an
  // undocumented threshold. yes/no/unknown mirrors the document's
  // boolean|null, never a guessed false.
  const growing = doc.swap.growing === true ? 'yes' : doc.swap.growing === false ? 'no' : 'unknown';
  return [
    `node ${doc.node} at ${doc.measured_at} (process source: ${doc.basis.process_source})`,
    `cpu: ${doc.cpu.cores} cores, busy ${doc.cpu.busy_percent ?? 'unknown'}%, load ${num(doc.cpu.load_1m)}, headroom ${num(doc.cpu.headroom_cores)} cores`,
    `memory: free ${doc.mem_free.free_percent ?? 'unknown'}%, pressure level ${doc.mem_free.pressure_level ?? 'unknown'}, headroom ${gib(doc.mem_free.headroom_bytes)}`,
    `swap: used ${gib(doc.swap.used_bytes)}, swapouts/min ${num(doc.swap.swapouts_per_min)}, growth ${gibMin(doc.swap.growth_bytes_per_min)}, growing ${growing}`,
    ...Object.entries(doc.agents_runnable_now).map(([harness, n]) => {
      const fp = doc.per_harness_footprint[harness];
      return `  ${harness}: runnable ${n ?? 'unknown'} (${doc.basis.limiting[harness]})${fp ? `, ${fp.sessions} live, ${gib(fp.mem_bytes_max)} per session [${fp.source}]` : ''}`;
    }),
    ...doc.basis.notes.map(note => `note: ${note}`),
  ].join('\n');
}

export async function cmdNodeCapacity(args: string[], deps: { measure?: typeof measureNode } = {}): Promise<number> {
  const json = args.includes('--json');
  // --out is the verb's only write, so the readOnly marker follows its
  // presence in argv — either spelling, even a malformed one the validator
  // rejects — the same would-be-invocation rule lanes applies to --init.
  const readOnly = !args.some(a => a === '--out' || a.startsWith('--out='));
  const problem = validate(args, ['--node', '--out', '--previous'], ['--json']);
  if (problem) return fail(json, 'capacity', `${problem}\n${NODE_CAPACITY_USAGE}`, 2, 'usage', readOnly);
  const node = flagValues(args, '--node')[0];
  if (node !== undefined && !NODE_DOC_ID.test(node)) return fail(json, 'capacity', 'invalid --node id', 2, 'usage', readOnly);
  const out = flagValues(args, '--out')[0];
  // --previous names the document swap growth and learned footprints are
  // measured against. An explicit file is an operator assertion that it
  // exists and parses — refused by name like route's --capacity/--costs,
  // never silently dropped. The implicit default (--out) is enrichment: a
  // missing file is a normal first run, and an unusable one lands in
  // basis.notes rather than failing the measurement a scheduled writer runs.
  const explicitPrevious = flagValues(args, '--previous')[0];
  let previous: NodeCapacityDoc | null = null;
  let previousNote: string | null = null;
  if (explicitPrevious !== undefined) {
    let raw: unknown;
    try {
      raw = await readRouteFile('--previous', explicitPrevious);
    } catch (error) {
      return fail(json, 'capacity', error instanceof Error ? error.message : 'unreadable --previous', 2, 'usage', readOnly);
    }
    previous = parseNodeCapacityDoc(raw);
    if (previous === null) {
      return fail(json, 'capacity', `--previous ${explicitPrevious} is not a ${NODE_CAPACITY_SCHEMA} document`, 2, 'usage', readOnly);
    }
  } else if (out !== undefined) {
    const read = await readPreviousDoc(out);
    if (read.kind === 'doc') previous = read.doc;
    else if (read.kind === 'problem') {
      previousNote = `previous document at ${out} could not be used (${read.reason}); swap growth and learned footprints report fresh`;
    }
  }
  let doc: NodeCapacityDoc;
  try {
    const snapshot = await (deps.measure ?? measureNode)(node ? { node } : {});
    doc = computeNodeCapacity(snapshot, previous);
  } catch (error) {
    return fail(json, 'capacity', error instanceof Error ? error.message : 'capacity measurement failed', 1, 'error', readOnly);
  }
  if (previousNote !== null) doc.basis.notes.push(previousNote);
  // A hostname that cannot form a node id (leading non-alphanumeric, empty)
  // still yields a snapshot. Refuse the way join does, before --out, rather
  // than writing a document `phm node route` rejects as malformed. An explicit
  // --node was held to this same shape above, so only the hostname default
  // reaches here.
  if (!NODE_DOC_ID.test(doc.node)) {
    return fail(json, 'capacity', 'This computer\'s hostname cannot form a node id; pass --node <id> explicitly.', 2, 'usage', readOnly);
  }
  if (out) {
    try { await writeCapacityDoc(out, doc); } catch { return fail(json, 'capacity', `could not write ${out}; check the path is writable`, 1, 'error', readOnly); }
  }
  // --json keeps the command envelope every node verb shares; the document's
  // own fields stay top-level, so stdout captured to a file still parses as a
  // phantom.node-capacity.v1 document for `phm node route --capacity`.
  // readOnly marks the invocations that wrote nothing — a bare measurement;
  // an --out call that persisted the document above stays unmarked. The field
  // rides ahead of the document's own fields and parseNodeCapacityDoc ignores
  // it, so a captured stdout still reads as a capacity document.
  if (json) { console.log(JSON.stringify({ schemaVersion: 1, command: 'capacity', ...(readOnly ? { readOnly: true } : {}), ...doc })); return 0; }
  console.log(nodeCapacityText(doc));
  return 0;
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(s => typeof s === 'string');

export async function cmdNodeRoute(args: string[]): Promise<number> {
  const json = args.includes('--json');
  const problem = validate(args, ['--capacity', '--capacity-dir', '--costs', '--jobs', '--outcomes', '--runs-dir', '--nodes', '--exhausted'], ['--json', '--outcomes-ledger'], ['--capacity', '--capacity-dir', '--exhausted']);
  if (problem) return fail(json, 'route', `${problem}\n${NODE_CAPACITY_USAGE}`);
  const runsDir = flagValues(args, '--runs-dir')[0];
  if (runsDir !== undefined && !args.includes('--outcomes-ledger')) {
    return fail(json, 'route', '--runs-dir only applies with --outcomes-ledger\n' + NODE_CAPACITY_USAGE);
  }
  const capacity = flagValues(args, '--capacity'), capacityDirs = flagValues(args, '--capacity-dir'),
    costsPath = flagValues(args, '--costs')[0], jobsPath = flagValues(args, '--jobs')[0];
  if ((!capacity.length && !capacityDirs.length) || !costsPath || !jobsPath) {
    return fail(json, 'route', `--capacity or --capacity-dir, --costs and --jobs are required\n${NODE_CAPACITY_USAGE}`);
  }
  try {
    const docs = await Promise.all(capacity.map(async p => {
      const doc = parseNodeCapacityDoc(await readRouteFile('--capacity', p));
      if (!doc) throw new Error(`--capacity ${p} is not a ${NODE_CAPACITY_SCHEMA} document`);
      return doc;
    }));
    // Directories contribute their documents after the named files, each dir
    // in argv order and each file in sorted-name order; the router still picks
    // the newest plausible observation per node across every source.
    let remainingDirDocs = MAX_CAPACITY_DIR_DOCS;
    for (const dir of capacityDirs) {
      const dirDocs = await readCapacityDir('--capacity-dir', dir, remainingDirDocs);
      remainingDirDocs -= dirDocs.length;
      for (const doc of dirDocs) docs.push(doc);
    }
    const costs = await readRouteFile('--costs', costsPath), jobs = await readRouteFile('--jobs', jobsPath);
    if (!Array.isArray(costs) || !costs.every(c => record(c) && typeof c.provider === 'string' && typeof c.model === 'string' &&
        typeof c.harness === 'string' && Number.isFinite(c.tokensPerJob) && Number.isFinite(c.minutesPerJob))) {
      throw new Error('--costs must be an array of {provider, model, harness, tokensPerJob, minutesPerJob, local?}');
    }
    if (!Array.isArray(jobs) || !jobs.every(j => record(j) && typeof j.id === 'string' &&
        (j.providers === undefined || strings(j.providers)) && (j.models === undefined || strings(j.models)) &&
        (j.tokenWeight === undefined || Number.isFinite(j.tokenWeight)))) {
      throw new Error('--jobs must be an array of {id, providers?, models?, tokenWeight?}');
    }
    const outcomesPath = flagValues(args, '--outcomes')[0];
    const outcomesRaw = outcomesPath === undefined ? {} : await readRouteFile('--outcomes', outcomesPath);
    if (!record(outcomesRaw)) throw new Error('--outcomes must be an object of {provider: {attempts, merged}}');
    let ledger: RouteLaneOutcomes | null = null;
    if (args.includes('--outcomes-ledger')) {
      ledger = await readRouteLaneOutcomes(runsDir === undefined ? {} : { runsDir });
      if (ledger.state === 'unreadable' || ledger.state === 'not-file') {
        return fail(json, 'route', `jobs ledger ${ledger.path} state=${ledger.state}; --outcomes-ledger needs a readable metrics/jobs.jsonl`, 2);
      }
    }
    const nodesPath = flagValues(args, '--nodes')[0];
    const meta = nodesPath === undefined ? {} : await readRouteFile('--nodes', nodesPath);
    if (!record(meta)) throw new Error('--nodes must be an object of {node: {providers?, localModels?, overheadMinutes?}}');
    const nodes: RouteNode[] = docs.map(doc => {
      const m = record(meta[doc.node]) ? meta[doc.node] as Record<string, unknown> : {};
      return { doc, ...(strings(m.providers) ? { providers: m.providers } : {}), ...(strings(m.localModels) ? { localModels: m.localModels } : {}),
        ...(typeof m.overheadMinutes === 'number' ? { overheadMinutes: m.overheadMinutes } : {}) };
    });
    // The shared list parser trims items and refuses a real entry beside an
    // empty one, so '--exhausted a, b' names b and 'a,' cannot silently mark
    // only a exhausted.
    const exhausted = flagValues(args, '--exhausted').flatMap(v => nodeFleetListItems(v, '--exhausted'));
    const nowMs = Date.now();
    const plan = planAutoscaleRoutes({ nodes, costs: costs as HarnessModelCost[], jobs: jobs as RouteJob[],
      outcomes: ledger?.outcomes ?? {}, outcomeOverrides: outcomesRaw, exhausted, nowMs });
    // The fleet-wide rollup under the same freshness, conflict, measured-memory,
    // footprint and host-stop rules the plan applies, over the raw documents —
    // additional sessions each harness could start right now. A harness no
    // fresh node can answer for stays null, never a fabricated zero.
    const runnable = fleetRunnable(docs, nowMs);
    if (json) {
      console.log(JSON.stringify({ schemaVersion: 1, command: 'route', readOnly: true, schema: 'phantom.node-route.v1', plan, fleet_runnable: runnable,
        ...(ledger ? { outcomes_ledger: { state: ledger.state, truncated: ledger.truncated, authority_state: ledger.authority_state, path: ledger.path,
          providers: Object.keys(ledger.outcomes).length } } : {}) }));
    } else {
      if (ledger) {
        console.log(`lane outcomes: ${ledger.path} state=${ledger.state} providers=${Object.keys(ledger.outcomes).length} truncated=${ledger.truncated} authority=${ledger.authority_state}`);
        // The merge-rate tallies exclude authority-recorded reverts; anything
        // but a fully read authority join leaves them blind, so the rates may
        // read optimistic. Name the degraded join the way fleet router-weights
        // does rather than let a partial revert fold pass as complete.
        if (ledger.authority_state === 'broken') {
          console.log('authority coverage: authority ledger chain broken; authority-recorded revert joins cover only the verified prefix, so merge rates may read optimistic');
        } else if (ledger.authority_state !== 'read') {
          console.log(`authority coverage: authority ledger ${ledger.authority_state}; no authority-recorded reverts joined, so merge rates may read optimistic`);
        }
      }
      console.log(`fleet runnable now: ${Object.entries(runnable).map(([harness, n]) => `${harness}=${n ?? 'unknown'}`).join(' ')}`);
      for (const p of plan) {
        console.log(p.nodeId ? `${p.jobId} -> ${p.nodeId} ${p.provider}/${p.model} score ${p.score} (merge ${p.mergeRate ?? 'unknown'}, ${p.mergesPerMTok ?? 'unknown'}/Mtok, ${p.mergesPerHour ?? 'unknown'}/h)`
          : `${p.jobId}: unplaced ${JSON.stringify(p.rejected)}`);
      }
    }
    return 0;
  } catch (error) {
    return fail(json, 'route', error instanceof Error ? error.message : 'route failed');
  }
}
