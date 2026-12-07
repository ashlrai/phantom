/** `phm metrics rate [--rate N] [--limit N] [--json]`: caller-driven sampled grading of merged PRs into pr.rated rows. Logic lives in core/metrics/pr-rating.ts. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  PR_RATING_DEFAULT_LIMIT, PR_RATING_DEFAULT_RATE, rateMergedPrs,
  type PrRatingGh, type PrRatingResult, type RateMergedPrsOptions,
} from '../core/metrics/pr-rating.js';
import { localModelRater, type Rater } from '../core/metrics/raters.js';
import type { TelemetryEvent } from '../core/metrics/telemetry.js';

const execFileAsync = promisify(execFile);

const USAGE = `Usage: phm metrics rate [--rate N] [--limit N] [--json]
Grade unjudged merged PRs and append pr.rated telemetry rows (the caller-driven
surface docs/architecture/metrics.md describes; nothing runs automatically).
Candidates are the distinct repo#number keys of pr.merged rows in
~/.ashlr/metrics/events.jsonl, oldest first. A PR that already carries an
llm-judge rating is skipped; a human rating does not block. --rate (0 to 1,
default ${PR_RATING_DEFAULT_RATE}) is the deterministic sampled() gate every
install shares; --limit (1 to 1000, default ${PR_RATING_DEFAULT_LIMIT}) caps gh
fetches — and therefore model calls — per run.
Each candidate costs one 'gh pr view --json title,body' read; a missing or
failing gh, an unparseable reply or a title-less PR is skipped, never rated on
guesses. Grading runs through the model router (auto route, bulk task, low
difficulty) via localModelRater; rater and recordEvent failures are dropped and
counted. --json prints the PrRatingResult counts.
Exit 0 ok, 1 journal unreadable or write failure, 2 bad usage.`;

/** `gh` stdout or null on any failure — the same reader shape metrics loop-collect uses. */
const ghDefault: PrRatingGh = async (args) => {
  try {
    return (await execFileAsync('gh', args, { timeout: 30_000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' })).stdout;
  } catch { return null; }
};

/** One routed completion for the rater prompt; throws when no seat answered so gradeBatch drops the PR. */
const routerComplete = async (prompt: string): Promise<string> => {
  const { completeViaRouter } = await import('../core/router-gateway/index.js');
  const routed = await completeViaRouter({
    model: 'auto', task: 'bulk', difficulty: 'low',
    system: 'You output exactly the requested format and nothing else.',
    prompt, maxOutputTokens: 200, signal: AbortSignal.timeout(60_000),
  });
  if (!routed.ok) throw new Error(routed.reason);
  return routed.text;
};

/** The shipped judge: localModelRater's prompt/parse over the router, id naming the route honestly. */
const routerRater = (): Rater => ({ ...localModelRater(routerComplete), id: 'router-auto' });

export interface CmdMetricsRateDeps {
  out?: (line: string) => void;
  err?: (line: string) => void;
  gh?: PrRatingGh;
  rater?: Rater;
  events?: readonly TelemetryEvent[];
  readEvents?: () => readonly TelemetryEvent[];
  record?: RateMergedPrsOptions['record'];
}

function parseRate(value: string | undefined): number | null {
  if (value === undefined || !/^\d+(?:\.\d+)?$/.test(value)) return null;
  const rate = Number(value);
  return rate >= 0 && rate <= 1 ? rate : null;
}

function parseLimit(value: string | undefined): number | null {
  if (value === undefined || !/^\d+$/.test(value)) return null;
  const limit = Number(value);
  return Number.isSafeInteger(limit) && limit >= 1 && limit <= 1000 ? limit : null;
}

function rateText(r: PrRatingResult): string {
  if (r.state === 'journal-unreadable') return 'metrics rate: telemetry journal unreadable — no ratings attempted';
  return [
    `metrics rate: ${r.rated} pr.rated row(s) recorded`,
    `${r.merged} merged PR(s) in journal · ${r.alreadyRated} already llm-judge rated · ${r.sampled} fetched · ${r.fetchFailed} fetch failed · ${r.dropped} dropped`,
    `bounds: rate ${r.rate}, limit ${r.limit}`,
  ].join('\n');
}

export async function cmdMetricsRate(args: string[], deps: CmdMetricsRateDeps = {}): Promise<number> {
  const out = deps.out ?? console.log, err = deps.err ?? console.error;
  if (args.includes('--help') || args.includes('-h')) { out(USAGE); return 0; }
  const json = args.includes('--json');
  const positional = args.filter((a) => a !== '--json');
  let rate = PR_RATING_DEFAULT_RATE, limit = PR_RATING_DEFAULT_LIMIT;
  for (let i = 0; i < positional.length; i++) {
    const flag = positional[i], value = positional[i + 1];
    if (flag === '--rate' && value !== undefined && !value.startsWith('-')) {
      const parsed = parseRate(value);
      if (parsed === null) { err(`phm metrics rate: --rate takes a number from 0 to 1.\n${USAGE}`); return 2; }
      rate = parsed; i++;
    } else if (flag === '--limit' && value !== undefined && !value.startsWith('-')) {
      const parsed = parseLimit(value);
      if (parsed === null) { err(`phm metrics rate: --limit takes a whole number from 1 to 1000.\n${USAGE}`); return 2; }
      limit = parsed; i++;
    } else { err(USAGE); return 2; }
  }
  try {
    const result = await rateMergedPrs({
      rate, limit,
      gh: deps.gh ?? ghDefault,
      rater: deps.rater ?? routerRater(),
      ...(deps.events !== undefined ? { events: deps.events } : {}),
      ...(deps.readEvents !== undefined ? { readEvents: deps.readEvents } : {}),
      ...(deps.record !== undefined ? { record: deps.record } : {}),
    });
    if (json) out(JSON.stringify(result, null, 2));
    else out(rateText(result));
    return result.state === 'journal-unreadable' ? 1 : 0;
  } catch (error) {
    err(`phm metrics rate: ${error instanceof Error ? error.message : 'rating failed'}`);
    return 1;
  }
}
