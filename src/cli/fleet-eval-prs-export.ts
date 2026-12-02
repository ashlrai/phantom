/**
 * `phm fleet eval-prs-export` — produce `<runs>/metrics/eval-prs.json`,
 * the gh-shaped merged-PR export dispatchd's per-tick eval-report probe
 * feeds `phm fleet eval-report --prs` (and through it the fleet
 * controller's post-merge quality weights). Dry run by default; --apply
 * publishes the file atomically. See src/core/fleet/eval-prs-export.ts
 * for the field choice and honesty rules.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_EVAL_PRS_DAYS,
  DEFAULT_EVAL_PRS_LIMIT,
  MAX_EVAL_PRS_REPOS,
  exportEvalPrs,
  type EvalPrsGhRunner,
} from '../core/fleet/eval-prs-export.js';

const usage = `Usage: phm fleet eval-prs-export [--repo owner/name]... [--runs-dir <abs>] [--days <n>] [--limit <n>] [--apply] [--json]

Produce the gh-shaped merged-PR export at <runs>/metrics/eval-prs.json
(default runs dir: $ASHLR_RUNS_DIR or ~/.ashlr-runs) that dispatchd's
eval-report probe and 'phm fleet eval-report --prs' consume. One bounded
'gh pr list --state merged' read per repo; rows pass through verbatim.

  --repo owner/name   Repo to export; repeatable (max ${MAX_EVAL_PRS_REPOS}).
                      Omitted: the fleet surface discoverFleetRepos finds.
  --runs-dir <abs>    Runs directory (default: $ASHLR_RUNS_DIR, else ~/.ashlr-runs).
  --days <n>          merged:>= look-back, 1-90 (default ${DEFAULT_EVAL_PRS_DAYS}).
  --limit <n>         gh --limit per repo, 1-1000 (default ${DEFAULT_EVAL_PRS_LIMIT}).
  --apply             Write the file (default: dry run, writes nothing).
  --json              One fleet.eval-prs-export.v1 JSON object on stdout.

Exit 0 on a successful read (dry-run or written), 2 on bad usage, 1 when
every repo read failed or the write failed. 'missing' means gh is absent.`;

interface Parsed {
  json: boolean;
  repos: string[];
  runsDir: string;
  days?: number;
  limit?: number;
  apply: boolean;
}

function parseArgs(args: string[]): Parsed | null {
  const parsed: Parsed = { json: false, repos: [], runsDir: process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs'), apply: false };
  const take = (i: number): string | null => {
    const value = args[i + 1];
    if (value === undefined || value.startsWith('-')) return null;
    return value;
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') return null;
    if (arg === '--json') { parsed.json = true; continue; }
    if (arg === '--apply') { parsed.apply = true; continue; }
    if (arg === '--repo') {
      const value = take(i);
      if (value === null || parsed.repos.length >= MAX_EVAL_PRS_REPOS) return null;
      parsed.repos.push(value); i++; continue;
    }
    if (arg === '--runs-dir') {
      const value = take(i);
      if (value === null) return null;
      parsed.runsDir = value; i++; continue;
    }
    if (arg === '--days' || arg === '--limit') {
      const value = take(i);
      const n = value === null ? Number.NaN : Number(value);
      if (!Number.isSafeInteger(n) || n < 1) return null;
      if (arg === '--days') { if (n > 90) return null; parsed.days = n; }
      else { if (n > 1000) return null; parsed.limit = n; }
      i++; continue;
    }
    return null;
  }
  return parsed;
}

export interface FleetEvalPrsExportDeps {
  gh?: EvalPrsGhRunner;
  now?: () => Date;
  discoverRepos?: () => Promise<readonly string[]>;
}

export async function cmdFleetEvalPrsExport(args: string[], deps: FleetEvalPrsExportDeps = {}): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(usage);
    return 0;
  }
  const parsed = parseArgs(args);
  if (parsed === null) {
    console.error(`error: invalid fleet eval-prs-export arguments\n${usage}`);
    return 2;
  }
  const report = await exportEvalPrs({
    runsDir: parsed.runsDir,
    repos: parsed.repos.length > 0 ? parsed.repos : undefined,
    days: parsed.days,
    limit: parsed.limit,
    apply: parsed.apply,
    gh: deps.gh,
    now: deps.now,
    discoverRepos: deps.discoverRepos,
  });
  if (parsed.json) {
    console.log(JSON.stringify(report));
  } else {
    const perRepo = report.repos.map((r) => `${r.repo}=${r.state}:${r.rows}`).join(' ');
    console.log(`eval-prs-export ${report.state}: ${report.rows} rows, ${report.bytes} bytes${report.droppedRows > 0 ? `, ${report.droppedRows} oldest dropped` : ''}${report.ignoredRows > 0 ? `, ${report.ignoredRows} unparsed` : ''}${perRepo ? ` [${perRepo}]` : ''}${report.detail ? ` — ${report.detail}` : ''}`);
  }
  if (report.state === 'missing' || report.state === 'error') return 1;
  return 0;
}
