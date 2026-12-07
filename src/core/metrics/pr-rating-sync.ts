/**
 * pr-rating-sync.ts — the daemon-side scheduler for the `pr.rated` producer.
 *
 * metrics/pr-rating.ts (the caller-driven `phm metrics rate` surface) folds
 * unjudged `pr.merged` telemetry rows into sampled `pr.rated` rows through
 * gradeBatch — but nothing ran it on a cadence, so the rating blend in
 * scoring.quality() only moved when a human invoked the verb. This module is
 * the off-tick job's entry point: it resolves the producer, wires the same
 * gh reader and router-backed localModelRater the CLI uses, and invokes
 * rateMergedPrs under daemon-bounded rate/limit.
 *
 * THE PRODUCER IS A SIBLING CHANGE. pr-rating.ts lands separately; until it
 * does, the lazy import resolves null and the sync reports
 * 'producer-missing' — the off-tick job surfaces that as `skipped`, never a
 * tick failure, and never a guessed rating. The import uses a computed
 * specifier on purpose: a literal `import('./pr-rating.js')` would not
 * compile on a tree where the module has not landed yet, while the runtime
 * resolution is identical once it does.
 *
 * Honesty rules, same as every telemetry producer:
 *   - Never throws. Journal, gh, router and writer failures come back in
 *     the result (or inside rateMergedPrs's own counts); the job is
 *     best-effort and single-flight via launchOffTickJob.
 *   - No fabricated evidence. gh misses and rater drops are counted by the
 *     producer, never converted into ratings; a missing producer is
 *     reported, not papered over.
 *   - Bounded spend. The daemon passes a smaller fetch limit than the CLI
 *     default and the same deterministic sampled() gate every install
 *     shares, so autonomous runs cannot outrun the manual verb's per-run
 *     bound; llm-judge dedup inside the producer keeps each PR rated once.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { localModelRater, type Rater } from './raters.js';

const execFileAsync = promisify(execFile);

/** Fetches one merged PR's title/body per candidate; null on any gh failure (the CLI's reader shape). */
export type PrRatingGh = (args: string[]) => Promise<string | null>;

/**
 * The slice of metrics/pr-rating.ts this sync consumes. Declared structurally
 * so this module compiles whether or not the sibling producer has landed;
 * a module that exports a different shape simply fails the typeof check and
 * reports 'producer-missing' rather than mis-calling it.
 */
export interface PrRatingProducer {
  rateMergedPrs(opts: {
    gh: PrRatingGh;
    rater: Rater;
    rate?: number;
    limit?: number;
  }): Promise<Record<string, unknown>>;
}

export type PrRatingProducerLoader = () => Promise<PrRatingProducer | null>;

/**
 * Per-run fetch bound for the autonomous cadence — smaller than the CLI's
 * default so a daemon tick never rivals a caller-driven batch; the sampled()
 * gate and llm-judge dedup keep coverage complete over successive runs.
 */
export const PR_RATING_SYNC_LIMIT = 5;
/** Deterministic sample gate: every eligible merge is eventually rated (dedup makes each once-ever). */
export const PR_RATING_SYNC_RATE = 1;

export interface PrRatingSyncOptions {
  signal?: AbortSignal;
  /** Producer module loader; defaults to the guarded lazy import of ./pr-rating.js. */
  loadProducer?: PrRatingProducerLoader;
  /** gh reader override (tests); defaults to a bounded `gh` execFile reader. */
  gh?: PrRatingGh;
  /** Judge override (tests); defaults to localModelRater over the model router, id 'router-auto'. */
  rater?: Rater;
  /** Sample gate override; defaults to PR_RATING_SYNC_RATE. */
  rate?: number;
  /** Fetch bound override; defaults to PR_RATING_SYNC_LIMIT. */
  limit?: number;
}

export interface PrRatingSyncResult {
  /** 'producer-missing' until metrics/pr-rating.ts ships; 'ok' after a producer run; 'error' if the producer call itself failed. */
  state: 'producer-missing' | 'ok' | 'error';
  /** One-line reason for non-ok states. */
  detail?: string;
  /** The producer's own result counts, passed through untouched when present. */
  rating?: Record<string, unknown>;
}

/** Default producer loader: resolves the sibling module when present, null when it has not landed. */
const defaultLoadProducer: PrRatingProducerLoader = async () => {
  const specifier = './pr-rating.js';
  const mod: unknown = await import(specifier).then((m) => m, () => null);
  if (mod === null || typeof mod !== 'object') return null;
  const rateMergedPrs = (mod as { rateMergedPrs?: unknown }).rateMergedPrs;
  if (typeof rateMergedPrs !== 'function') return null;
  return { rateMergedPrs: rateMergedPrs as PrRatingProducer['rateMergedPrs'] };
};

/** `gh` stdout or null on any failure — identical bounds to the CLI reader. */
const ghDefault: PrRatingGh = async (args) => {
  try {
    return (await execFileAsync('gh', args, { timeout: 30_000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' })).stdout;
  } catch { return null; }
};

/** One routed completion for the rater prompt; throws when no seat answered so gradeBatch drops the PR. */
const routerComplete = async (prompt: string): Promise<string> => {
  const { completeViaRouter } = await import('../router-gateway/index.js');
  const routed = await completeViaRouter({
    model: 'auto', task: 'bulk', difficulty: 'low',
    system: 'You output exactly the requested format and nothing else.',
    prompt, maxOutputTokens: 200, signal: AbortSignal.timeout(60_000),
  });
  if (!routed.ok) throw new Error(routed.reason);
  return routed.text;
};

/** The shipped judge: localModelRater's prompt/parse over the router — the same id the CLI stamps as agent attribution. */
const routerRater = (): Rater => ({ ...localModelRater(routerComplete), id: 'router-auto' });

/**
 * Run one bounded rating pass. Never throws: a missing producer reports
 * 'producer-missing', a producer failure reports 'error', and a completed
 * pass reports 'ok' with the producer's own counts. `signal` is accepted
 * for the off-tick contract; the producer's own gh/router timeouts bound
 * the work when the phase deadline detaches it.
 */
export async function syncPrRating(opts: PrRatingSyncOptions = {}): Promise<PrRatingSyncResult> {
  const load = opts.loadProducer ?? defaultLoadProducer;
  let producer: PrRatingProducer | null;
  try {
    producer = await load();
  } catch {
    producer = null;
  }
  if (producer === null || typeof producer.rateMergedPrs !== 'function') {
    return { state: 'producer-missing', detail: 'metrics/pr-rating.ts has not shipped' };
  }
  try {
    const rating = await producer.rateMergedPrs({
      gh: opts.gh ?? ghDefault,
      rater: opts.rater ?? routerRater(),
      rate: opts.rate ?? PR_RATING_SYNC_RATE,
      limit: opts.limit ?? PR_RATING_SYNC_LIMIT,
    });
    return { state: 'ok', ...(rating && typeof rating === 'object' ? { rating } : {}) };
  } catch (err) {
    return { state: 'error', detail: err instanceof Error ? err.message : String(err) };
  }
}
