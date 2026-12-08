import { computeLaneHealth, type LaneHealthV1 } from '../core/fleet/lane-health.js';
import { buildFleetLiveSnapshot } from '../core/verse/fleet-live-api.js';
import { proposeHarnessChanges, type ProposeOptions, type ProposeReport } from '../core/learn/propose.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

export const LEARN_PROPOSE_USAGE = `Usage: phm learn propose [--json] [--apply]
Reads the last 7 days of fleet outcomes (metrics/jobs.jsonl, the dispatch event log, the merge pipeline's
red-master journal, the cross-review ledger's reject verdicts and merge-decision records, the merge-events
ledger's recorded check failures and standing queue-blocker stages, the empty-tags ledger's recorded WHY tags) plus the standing revert sets
(outcome ledger, cloud tasks, revert-outcomes scan ledger, post-merge observations) and lane health,
clusters failures by engine, tier and reason, and proposes at most 3 bounded harness config patches
(prompt overlay, effort, sampling, routing weights). Merges the red-master journal records as breakage
culprits count as failed; merged jobs whose PR stands in the revert sets count as failed; unmerged closes
whose PR drew a recorded review reject theme 'review', unmerged closes whose PR recorded a merge-queue
check failure theme 'checks', unmerged closes whose PR's standing queue-blocker stage was review,
required-checks or conflict theme 'review'/'checks', unmerged closes whose PR's newest recorded merge
decision carried review or
checks-gate reason codes theme 'review'/'checks', and generic 'empty' failures whose recorded tag is
pool_cap theme 'capacity'.
Dry run by default: nothing is written.
--apply queues each patch as a held-out paired A/B experiment. It never adopts a harness and never spends.`;

export interface LearnProposeDeps {
  propose?: (opts: ProposeOptions) => Promise<ProposeReport>;
  laneHealth?: () => Promise<LaneHealthV1 | null>;
}

async function readLaneHealth(): Promise<LaneHealthV1 | null> {
  try { return computeLaneHealth((await buildFleetLiveSnapshot()).snapshot); } catch { return null; }
}

/** `phm learn propose [--json] [--apply]`: exit 0 on a report, 2 on bad usage. */
export async function cmdLearnPropose(args: string[], deps: LearnProposeDeps = {}): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { console.log(LEARN_PROPOSE_USAGE); return 0; }
  if (args.some((a) => a !== '--json' && a !== '--apply') || new Set(args).size !== args.length) {
    console.error(LEARN_PROPOSE_USAGE);
    return 2;
  }
  const apply = args.includes('--apply');
  const report = await (deps.propose ?? proposeHarnessChanges)({ apply, laneHealth: await (deps.laneHealth ?? readLaneHealth)() });
  if (args.includes('--json')) { console.log(JSON.stringify(sanitizePublicJson(report))); return 0; }
  console.log(`Harness proposals, last ${report.window.days} d: ${report.totals.failed} failed and ${report.totals.merged} merged of ${report.totals.jobs} jobs${report.laneHealthKnown ? '' : ' (lane health unknown)'}`);
  for (const c of report.clusters.slice(0, 5)) console.log(`  cluster ${c.key}: ${c.failures} failures`);
  if (report.hypotheses.length === 0) console.log('No hypothesis: no failure cluster has enough evidence.');
  for (const p of report.hypotheses) console.log(`  ${p.hypothesis.id} [${p.hypothesis.target}${p.exercisable ? '' : ', not locally testable'}] ${p.hypothesis.statement}`);
  for (const r of report.refused) console.log(`  refused ${r.id ?? 'unknown'}: ${r.reason}`);
  for (const s of report.submitted) console.log(`  queued ${s.hypothesisId} as ${s.experimentId}`);
  if (!apply) console.log('Dry run: nothing written. Add --apply to queue experiments.');
  return 0;
}
