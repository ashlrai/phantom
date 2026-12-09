/**
 * The transport dead-letter report every bus read shares: the delivery-
 * failure summary a `bus.dead-letter` letter carries under
 * `body.payload.deadLetter` (the sink's wire shape in bus-transport-file),
 * read defensively — stored envelopes are untrusted data, so every field is
 * optional and a missing one stays absent rather than guessed. The address
 * constant is the same literal the status probe, the unified inbox and
 * fleet-edges keep: the router files letters under it, and no import should
 * widen just to name it.
 */
import { scrubSecrets } from '../util/scrub.js';

export const BUS_DEAD_LETTER_ADDRESS = 'bus.dead-letter';

/** The delivery-failure reasons the router records, plus `other` for a
 * letter whose stored body the defensive read cannot classify — the same
 * closed set `agents bus status` tallies. */
export const BUS_DEAD_LETTER_REASONS = ['exhausted', 'expired', 'no-route', 'other'] as const;
export type BusDeadLetterReason = (typeof BUS_DEAD_LETTER_REASONS)[number];

export interface BusDeadLetterReport {
  readonly id: string | null;
  readonly from: string | null;
  readonly to: string | null;
  readonly kind: string | null;
  readonly reason: string | null;
  readonly attempts: number | null;
  readonly payloadDropped: boolean;
}

export function busDeadLetterReport(body: unknown): BusDeadLetterReport | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const outer = body as Record<string, unknown>;
  const payload = outer.payload;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const letter = (payload as Record<string, unknown>).deadLetter;
  if (letter === null || typeof letter !== 'object' || Array.isArray(letter)) return null;
  const record = letter as Record<string, unknown>;
  const text = (key: string): string | null => {
    const value = record[key];
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
  };
  const attempts = record.attempts;
  return {
    id: text('id'), from: text('from'), to: text('to'), kind: text('kind'), reason: text('reason'),
    attempts: Array.isArray(attempts) ? attempts.length : null,
    payloadDropped: (payload as Record<string, unknown>).payloadDropped === true,
  };
}

/**
 * The ORIGINAL envelope body a dead-letter letter retained —
 * `payload.envelope.body`, present only when the sink kept the full
 * original transport envelope (`payloadDropped: false`); `null` when the
 * payload was dropped (`envelope: null`), the retained shape cannot be
 * proven, or the letter body never parsed. Read defensively like the
 * report beside it: stored envelopes are untrusted data, so a malformed
 * retained envelope yields null — never a guessed body a claim-key match
 * could widen on. Only the claim-key readers consume this; the report
 * fields keep their own narrower parse.
 */
export function busDeadLetterRetainedBody(body: unknown): unknown {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const payload = (body as Record<string, unknown>).payload;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const envelope = (payload as Record<string, unknown>).envelope;
  if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) return null;
  return (envelope as Record<string, unknown>).body ?? null;
}

/** The classified failure reason a parsed report carries: the recorded
 * reason when it is one of the router's closed set, `other` for anything
 * else — including a letter whose body never parsed. */
export function busDeadLetterReason(report: BusDeadLetterReport | null): BusDeadLetterReason {
  const reason = report?.reason;
  return reason === 'exhausted' || reason === 'expired' || reason === 'no-route' ? reason : 'other';
}

const DEAD_LETTER_SUMMARY_MAX = 200;

/** Display clip shared by every dead-letter summary: scrub, flatten control
 * characters, collapse whitespace, bound the length — the same field rule
 * the work-mine digest applies to every item summary. */
function clipField(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const flat = scrubSecrets(value).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * The one-line report text a dead-letter item displays — the failure
 * reason, parties, attempt count, original kind/id and the dropped-payload
 * flag, scrubbed and clipped like every other bus summary. Facts the
 * letter never recorded stay absent rather than guessed; a letter whose
 * body never parsed still names itself a dead letter.
 */
export function busDeadLetterSummary(report: BusDeadLetterReport | null): string {
  if (report === null) return 'dead letter';
  const parties = report.from !== null || report.to !== null
    ? `${report.from ?? 'unknown'} → ${report.to ?? 'unknown'}` : 'delivery failure';
  const detail = [
    report.attempts !== null ? `${report.attempts} attempt${report.attempts === 1 ? '' : 's'}` : null,
    report.kind !== null ? `kind ${report.kind}` : null,
    report.id !== null ? `original ${report.id}` : null,
    report.payloadDropped ? 'payload dropped' : null,
  ].filter((part): part is string => part !== null).join(' · ');
  const head = `dead letter${report.reason !== null ? ` ${report.reason}` : ''}: ${parties}`;
  return clipField(detail === '' ? head : `${head} · ${detail}`, DEAD_LETTER_SUMMARY_MAX);
}

/**
 * The `--contains` haystack for a dead-letter report — the descriptive
 * facts only: the failure reason, attempt count, original kind and the
 * dropped-payload flag. The parties and the original envelope id stay out
 * for the same reason every bus read keeps routing labels and wire ids out
 * of a body-summary match — those have their own fields and filters, and a
 * report whose payload was dropped still matches on what the letter itself
 * recorded. The needle fold matches `busReadContains`'s.
 */
export function busDeadLetterContainsText(report: BusDeadLetterReport | null): string {
  if (report === null) return 'dead letter';
  return [
    report.reason !== null ? `dead letter ${report.reason}` : 'dead letter',
    report.attempts !== null ? `${report.attempts} attempt${report.attempts === 1 ? '' : 's'}` : null,
    report.kind !== null ? `kind ${report.kind}` : null,
    report.payloadDropped ? 'payload dropped' : null,
  ].filter((part): part is string => part !== null).join(' · ');
}

/**
 * The one-line summary every shared bus read renders for a dead-letter
 * letter body — the letter's own recorded facts (reason, attempt count,
 * original kind and the dropped-payload flag), scrubbed and clipped like
 * `busDeadLetterSummary`. The original parties and envelope id stay out
 * for the same reason `busDeadLetterContainsText` keeps them out of the
 * `--contains` haystack: routing labels and wire ids have their own
 * fields and filters on the dead-letter reads, and every other bus
 * summary leaves them out too — a `busBodySummary` match must never
 * disagree with what `--from`/`--to`/`--id` decide. Answers null when the
 * body carries no dead-letter report, so the caller's protocol and
 * notice summaries still apply; a letter whose report fields are all
 * absent still reads `dead letter`, never an empty line.
 */
export function busDeadLetterBodySummary(body: unknown): string | null {
  const report = busDeadLetterReport(body);
  if (report === null) return null;
  return clipField(busDeadLetterContainsText(report), DEAD_LETTER_SUMMARY_MAX);
}
