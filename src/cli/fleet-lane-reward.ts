/** Read-only per-lane one-ask reward rollup over a host jobs ledger. */
import { readLaneReward, type LaneRewardDeps, type LaneRewardV1 } from '../core/fleet/lane-reward.js';

const usage = `Usage: phm fleet lane-reward [--jobs <jobs.jsonl>] [--json]
  --jobs <path>  Metrics jobs ledger to read (default ~/.ashlr-runs/metrics/jobs.jsonl).
Prints one line per lane: attempts scored, unscored, mean rewardPerToken, and
cost-per-verified-result (measured tokens ÷ stable merges).
Observation only: never writes, never routes, never touches merge authority.`;

const reward = (value: number | null): string => (value === null ? 'n/a' : value.toFixed(6));
const cost = (value: number | null): string => (value === null ? 'unknown' : `${Math.round(value)} tok/verified`);

function formatLanes(report: LaneRewardV1): string {
  const notes = [report.source === 'healthy' ? null : `source ${report.source}`,
    report.truncated ? 'truncated' : null].filter(note => note !== null).join(', ');
  const header = `fleet lane-reward: ${report.attempts} attempts, ${report.scored} scored, ` +
    `${report.unscored} unscored, mean reward ${reward(report.meanReward)}, ` +
    `cost/verified ${cost(report.tokensPerVerifiedResult)}` +
    (notes === '' ? '' : ` (${notes})`);
  return [header, ...report.lanes.map(lane =>
    `${lane.lane}: ${lane.attempts} attempts, ${lane.scored} scored, ${lane.unscored} unscored, ` +
    `mean reward ${reward(lane.meanReward)}, ${lane.tokensMeasured} tok measured, ` +
    `${lane.verifiedResults} verified, cost/verified ${cost(lane.tokensPerVerifiedResult)}`)].join('\n');
}

export async function cmdFleetLaneReward(args: string[], deps?: Partial<LaneRewardDeps>): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    process.stdout.write(`${usage}\n`);
    return 0;
  }
  let json = false;
  let jobs: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--json' && !json) json = true;
    else if (arg === '--jobs' && jobs === undefined && i + 1 < args.length && !args[i + 1]!.startsWith('--')) jobs = args[++i];
    // --json can sit after the flag that fails, so the usage refusal reads it
    // off raw argv — the same rule the sibling fleet read verbs follow. The
    // rollup only reads the jobs ledger, so the envelope carries readOnly.
    else {
      if (args.includes('--json')) process.stdout.write(`${JSON.stringify({ schemaVersion: 1, command: 'lane-reward', readOnly: true,
        error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet lane-reward --help' } })}\n`);
      process.stderr.write(`${usage}\n`); return 2;
    }
  }
  const report = await readLaneReward({ jobsPath: jobs, deps });
  if (report.source === 'missing') {
    if (json) process.stdout.write(`${JSON.stringify(report)}\n`);
    else process.stderr.write('error: jobs ledger unavailable\n');
    return 1;
  }
  process.stdout.write(json ? `${JSON.stringify(report)}\n` : `${formatLanes(report)}\n`);
  return 0;
}
