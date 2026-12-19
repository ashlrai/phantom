/** Read-only report of open PRs explicitly named by merged fleet jobs. */
import type { CloudGh } from '../core/cloud/pr-actions.js';
import { findSupersededPrs, type MergedFleetPr, type OpenFleetPr } from '../core/fleet/superseded-prs.js';
import {
  defaultSupersededGh as defaultGh, listFleetPrs as listPrs, readSupersededPrompts as readPrompts,
  SUPERSEDED_LIST_LIMIT as LIMIT, SUPERSEDED_REPO as REPO,
} from '../core/fleet/superseded-read.js';

const USAGE = 'Usage: ashlr fleet superseded [--json]';
/** Every nonzero --json exit answers this typed read-only envelope on stdout;
 * stderr keeps the prose line and the exit codes stay pinned. */
const envelope = (code: 'usage' | 'error', message: string, fix: string): string =>
  JSON.stringify({ schemaVersion: 1, command: 'superseded', readOnly: true, error: { code, message, fix } });

export interface FleetSupersededDeps {
  gh?: CloudGh;
  prompts?: () => Promise<ReadonlyMap<string, string>>;
}

export async function cmdFleetSuperseded(args: string[], deps: FleetSupersededDeps = {}): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { console.log(USAGE); return 0; }
  // --json still answers with the standard command envelope — read off raw
  // argv since the failing token can precede the --json flag — so a --json
  // consumer never parses the stderr usage text for the verdict.
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    if (args.includes('--json')) console.log(envelope('usage', USAGE.split('\n')[0], 'Run: phm fleet superseded --help'));
    process.stderr.write(`${USAGE}\n`); return 2;
  }
  const json = args[0] === '--json';
  let open: OpenFleetPr[];
  let merged: MergedFleetPr[];
  try {
    const gh = deps.gh ?? defaultGh;
    [open, merged] = await Promise.all([listPrs(gh, 'open'), listPrs(gh, 'merged')]);
  } catch {
    if (json) console.log(envelope('error', 'fleet superseded: backlog unavailable', 'Check gh auth and GitHub reachability, then retry.'));
    process.stderr.write('fleet superseded: backlog unavailable\n'); return 1;
  }
  let prompts: ReadonlyMap<string, string>;
  try { prompts = await (deps.prompts ?? readPrompts)(); }
  catch {
    if (json) console.log(envelope('error', 'fleet superseded: prompts unavailable', 'Check the queue prompts directory is readable, then retry.'));
    process.stderr.write('fleet superseded: prompts unavailable\n'); return 1;
  }
  const rows = findSupersededPrs(open, merged, prompts);
  const superseded = new Set(rows.map(row => row.pr.number));
  const dirtyRemaining = open.filter(pr => pr.mergeStateStatus === 'DIRTY' && !superseded.has(pr.number)).length;
  const complete = open.length < LIMIT && merged.length < LIMIT;
  if (json) {
    console.log(JSON.stringify({ repo: REPO, open: open.length, merged: merged.length, complete, rows, total: rows.length, dirtyRemaining }));
  } else {
    for (const row of rows) console.log(`#${row.pr.number} ${row.pr.title} -> merged #${row.supersededBy.number} (${row.evidence.jobId}: ${row.evidence.reference})`);
    console.log(`Total superseded: ${rows.length}${complete ? '' : ' (PR list limit reached; results incomplete)'}`);
    console.log(`DIRTY PRs remaining: ${dirtyRemaining}`);
  }
  return 0;
}
