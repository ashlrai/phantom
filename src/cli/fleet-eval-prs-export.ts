/** Preview merged PR evidence for fleet eval-report and publish a complete export only with --apply. */
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  DEFAULT_EVAL_PRS_DAYS, DEFAULT_EVAL_PRS_LIMIT, MAX_EVAL_PRS_REPOS,
  exportEvalPrs, type ExportEvalPrsOptions,
} from '../core/fleet/eval-prs-export.js';

const usage = `Usage: phm fleet eval-prs-export [--repo owner/name]... [--runs-dir <abs>] [--days <n>] [--limit <n>] [--apply] [--json]

Preview merged PR evidence for fleet eval-report. Use --apply to atomically replace
metrics/eval-prs.json after a complete read. The runs directory defaults to
$ASHLR_RUNS_DIR or ~/.ashlr-runs. Repeat --repo up to ${MAX_EVAL_PRS_REPOS} times or omit
it to discover fleet repos. Look back 1–90 days (default ${DEFAULT_EVAL_PRS_DAYS})
with a per-repo row limit of 1–${DEFAULT_EVAL_PRS_LIMIT} (default ${DEFAULT_EVAL_PRS_LIMIT}).
Exit 0 for a complete preview or export, 1 for incomplete evidence or failure,
and 2 for invalid arguments.`;

export async function cmdFleetEvalPrsExport(
  args: string[], deps: Pick<ExportEvalPrsOptions, 'gh' | 'now' | 'discoverRepos'> = {},
): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(usage);
    return 0;
  }
  let input: { json?: boolean; exportOptions: ExportEvalPrsOptions };
  try {
    const { values } = parseArgs({ args, options: {
      repo: { type: 'string', multiple: true }, 'runs-dir': { type: 'string' },
      days: { type: 'string' }, limit: { type: 'string' },
      apply: { type: 'boolean' }, json: { type: 'boolean' },
    } });
    const runsDir = values['runs-dir'] ?? process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs');
    const days = Number(values.days ?? DEFAULT_EVAL_PRS_DAYS);
    const limit = Number(values.limit ?? DEFAULT_EVAL_PRS_LIMIT);
    if (!isAbsolute(runsDir) || (values.repo?.length ?? 0) > MAX_EVAL_PRS_REPOS ||
      !Number.isInteger(days) || days < 1 || days > 90 ||
      !Number.isInteger(limit) || limit < 1 || limit > DEFAULT_EVAL_PRS_LIMIT) {
      throw new Error('Invalid export arguments');
    }
    input = { json: values.json, exportOptions: { runsDir, days, limit, repos: values.repo, apply: values.apply } };
  } catch {
    console.error(usage);
    return 2;
  }

  const controller = new AbortController();
  const abort = () => controller.abort();
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  try {
    const report = await exportEvalPrs({ ...input.exportOptions, ...deps, signal: controller.signal });
    const summary = `eval-prs-export ${report.state}: ${report.rows} rows, ${report.bytes} bytes`;
    console.log(input.json ? JSON.stringify(report) :
      [summary, report.path ?? report.detail].filter(Boolean).join(' — '));
    return report.state === 'written' || report.state === 'dry-run' ? 0 : 1;
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}
