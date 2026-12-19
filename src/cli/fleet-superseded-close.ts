/**
 * `ashlr fleet superseded-close` — close open fleet bridge PRs whose recut
 * already merged. Dry run by default: without --apply it prints the close
 * plan and never runs gh. With --apply it closes one PR at a time
 * (`gh pr close <N> --repo ashlrai/phantom --comment <comment>`), stops at
 * the first non-zero exit and appends every attempt to
 * <runsDir>/queue/superseded-closes.jsonl.
 *
 * The gh listing, its transport and the job-prompt reader are the shared ones
 * in src/core/fleet/superseded-read.ts, so this verb, `fleet superseded` and
 * the Verse read cannot drift.
 */
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CloudGh } from '../core/cloud/pr-actions.js';
import { closeSupersededPrs, planSupersededClose, supersededCloseLimit, type SupersededCloseResult, type SupersededCloseRunner } from '../core/fleet/superseded-close.js';
import type { MergedFleetPr, OpenFleetPr } from '../core/fleet/superseded-prs.js';
import {
  defaultSupersededGh as defaultGh, listFleetPrs as listPrs, readSupersededPrompts as readPrompts,
  SUPERSEDED_REPO as REPO,
} from '../core/fleet/superseded-read.js';
import { defaultGitRunner } from '../core/verse/git-ops.js';

const USAGE = 'Usage: ashlr fleet superseded-close [--apply] [--limit N] [--json]';

const defaultRunner: SupersededCloseRunner = async (file, args) => {
  const result = await defaultGitRunner(file === 'git' ? 'git' : 'gh', args, {
    cwd: tmpdir(), timeoutMs: 60_000, maxStdoutBytes: 4 * 1024 * 1024,
  });
  return {
    code: result.code ?? 1,
    stdout: result.stdout,
    stderr: result.stderr || (result.missing ? 'gh binary not found' : result.timedOut ? 'gh timed out' : ''),
  };
};

const defaultRunsDir = (): string => join(homedir(), '.ashlr-runs');

export interface FleetSupersededCloseDeps {
  gh?: CloudGh;
  prompts?: () => Promise<ReadonlyMap<string, string>>;
  runner?: SupersededCloseRunner;
  runsDir?: string;
  now?: () => number;
}

interface ParsedArgs { apply: boolean; json: boolean; limit?: number }

function parseArgs(args: readonly string[]): ParsedArgs | 'help' | null {
  const out: ParsedArgs = { apply: false, json: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') return 'help';
    if (arg === '--apply') out.apply = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--limit') {
      const value = args[++i];
      if (value === undefined || !/^\d+$/.test(value)) return null;
      out.limit = Number(value);
    } else return null;
  }
  return out;
}

export async function cmdFleetSupersededClose(args: string[], deps: FleetSupersededCloseDeps = {}): Promise<number> {
  const parsed = parseArgs(args);
  if (parsed === 'help') { console.log(USAGE); return 0; }
  if (parsed === null) {
    process.stderr.write(`${USAGE}\n`); return 2;
  }
  let open: OpenFleetPr[];
  let merged: MergedFleetPr[];
  try {
    const gh = deps.gh ?? defaultGh;
    [open, merged] = await Promise.all([listPrs(gh, 'open'), listPrs(gh, 'merged')]);
  } catch {
    process.stderr.write('fleet superseded-close: backlog unavailable\n'); return 1;
  }
  let prompts: ReadonlyMap<string, string>;
  try { prompts = await (deps.prompts ?? readPrompts)(); }
  catch { process.stderr.write('fleet superseded-close: prompts unavailable\n'); return 1; }
  const rows = planSupersededClose(open, merged, prompts);
  let result: SupersededCloseResult;
  try {
    result = await closeSupersededPrs(rows, {
      apply: parsed.apply,
      limit: parsed.limit,
      runner: deps.runner ?? defaultRunner,
      runsDir: deps.runsDir ?? defaultRunsDir(),
      now: deps.now,
    });
  } catch {
    process.stderr.write('fleet superseded-close: close failed\n'); return 1;
  }
  const limit = supersededCloseLimit(parsed.limit);
  if (parsed.json) {
    console.log(JSON.stringify({
      repo: REPO, apply: parsed.apply, limit,
      attempted: result.attempted, closed: result.closed, failed: result.failed,
      total: result.rows.length, rows: result.rows,
      ...(result.error === undefined ? {} : { error: result.error }),
    }));
  } else if (!parsed.apply) {
    for (const row of result.rows) console.log(`#${row.number} ${row.title} -> merged #${row.supersededBy}`);
    if (result.rows.length === 0) console.log('No superseded fleet PRs.');
    if (result.rows.length > limit) console.log(`Plan has ${result.rows.length} rows; --apply closes at most ${limit}.`);
    console.log('dry run: add --apply to close');
  } else {
    const attemptedRows = result.rows.slice(0, result.attempted);
    for (const row of attemptedRows.slice(0, result.closed)) console.log(`closed #${row.number}`);
    if (result.failed > 0) console.log(`failed #${attemptedRows.at(-1)?.number}: ${result.error ?? 'unknown error'}`);
    console.log(`closed ${result.closed}, failed ${result.failed}; ${result.rows.length - result.attempted} not attempted`);
  }
  return result.failed > 0 ? 1 : 0;
}
