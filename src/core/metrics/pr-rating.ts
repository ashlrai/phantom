/**
 * pr-rating.ts — the caller-driven producer for the `pr.rated` telemetry kind.
 *
 * `metrics/events.jsonl` carries `pr.rated` rows in its event vocabulary and
 * scoring.ts's quality() already blends them in ("when sampled ratings
 * exist, quality = 0.7 × quantitative + 0.3 × mean rating") — but nothing
 * ever wrote them: gradeBatch and the pluggable raters
 * (src/core/metrics/raters.ts) had no caller, so the rating blend was dead
 * code and the capture feed's "PR ratings" family stayed absent. This
 * module is the missing caller the metrics doc always described: "grading
 * is an explicit caller-driven operation … sampled grading after merge".
 * `phm metrics rate` invokes rateMergedPrs; nothing runs automatically.
 *
 * THE RULES, and why:
 *   - MERGED PRs ONLY, FROM THE JOURNAL. Candidates are the distinct
 *     `repo#number` keys of `pr.merged` events already in the telemetry
 *     journal — the same rows pr-telemetry-sync and
 *     outside-pr-telemetry-sync produce. First-seen order is journal
 *     order, so the oldest unjudged merges drain first. `pr.opened`,
 *     `pr.reverted` and manual events that never merged contribute
 *     nothing: a rating judges a shipped change, not an attempt.
 *   - DEDUP IS PER JUDGE CLASS. A PR that already carries an
 *     `llm-judge` rating is skipped — re-running the verb must not pile
 *     model scores onto the same PRs. A `human` rating does NOT block:
 *     the contract's two rater values are distinct judges and quality()
 *     averages every rating recorded, so an honest model judgment still
 *     adds evidence beside a human's. The journal records `rater` as
 *     'human' | 'llm-judge' only — per-rater-model identity is not
 *     recoverable, so llm-judge rows are the dedup boundary.
 *   - SAMPLING IS THE CONTRACT'S. `sampled(pr, rate)` applies the same
 *     deterministic repo#number hash raters.ts designed — every machine
 *     picks the same PRs at the same rate — BEFORE any gh or model work,
 *     so a low rate never pays for fetches it will not grade. `--rate 1`
 *     grades every unjudged merge up to `--limit`.
 *   - TITLE AND BODY COME FROM GITHUB, OR NOT AT ALL. The rater's
 *     RatingInput needs the PR's own words; the journal's PrRef carries
 *     only diff metadata. Each candidate costs one bounded
 *     `gh pr view --json title,body` read through the injected gh seam
 *     (the same reader shape loop-collect uses). A missing gh, a failed
 *     call, a non-JSON reply or a title-less PR is counted fetchFailed
 *     and skipped — a rating is never fabricated from diff stats alone.
 *   - GRADING FAILURES ARE DROPPED. gradeBatch already swallows rater
 *     errors; recordEvent refusals (contract or secret-shape violations)
 *     are counted per row, never raised. One bad PR cannot sink the run.
 *   - ATTRIBUTION IS HONEST. The rating is produced by this verb, not by
 *     the PR's session: sessionId is the `pr-rating:<repo>#<n>`
 *     pseudo-session (the outside-pr-lifecycle convention), agent is the
 *     rater's own id, and `model` stays absent — gradeBatch does not
 *     attribute a completion to a rating under concurrency, so the
 *     field remains unknown rather than guessed.
 *   - BOUNDED AND BEST-EFFORT. `limit` caps gh fetches (and therefore
 *     model calls) per run; the journal read is readTelemetry's own
 *     bounded, contract-validated read — an unreadable journal returns
 *     state 'journal-unreadable' with zero counts rather than throwing.
 */
import { gradeBatch, sampled, type Rater, type RatingInput } from './raters.js';
import {
  readTelemetry, recordEvent,
  type PrRef, type TelemetryEvent, type TelemetryInput,
} from './telemetry.js';

/** The gh JSON fields the rater prompt needs; anything else stays unfetched. */
const GH_VIEW_FIELDS = 'title,body';
/** Backstop on the PR body handed to the rater; localModelRater slices again at 2000. */
const MAX_SUMMARY_CHARS = 20_000;
/** Default fetch bound: gh calls (and at most as many model calls) per run. */
export const PR_RATING_DEFAULT_LIMIT = 10;
/** Default deterministic sample: every unjudged merge is eligible. */
export const PR_RATING_DEFAULT_RATE = 1;
/** gradeBatch's own default; kept explicit so the option is documented. */
export const PR_RATING_DEFAULT_CONCURRENCY = 4;

/** `gh` stdout for `gh <args>`, or null on any failure — the LoopReaders.gh shape. */
export type PrRatingGh = (args: string[]) => Promise<string | null>;

export interface RateMergedPrsOptions {
  /** Journal events; defaults to readTelemetry(). Inject `readEvents` instead to simulate an unreadable journal. */
  events?: readonly TelemetryEvent[];
  /** Journal reader override (tests); a throw maps to state 'journal-unreadable'. Defaults to readTelemetry. */
  readEvents?: () => readonly TelemetryEvent[];
  /** Bounded `gh` reader; required — without it no title/body exists to rate. */
  gh: PrRatingGh;
  /** The judge; its id becomes the event's agent attribution. */
  rater: Rater;
  /** Deterministic sample in [0,1]; default PR_RATING_DEFAULT_RATE (all eligible). */
  rate?: number;
  /** Max gh fetches per run; default PR_RATING_DEFAULT_LIMIT. */
  limit?: number;
  /** gradeBatch worker count; default PR_RATING_DEFAULT_CONCURRENCY. */
  concurrency?: number;
  /** Event writer; defaults to recordEvent. Injectable so tests never touch the journal. */
  record?: (input: TelemetryInput) => TelemetryEvent;
}

export interface PrRatingResult {
  /** 'ok' after a journal read; 'journal-unreadable' when the read itself failed. */
  state: 'ok' | 'journal-unreadable';
  /** Distinct merged PRs the journal carries. */
  merged: number;
  /** Skipped because an llm-judge rating already exists. */
  alreadyRated: number;
  /** Passed the deterministic sample and the fetch bound (gh was called). */
  sampled: number;
  /** gh returned a usable title/body. */
  fetched: number;
  /** gh missing, failed, unparseable or title-less — never rated on guesses. */
  fetchFailed: number;
  /** pr.rated rows recordEvent accepted. */
  rated: number;
  /** Ratings the rater or the writer dropped (rater error, contract refusal). */
  dropped: number;
  /** The bounds this run applied. */
  rate: number;
  limit: number;
}

const ZERO: Omit<PrRatingResult, 'state' | 'rate' | 'limit'> = {
  merged: 0, alreadyRated: 0, sampled: 0, fetched: 0, fetchFailed: 0, rated: 0, dropped: 0,
};

function isCount(value: number, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function validateOptions(opts: RateMergedPrsOptions, rate: number, limit: number, concurrency: number): void {
  if (typeof opts.gh !== 'function') throw new Error('rateMergedPrs requires a gh reader.');
  if (!opts.rater || typeof opts.rater.rate !== 'function' || typeof opts.rater.id !== 'string' || opts.rater.id.trim() === '') {
    throw new Error('rateMergedPrs requires a rater with an id.');
  }
  if (rate < 0 || rate > 1) throw new Error('Sample rate must be between 0 and 1.');
  if (!isCount(limit, 1, 1000)) throw new Error('Limit must be a whole number from 1 to 1000.');
  if (!isCount(concurrency, 1, 64)) throw new Error('Concurrency must be a whole number from 1 to 64.');
}

/** `owner/repo#n` dedup key; repo lowercased so case variants cannot double-rate. */
function prKeyOf(pr: PrRef): string | null {
  if (typeof pr?.repo !== 'string' || typeof pr?.number !== 'number') return null;
  const repo = pr.repo.trim().toLowerCase();
  if (!/^[a-z0-9-]+\/[a-z0-9._-]+$/.test(repo) || !Number.isInteger(pr.number) || pr.number < 1) return null;
  return `${repo}#${pr.number}`;
}

interface Candidate { key: string; pr: PrRef }

/** Distinct merged PRs in first-seen order, minus PRs an llm-judge rating already covers. */
function candidatesOf(events: readonly TelemetryEvent[]): { candidates: Candidate[]; alreadyRated: number; merged: number } {
  const rated = new Set<string>();
  const merged = new Map<string, Candidate>();
  for (const e of events) {
    if (e.kind === 'pr.rated') {
      if (e.rater === 'llm-judge') {
        const key = prKeyOf(e.pr);
        if (key !== null) rated.add(key);
      }
      continue;
    }
    if (e.kind !== 'pr.merged') continue;
    const key = prKeyOf(e.pr);
    if (key === null || merged.has(key)) continue;
    merged.set(key, { key, pr: e.pr });
  }
  const candidates: Candidate[] = [];
  let alreadyRated = 0;
  for (const c of merged.values()) {
    if (rated.has(c.key)) alreadyRated++;
    else candidates.push(c);
  }
  return { candidates, alreadyRated, merged: merged.size };
}

/** Parse `gh pr view --json title,body`; null when the reply is not that shape or has no title. */
function parseGhView(text: string | null): { title: string; summary: string } | null {
  if (text === null) return null;
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { title, body } = raw as Record<string, unknown>;
  if (typeof title !== 'string' || title.trim() === '') return null;
  const summary = typeof body === 'string' ? body.slice(0, MAX_SUMMARY_CHARS) : '';
  return { title: title.trim(), summary };
}

/**
 * Rate unjudged merged PRs and append `pr.rated` rows. Never throws on
 * journal, gh, rater or writer failures — they are counted in the result.
 * Throws only on invalid options (programmer error, same contract as
 * gradeBatch).
 */
export async function rateMergedPrs(opts: RateMergedPrsOptions): Promise<PrRatingResult> {
  const rate = opts.rate ?? PR_RATING_DEFAULT_RATE;
  const limit = opts.limit ?? PR_RATING_DEFAULT_LIMIT;
  const concurrency = opts.concurrency ?? PR_RATING_DEFAULT_CONCURRENCY;
  validateOptions(opts, rate, limit, concurrency);

  let events: readonly TelemetryEvent[];
  try {
    events = opts.events ?? (opts.readEvents ?? readTelemetry)();
  } catch {
    return { state: 'journal-unreadable', rate, limit, ...ZERO };
  }

  const { candidates, alreadyRated, merged } = candidatesOf(events);
  const result: PrRatingResult = {
    state: 'ok', merged, alreadyRated, rate, limit,
    sampled: 0, fetched: 0, fetchFailed: 0, rated: 0, dropped: 0,
  };

  const inputs: RatingInput[] = [];
  const owners = new Map<RatingInput, Candidate>();
  for (const c of candidates) {
    // `sampled` counts gh fetches attempted — the per-run work bound.
    if (result.sampled >= limit) break;
    if (!sampled(c.pr, rate)) continue;
    result.sampled++;
    const hash = c.key.lastIndexOf('#');
    const repo = c.key.slice(0, hash);
    const number = Number(c.key.slice(hash + 1));
    const view = parseGhView(await opts.gh(['pr', 'view', String(number), '--repo', repo, '--json', GH_VIEW_FIELDS]).catch(() => null));
    if (view === null) { result.fetchFailed++; continue; }
    result.fetched++;
    const input: RatingInput = { pr: c.pr, title: view.title, summary: view.summary };
    inputs.push(input);
    owners.set(input, c);
  }

  const write = opts.record ?? recordEvent;
  const graded = await gradeBatch(inputs, opts.rater, { concurrency });
  for (const { input, result: rating } of graded) {
    const owner = owners.get(input);
    if (owner === undefined) { result.dropped++; continue; }
    const key = owner.key;
    try {
      write({
        kind: 'pr.rated',
        sessionId: `pr-rating:${key}`,
        agent: opts.rater.id,
        pr: owner.pr,
        rater: 'llm-judge',
        rating: rating.rating,
        rubric: rating.rubric,
      });
      result.rated++;
    } catch {
      result.dropped++;
    }
  }
  result.dropped += inputs.length - graded.length;
  return result;
}
