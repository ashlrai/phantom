/** `ashlr fleet lane-model-drift` — RQ-PHX-LANEMODELDRIFT18: which lane models
 * in <runsDir>/models.json the Phantom catalog does not know — a typo, a
 * retired id, or a release it has not caught up with. Read-only; never writes.
 * Exits 1 when any resolved model is unknown so the planner can act on it. */
import { isAbsolute } from 'node:path';
import { rejectUnknownOptions } from './args.js';
import { makeColors, isTty, pad } from './ui.js';
import { getLaneModelSnapshot } from '../core/fleet/lane-models.js';
import { laneModelDrift, type LaneModelDriftReport } from '../core/fleet/lane-model-drift.js';
import { KNOWN_MODELS } from '../core/run/model-catalog.js';

const { red } = makeColors(isTty());
const USAGE = 'usage: ashlr fleet lane-model-drift [--all] [--json] [--runs-dir <abs>] [--models <abs>]';

/** Pure, no-color render — unit-testable without I/O. */
export function formatLaneModelDrift(report: LaneModelDriftReport, all = false): string {
  const rows = all ? report.rows : report.rows.filter(r => r.status !== 'known');
  const LT = Math.max(0, ...rows.map(r => r.lane.length + r.tier.length + 1));
  const M = Math.max(0, ...rows.map(r => r.model.length));
  const lines = rows.map(r =>
    `${pad(`${r.lane}.${r.tier}`, LT)}  ${pad(r.model, M)}  ${r.status}  via ${r.via}`);
  const c = report.counts;
  lines.push(`total: ${report.rows.length} resolved — ${c.known} known, ${c.historical} historical, ${c.unknown} unknown`);
  const m = report.sources.models, j = report.sources.launches;
  lines.push(`sources: models.json ${m.state}${m.state === 'missing' ? '' : ` (${m.entries} entries)`}` +
    ` · jobs.jsonl ${j.state}${j.state === 'missing' ? '' : ` (${j.launches} launches${j.dropped ? `, ${j.dropped} dropped` : ''})`}`);
  return lines.join('\n');
}

export async function cmdFleetLaneModelDrift(args: string[]): Promise<number> {
  // --help prints usage and exits 0 without reading, the same contract every
  // sibling lane verb keeps — without it the flag fell into the unknown-option
  // refusal and `phm fleet lane-model-drift --help` exited 2.
  if (args.includes('--help') || args.includes('-h')) { console.log(USAGE); return 0; }
  // --json can sit after the flag that fails, so the usage refusal reads it
  // off raw argv — the same rule the sibling fleet read verbs follow. The
  // drift report is read-only, so the envelope carries readOnly.
  const refuse = (message: string): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'lane-model-drift', readOnly: true,
      error: { code: 'usage', message: `fleet lane-model-drift: ${message}`, fix: 'Run: phm fleet lane-model-drift --help' } }));
    process.stderr.write(red('error: ') + `fleet lane-model-drift: ${message}\n${USAGE}\n`);
    return 2;
  };
  const bad = rejectUnknownOptions(args, { flags: ['--all', '--json'], values: ['--runs-dir', '--models'] });
  if (bad) return refuse(bad.message);
  const opts: { runsDir?: string; modelsPath?: string } = {};
  for (const [flag, key] of [['--runs-dir', 'runsDir'], ['--models', 'modelsPath']] as const) {
    const at = args.indexOf(flag);
    if (at < 0) continue;
    const value = args[at + 1];
    if (!value || !isAbsolute(value)) return refuse(`${flag} requires an absolute path`);
    opts[key] = value;
  }
  const report = laneModelDrift(await getLaneModelSnapshot(opts), KNOWN_MODELS);
  console.log(args.includes('--json') ? JSON.stringify(report) : formatLaneModelDrift(report, args.includes('--all')));
  return report.counts.unknown > 0 ? 1 : 0;
}
