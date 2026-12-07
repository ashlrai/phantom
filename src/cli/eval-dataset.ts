/**
 * `phm eval dataset` — fold live fleet evidence into a router-eval.v1
 * dataset for `phm eval router` / `phm eval prompts`.
 *
 * Default mode reads <runsDir>/metrics/jobs.jsonl (+ api-spend,
 * work-market, empty-tags, merge-events) through the same bounded,
 * unknown-preserving fold `phm router outcomes` uses, maps each job onto
 * a dataset line (src/core/eval/router-dataset.ts) and writes the JSONL.
 *
 * `--prompt-arms` instead folds trajectory records — the fleet-loop
 * dispatch population that carries RouteSnapshot.promptVariant stamps —
 * into a dataset whose candidates are prompt-variant arms and whose
 * lines carry `prompt_class_id` (src/core/eval/prompt-arm-dataset.ts), so
 * `phm eval prompts` attributes live outcomes per arm. Real outcomes
 * only: counterfactual arms are never invented, so a replayed policy
 * that changes a decision counts it unobserved — the same honesty rule
 * the frozen benchmark keeps. Read-only; writes only the --out file.
 */

import { readFileSync, writeFileSync } from 'node:fs';

import { listTrajectoryRecords, type TrajectoryRecord } from '../core/autonomy/trajectory-records.js';
import { foldRouterEvalDataset, routerEvalDatasetText } from '../core/eval/router-dataset.js';
import {
  promptArmDatasetText,
  trajectoryPromptArmDatasetJobs,
} from '../core/eval/prompt-arm-dataset.js';
import {
  PROMPT_AB_DEFAULT_SPEC,
  parsePromptExperimentSpec,
  type PromptExperimentSpec,
} from '../core/eval/prompt-variants.js';
import { readRouterOutcomes, type RouterOutcomeRead } from '../core/router/outcomes.js';
import { isEvalHelpArgs, parseStrictEvalFlags } from './eval-cli-helpers.js';

const USAGE = `Usage: phm eval dataset [--runs-dir <dir>] [--lane <lane>] [--out <jobs.jsonl>] [--json]
       phm eval dataset --prompt-arms [--spec <experiment.json>] [--window-hours <h>] [--limit <n>] [--out <jobs.jsonl>] [--json]

  Folds fleet evidence into a router-eval.v1 dataset that 'phm eval
  router' and 'phm eval prompts' can replay. Default mode folds the jobs
  ledger outcome population; --prompt-arms folds trajectory records whose
  dispatches ran under a prompt-variant experiment (the live fleet loop),
  stamping each line with the recorded prompt_class_id so 'phm eval
  prompts' groups cohorts by dispatch-time classification. Prints the
  dataset JSONL to stdout unless --out is given; --json prints the fold
  summary (source states and outcome counts) instead.`;

/** Defaults sized for cohort evidence: the trajectory window is bounded
 * to ~31 daily partitions internally, so 720h is the widest useful read. */
const PROMPT_ARM_WINDOW_HOURS = 720;
const PROMPT_ARM_LIMIT = 2000;

export interface EvalDatasetCliDeps {
  readOutcomes?: (opts: { runsDir?: string; lane?: string; authorityEvidence?: null }) => Promise<RouterOutcomeRead>;
  listTrajectories?: (opts: { windowHours?: number; limit?: number; asOfMs?: number }) => TrajectoryRecord[];
  readFile?: (path: string) => string;
  writeFile?: (path: string, text: string) => void;
  out?: (text: string) => void;
  err?: (text: string) => void;
  now?: () => Date;
}

interface ParsedArgs {
  runsDir?: string;
  lane?: string;
  out?: string;
  json: boolean;
  promptArms: boolean;
  spec?: string;
  windowHours?: number;
  limit?: number;
  usageError?: string;
}

function parsePositiveNumber(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function parseArgs(args: string[]): ParsedArgs {
  const { booleans, values, usageError } = parseStrictEvalFlags(args, {
    booleans: { '--json': 'json', '--prompt-arms': 'promptArms' },
    values: {
      '--runs-dir': 'runsDir', '--lane': 'lane', '--out': 'out',
      '--spec': 'spec', '--window-hours': 'windowHours', '--limit': 'limit',
    },
  });
  const windowHours = parsePositiveNumber(values.windowHours);
  const limit = parsePositiveNumber(values.limit);
  let argError = usageError;
  if (argError === undefined && values.windowHours !== undefined && windowHours === undefined) {
    argError = '--window-hours requires a positive number';
  }
  if (argError === undefined && values.limit !== undefined && (limit === undefined || !Number.isSafeInteger(limit))) {
    argError = '--limit requires a positive integer';
  }
  if (argError === undefined && booleans.promptArms && (values.runsDir !== undefined || values.lane !== undefined)) {
    argError = '--prompt-arms reads trajectory records; --runs-dir and --lane apply to the jobs-ledger fold only';
  }
  return {
    ...values,
    json: booleans.json,
    promptArms: booleans.promptArms,
    windowHours,
    limit,
    usageError: argError,
  };
}

export async function cmdEvalDataset(args: string[], overrides: EvalDatasetCliDeps = {}): Promise<number> {
  const deps: Required<EvalDatasetCliDeps> = {
    readOutcomes: (opts) => readRouterOutcomes({ ...opts, authorityEvidence: null }),
    listTrajectories: (opts) => listTrajectoryRecords(opts),
    readFile: (path) => readFileSync(path, 'utf8'),
    writeFile: (path, text) => writeFileSync(path, text),
    out: console.log,
    err: console.error,
    now: () => new Date(),
    ...overrides,
  };
  if (isEvalHelpArgs(args)) { deps.out(USAGE); return 0; }
  const parsed = parseArgs(args);
  if (parsed.usageError) { deps.err(`error: ${parsed.usageError}\n${USAGE}`); return 2; }

  if (parsed.promptArms) {
    return promptArmDataset(deps, parsed);
  }

  let read: RouterOutcomeRead;
  try {
    read = await deps.readOutcomes({ runsDir: parsed.runsDir, lane: parsed.lane });
  } catch {
    deps.err('error: could not read the fleet outcome ledgers');
    return 1;
  }
  if (read.state !== 'read') {
    deps.err(`error: jobs ledger ${read.state} — no dataset to fold`);
    return 1;
  }

  const computation = foldRouterEvalDataset(read.outcomes);
  const text = routerEvalDatasetText(computation, deps.now());

  if (parsed.out !== undefined) {
    try {
      deps.writeFile(parsed.out, text);
    } catch {
      deps.err('error: could not write the dataset file');
      return 1;
    }
  }

  if (parsed.json) {
    deps.out(JSON.stringify({
      schema: 'phm.eval-dataset.v1',
      jobs: computation.jobs.length,
      unattributed: computation.unattributed,
      counts: computation.counts,
      sources: {
        jobs: { state: read.state, truncated: read.truncated },
        eval: read.eval_state,
        spend: { state: read.spend_state, truncated: read.spend_truncated },
        market: { state: read.market_state, truncated: read.market_truncated },
        emptyTags: { state: read.empty_tag_state, truncated: read.empty_tag_truncated },
        mergeEvents: { state: read.merge_events_state, truncated: read.merge_events_truncated },
        redMaster: { state: read.red_master_state, truncated: read.red_master_truncated },
        revertLedger: read.revert_ledger_state,
        authority: read.authority_state,
        reward: { state: read.reward_state, truncated: read.reward_truncated },
        launchCost: { state: read.launch_cost_state, truncated: read.launch_cost_truncated },
        crossReview: { state: read.cross_review_state, truncated: read.cross_review_truncated },
        reviewSignal: { state: read.review_signal_state, truncated: read.review_signal_truncated },
        jobCost: { state: read.job_cost_state, truncated: read.job_cost_truncated },
      },
      written: parsed.out ?? null,
    }, null, 2));
    return 0;
  }

  if (parsed.out === undefined) deps.out(text.trimEnd());
  else deps.out(`wrote ${computation.jobs.length} job lines to ${parsed.out}`);
  return 0;
}

function promptArmDataset(
  deps: Required<EvalDatasetCliDeps>,
  parsed: ParsedArgs,
): number {
  let spec: PromptExperimentSpec = PROMPT_AB_DEFAULT_SPEC;
  if (parsed.spec !== undefined) {
    try {
      spec = parsePromptExperimentSpec(JSON.parse(deps.readFile(parsed.spec)));
    } catch {
      deps.err('error: could not read or parse the prompt experiment spec');
      return 1;
    }
  }

  const windowHours = parsed.windowHours ?? PROMPT_ARM_WINDOW_HOURS;
  const limit = parsed.limit ?? PROMPT_ARM_LIMIT;
  let records: TrajectoryRecord[];
  try {
    records = deps.listTrajectories({ windowHours, limit, asOfMs: deps.now().getTime() });
  } catch {
    deps.err('error: could not read the trajectory records');
    return 1;
  }

  const computation = trajectoryPromptArmDatasetJobs(records, spec);
  const text = promptArmDatasetText(computation, deps.now());

  if (parsed.out !== undefined) {
    try {
      deps.writeFile(parsed.out, text);
    } catch {
      deps.err('error: could not write the dataset file');
      return 1;
    }
  }

  if (parsed.json) {
    deps.out(JSON.stringify({
      schema: 'phm.eval-dataset.v1',
      mode: 'prompt-arms',
      jobs: computation.emitted,
      considered: computation.considered,
      counts: computation.counts,
      skipped: computation.skipped,
      trajectories: { windowHours, limit },
      written: parsed.out ?? null,
    }, null, 2));
    return 0;
  }

  if (parsed.out === undefined) deps.out(text.trimEnd());
  else deps.out(`wrote ${computation.emitted} prompt-arm job lines to ${parsed.out}`);
  return 0;
}
