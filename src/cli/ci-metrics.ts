/** `phm ci-metrics` — per-repo daily turn-time (red→green) metrics.
 *
 * Reads GitHub Actions schedule runs, matches red (failing) runs to the
 * next green (passing) one, and computes `daily_ttg_s` (seconds).
 *
 * Writes `~/.ashlr/ci-metrics.json` with the computed results.
 * Target: 7200s (2 hours).
 */
import { computeDailyTtgS, loadExistingMetrics, mergeCiMetrics, saveMetrics, DAILY_TTG_TARGET_S } from '../core/ci-metrics.js';
import { cliErrorMessage, reportCliError } from './errors.js';

const USAGE = 'usage: phm ci-metrics [--json]';

export async function cmdCiMetrics(args: string[], deps: { gh?: (args: string[]) => Promise<string> } = {}): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { console.log(USAGE); return 0; }
  const json = args.includes('--json');
  const extra = args.filter(a => a !== '--json');
  if (extra.length > 0) { console.error(USAGE); return 2; }
  try {
    const repos = await computeDailyTtgS(deps.gh as (args: string[]) => Promise<string>);
    const existing = await loadExistingMetrics();
    const metrics = mergeCiMetrics(existing, repos, new Date().toISOString());
    const written = await saveMetrics(metrics);
    if (json) console.log(JSON.stringify({ ...metrics, path: written }, null, 2));
    else {
      console.log(`Wrote ${written}`);
      const reposList = Object.values(metrics.repos);
      const flagged = reposList.filter(r => r.daily_ttg_s !== null && r.daily_ttg_s > DAILY_TTG_TARGET_S);
      if (flagged.length > 0) {
        console.log(`\nFlagged (exceeds ${DAILY_TTG_TARGET_S}s target):`);
        for (const r of flagged) console.log(`  ${r.repo}: ${r.daily_ttg_s}s`);
      } else {
        console.log('All repos within ' + DAILY_TTG_TARGET_S + 's target.');
      }
    }
    return 0;
  } catch (err) {
    reportCliError(
      `Could not compute CI metrics (${cliErrorMessage(err)}). ` +
      'The read shells out to `gh` — check `gh auth status`, then retry (`phm --debug ci-metrics` for a stack trace).',
      err,
    );
    return 1;
  }
}
