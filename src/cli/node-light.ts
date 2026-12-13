import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { restockLight, runLightJob } from '../core/drive/nodes/light.js';
import { callPool, readPoolConfig, type PoolConfig } from '../core/drive/nodes/pool-host.js';
import { privateDirectory } from '../core/universe/artifacts.js';
import { writePrivateFileAtomically } from '../core/util/private-file-write.js';

// --apply is restock-only (status reads, run executes a stdin recipe), so the
// usage names each verb's own flags the way `phm checkpoint` does — a grouped
// `[--apply]` after `<restock|status|run>` would read as accepted by all three.
const USAGE = 'Usage: phm node light restock [--apply] [--json] | status [--json] | run [--json]';

/** The invocations that only read mark their JSON replies `readOnly: true`,
 * the same marker the sibling node read reports (the fleet status/list/plan
 * verbs, task-digest, measure, self-update) stamp, so a --json consumer tells
 * a report from an actionable reply without a verb table. `status` and a
 * `restock` without --apply write nothing — no enqueue, no metrics file —
 * while `restock --apply` mutates and `run` executes a recipe; an unknown or
 * missing verb proves nothing about what would have run, so those stay
 * unmarked. argv[0] is the verb — flags must follow it, so `--json status`
 * already fails as a bad verb. */
function lightReadOnly(args: readonly string[]): boolean {
  const [verb, ...flags] = args;
  return verb === 'status' || (verb === 'restock' && !flags.includes('--apply'));
}

export interface NodeLightDeps {
  readConfig?: () => PoolConfig | null;
  /** The pool read behind restock/status; the default wires callPool to the config. */
  restock?: (apply: boolean) => ReturnType<typeof restockLight>;
  runJob?: (input: AsyncIterable<Buffer | string>) => Promise<unknown>;
  stdin?: AsyncIterable<Buffer | string>;
  writeStatus?: (report: ReturnType<typeof restockLight>) => void;
}

function writeLightStatus(report: ReturnType<typeof restockLight>): void {
  const root = privateDirectory(join(homedir(), '.ashlr-runs', 'metrics', 'muse-light'));
  writePrivateFileAtomically(join(root, `${randomUUID()}.tmp`), join(root, 'status.json'),
    JSON.stringify(report) + '\n', { anchorPath: root, label: 'Muse light metrics' });
}

/** `run` reads one job request on stdin and never touches the pool; only
 * `restock`/`status` need this computer's node-pool config. Each refusal names
 * its own precondition instead of blaming pool, lease and runner for every
 * failure — including argument mistakes, which are usage errors (exit 2). */
export async function cmdNodeLight(args: string[], deps: NodeLightDeps = {}): Promise<number> {
  // Every reply is JSON — this is a pool endpoint, not a human report — but
  // the error carries the sibling verbs' {code,message,fix} object and the
  // read-only invocations carry `readOnly: true`, so a --json consumer parses
  // one error shape and one read marker across `phm node` instead of
  // special-casing this surface's bare string. Exit 2 is bad usage, exit 1
  // operational — the code follows the exit the way every sibling maps it.
  const refuse = (message: string, exit: number, fix: string): number => {
    console.log(JSON.stringify({ schema: 'muse.light.v1',
      ...(lightReadOnly(args) ? { readOnly: true } : {}),
      error: { code: exit === 2 ? 'usage' : 'error', message, fix } }));
    return exit;
  };
  const [verb, ...flags] = args;
  if (!['restock', 'status', 'run'].includes(verb ?? '') || new Set(flags).size !== flags.length ||
    flags.some(f => f !== '--json' && !(verb === 'restock' && f === '--apply'))) {
    return refuse(`Invalid light command. ${USAGE}`, 2, 'Run: phm node light --help');
  }
  if (verb === 'run') {
    try {
      console.log(JSON.stringify(await (deps.runJob ?? runLightJob)(deps.stdin ?? process.stdin)));
      return 0;
    } catch {
      return refuse('Light job refused: stdin was not a supported muse-light request, or its fixed recipe check failed.', 1,
        'Send a phm-node-worker/v1 request for one of the fixed light recipes (docs/nodes/MUSE.md).');
    }
  }
  let config: PoolConfig | null;
  try { config = (deps.readConfig ?? readPoolConfig)(); }
  catch { return refuse('Node pool config is present but unreadable; light mode cannot verify it.', 1,
    'Check this computer\'s node pool config file is readable.'); }
  if (!config) {
    return refuse('No node pool is configured on this computer. Light mode is the muse pool\'s isolated slice and runs only inside that pool, so this computer needs pool enrollment first (see docs/NODES.md).', 1,
      'Run: phm node pool --help for pool enrollment.');
  }
  if (config.owner !== 'ashlr') {
    return refuse(`This computer's node pool is owned by '${config.owner}'; light recipes are the 'ashlr' muse slice only.`, 1,
      'Run light restock on a computer whose node pool owner is ashlr.');
  }
  const apply = flags.includes('--apply');
  const pool = config;
  const restock = deps.restock ?? ((doApply: boolean) => restockLight((v, a) => {
    const reply = callPool(pool, v, a);
    if (reply.demoted) throw new Error('demoted');
    return reply.result;
  }, doApply));
  let report: ReturnType<typeof restockLight>;
  try {
    report = restock(apply);
  } catch {
    return refuse('Light pool operation refused or unavailable; the configured pool may be unreachable or demoted.', 1,
      'Check the pool is reachable and this computer is not demoted.');
  }
  if (apply) {
    try {
      (deps.writeStatus ?? writeLightStatus)(report);
    } catch {
      return refuse('Light report computed but could not be written to the private metrics file.', 1,
        'Check the private metrics directory is writable.');
    }
  }
  // `status` and a bare `restock` only read the pool view — the pass above
  // enqueued nothing and wrote no metrics file — so their replies carry the
  // `readOnly` marker the sibling node read reports stamp; `restock --apply`
  // mutated above and stays unmarked.
  console.log(JSON.stringify(lightReadOnly(args) ? { ...report, readOnly: true } : report));
  return 0;
}
