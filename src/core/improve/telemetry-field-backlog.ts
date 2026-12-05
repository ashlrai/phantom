/**
 * Agent-quality telemetry scored-field coverage → self-improvement
 * backlog items.
 *
 * recordEvent (src/core/metrics/telemetry.ts) lets every pr.* row carry
 * the optional PrRef quality fields — additions, deletions, files,
 * diffLines, areas, userFacing, risk, ciPassedFirstTry,
 * reviewFindings, followUpFixes, coverageDelta, deployedToProduction —
 * and scoring.ts's significance()/quality() plus rollup()'s shipped
 * gate turn the deployed pr.merged rows into the per-PR value the
 * metrics rollups and the telemetry-quality fold rank agents on. The
 * sibling telemetryCaptureBacklogItems feed covers the kind level —
 * whole event families at zero rows — but a kind can be fully wired
 * while individual scored fields inside it never arrive: every field
 * is stamped conditionally on its own evidence fold
 * (pr-lifecycle.ts / outside-pr-lifecycle.ts stamp a field only when
 * the jobs ledger, authority ledger, merge-events journal, Devin
 * review-signals journal or red-master journal recorded the matching
 * evidence for that PR), so "the kind records" says nothing about
 * whether the scored fields inside it do.
 *
 * The gap this feed covers is the field level of the same journal:
 * scoring.ts consumes ten optional PrRef fields on the deployed
 * pr.merged population — significance() reads the churn triple
 * (additions/deletions, diffLines fallback), areas, userFacing and
 * risk; quality() reads ciPassedFirstTry and followUpFixes;
 * rollup()'s shipped gate reads deployedToProduction
 * (definitionally present on the measured rows, so it is never a gap);
 * and the telemetry-quality fold tallies reviewFindings into its
 * adverse evidence. coverageDelta is the resolved counter-example:
 * quality()'s +0.1 coverage-gain term was dead scored schema — no
 * coverage evidence source feeds the journal and no producer anywhere
 * in src/ could ever stamp it — so the term was retired and the field
 * left this inventory; it stays an accepted optional PrRef value an
 * operator can still record through `phm metrics record`, unconsumed
 * the way files' recorded count is. The evidence-conditional fields
 * stand or fall on whether their source journals ever recorded
 * matching evidence on this install. A field at zero stamps is
 * indistinguishable in the journal whether its producer was never
 * wired, its evidence source never fired, or a wired producer stopped
 * emitting — and no reader folded that distinction.
 *
 * telemetryFieldBacklogItems carries the retained-tail field tally
 * into discoverBacklog: over the scored population — contract-valid
 * pr.merged rows with deployedToProduction === true, deduplicated per
 * owner/repo#number exactly as rollup()'s shipped set applies them —
 * it counts which consumed fields appear on at least one scored merge
 * and emits one item naming the consumed fields with zero stamps,
 * with per-field consumer guidance so the session can classify each
 * absence (dead scored schema vs evidence never recorded on this
 * install).
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail at TELEMETRY_JOURNAL_MAX_BYTES; nothing is
 *    written and no network is touched. A missing journal is the
 *    writer's normal first-run/unused state and yields no items; an
 *    unreadable or non-file path is telemetryQualityBacklogItems'
 *    journal-health item, not this feed's — this feed yields nothing
 *    for every non-'read' state rather than guessing a tally or
 *    duplicating that item.
 *  - Rows count only under the writer's contract. The parse reuses
 *    parseTelemetryQualityText — the same recordEvent validInput
 *    checks readTelemetry applies (schema v1, bounded id/ts, the
 *    closed kind vocabulary, the attribution field set and per-kind
 *    required fields). Malformed lines are counted as invalid rows
 *    and skipped, never folded.
 *  - The scored population is the scored population. Only deployed
 *    pr.merged rows feed rollup()'s shipped set and the quality
 *    fold's per-agent cells, so only they carry scored-field evidence:
 *    pr.opened rows are sparse by design, pr.reverted rows score
 *    quality 0 before any field is read, and pr.rated rows join by
 *    key rather than carry the scored ref. A different row mix cannot
 *    inflate the denominator.
 *  - Replays cannot inflate the denominator. Scored merges dedupe per
 *    lowercase owner/repo#number with first-wins order — the same
 *    shipped-set rule rollup() applies — so a replayed receipt counts
 *    once, and field presence is tallied on that deduped scored set:
 *    the rows the score actually consumed, not every retained copy.
 *  - The bar is the scored population, not the journal. The item
 *    emits only at TELEMETRY_FIELD_MIN_SCORED distinct scored merges
 *    inside the retained tail — the same order as the quality fold's
 *    three-shipped bar, raised because a field-absence claim is
 *    weaker than a kind-absence claim (fields ride on per-PR evidence
 *    conditions). Below the bar a fresh or barely-merged install
 *    cannot prove a field is never stamped, so nothing emits.
 *  - Coverage needs the whole optional set tracked. The consumed
 *    field inventory is fixed in code (SCORED_PR_FIELDS): a schema
 *    field added later is not silently covered — it joins the
 *    inventory only when a reader consumes it and this feed names it.
 *    `files` is deliberately absent: producers stamp it but no
 *    scoring or fold reader consumes the count, so its coverage is
 *    not a scored-signal question — and `coverageDelta` is absent for
 *    the same reason after its dead scored term was retired: no
 *    reader consumes the recorded value.
 *  - Fleet machinery only. The journal describes this install's
 *    agents, so items emit only for the fleet's own repository
 *    ('phantom' last-segment match, the same rule the sibling
 *    machinery feeds apply); self-improvement pointed at another
 *    repository inherits nothing.
 *  - Dedup is downstream. The item id embeds a hash of the
 *    absent-field set — never counts or timestamps — so a refresh
 *    re-derives the same id while coverage is unchanged and
 *    appendUserBacklogItems adds only what is new; when a producer
 *    lands for one field the absent set changes, the id changes, and
 *    the backlog tracks the remaining gap.
 *  - Every emitted prompt keeps the evidence framing: the scored
 *    merge count is quoted only as recorded inside the retained tail,
 *    a truncated tail read is stated (fields recorded only beyond it
 *    are unknown), invalid lines are counted, and the brief names the
 *    journal, the writer, the consumers and the usual no-change
 *    escape.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ashlrHome, ashlrHomePath, CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import type { PrRef, TelemetryEvent } from '../metrics/telemetry.js';
import { readLedgerTail, type LedgerTailRead } from '../router/outcomes.js';
import {
  parseTelemetryQualityText,
  TELEMETRY_JOURNAL_MAX_BYTES,
} from './telemetry-quality-backlog.js';

/** Distinct scored (deployed pr.merged) merges the retained tail needs before a never-stamped field means anything. */
export const TELEMETRY_FIELD_MIN_SCORED = 5;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: telemetry evidence is this install's machinery. */
const FLEET_REPO_NAME = 'phantom';

/**
 * The optional PrRef fields a named reader consumes on the scored
 * (deployed pr.merged) population, with the consumer each feeds.
 * `deployedToProduction` is excluded on purpose: it is the population
 * gate itself, so it is present on every measured row by construction.
 * `files` is excluded because no reader consumes the recorded count,
 * and `coverageDelta` because its only consumer — quality()'s coverage
 * term — was retired as dead scored schema.
 */
const SCORED_PR_FIELDS: ReadonlyArray<{ name: keyof Omit<PrRef, 'repo' | 'number' | 'deployedToProduction' | 'files'>; consumer: string }> = [
  { name: 'additions', consumer: "significance()'s churn term" },
  { name: 'deletions', consumer: "significance()'s churn term" },
  { name: 'diffLines', consumer: "significance()'s diff_lines churn fallback" },
  { name: 'areas', consumer: "significance()'s core-area bonus" },
  { name: 'userFacing', consumer: "significance()'s user-facing bonus" },
  { name: 'risk', consumer: "significance()'s boldness term" },
  { name: 'ciPassedFirstTry', consumer: "quality()'s +0.1 first-try-CI term and the quality fold's ciNotFirstTry cell" },
  { name: 'followUpFixes', consumer: "quality()'s −0.15-per-fix term and the quality fold's followUpFixes cell" },
  { name: 'reviewFindings', consumer: "the quality fold's reviewFindings adverse tally" },
];

export interface TelemetryFieldItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Journal path override (default: join(ashlrHome(), 'metrics', 'events.jsonl'), metricsFile()'s resolution). */
  journalPath?: string;
  /**
   * Injected journal read (tests); skips the readLedgerTail call when set.
   * An explicit non-'read' state yields no items — missing is the unused
   * first-run state, and unreadable/not-file belong to the sibling
   * feed's journal-health item.
   */
  journal?: LedgerTailRead;
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const NO_CHANGE = 'If the absent fields are intentionally unrecorded on this install (the evidence journals they fold — authority ledger, merge-events, Devin review-signals, red-master, jobs ledger — are absent or legitimately silent), the scored fields are produced outside recordEvent by design, the window has rolled forward and producers have since landed, or the cause is owner-side state this repo does not own — report no-change and name the evidence.';

/** The scored population: deployed pr.merged rows deduped per PR, first wins — rollup()'s shipped-set rule. */
function scoredMerges(events: readonly TelemetryEvent[]): Map<string, PrRef> {
  const scored = new Map<string, PrRef>();
  for (const e of events) {
    if (e.kind !== 'pr.merged' || e.pr.deployedToProduction !== true) continue;
    const key = `${e.pr.repo.toLowerCase()}#${e.pr.number}`;
    if (!scored.has(key)) scored.set(key, e.pr);
  }
  return scored;
}

type ScoredFieldName = (typeof SCORED_PR_FIELDS)[number]['name'];

/** A field counts as recorded when at least one scored merge carries a non-empty value for it. */
function fieldPresent(pr: PrRef, name: ScoredFieldName): boolean {
  const value = pr[name];
  if (name === 'areas') return Array.isArray(value) && value.length > 0;
  return value !== undefined;
}

function fieldPrompt(
  scored: number,
  events: number,
  invalidRows: number,
  absent: ReadonlyArray<{ name: string; consumer: string }>,
  journal: { truncated: boolean },
  journalLabel: string,
): string {
  const fieldList = absent.map((f) => f.name).join(', ');
  const notes: string[] = [];
  if (invalidRows > 0) notes.push(`${invalidRows} journal line(s) failed the recordEvent contract and were not folded`);
  if (journal.truncated) notes.push('the bounded tail read dropped older rows, so fields recorded only beyond the tail are unknown');
  const noteText = notes.length > 0 ? ` ${notes.join('; ')}.` : '';
  const guidance = absent
    .map((f) => `- ${f.name} (${f.consumer}): never stamped on any of the ${scored} scored merge(s) in the retained tail`)
    .join('\n');
  return [
    `Phantom's agent-quality telemetry journal keeps ${events} contract-valid retained row(s), of which ${scored} are production-deployed merged PR(s) — yet ${absent.length} scored PrRef field(s) never appear on any scored merge: ${fieldList}.`,
    '',
    `The evidence is ${journalLabel} — the append-only telemetry journal recordEvent (src/core/metrics/telemetry.ts) writes one v1 row per session/usage/tool/decision/pr event under $ASHLR_HOME/metrics (ashlrHome()'s resolution: $ASHLR_HOME when absolute, else ~/.ashlr). scoring.ts's significance() and quality() score every deployed pr.merged row rollup() credits, and the telemetry-quality fold tallies the same rows per agent — but each optional PrRef field is stamped conditionally by the lifecycle producers (src/core/metrics/pr-lifecycle.ts folding jobs.jsonl, src/core/metrics/outside-pr-lifecycle.ts folding the outside-PR outcomes journal), which emit a field only when its own evidence fold recorded matching data for that PR: ciPassedFirstTry from merge-events check evidence, risk/additions/deletions/files from the authority ledger's merge:landed diff scope, reviewFindings from the Devin review-signals journal, followUpFixes from the red-master incident journal, areas/userFacing from the jobs ledger's recorded area. coverageDelta shows the resolved case: its +0.1 term was dead scored schema — no producer anywhere in src/ stamped it and no coverage evidence source feeds the journal — so the term was retired and the field left the consumed set; it stays an accepted optional value recordable through phm metrics record, just unscored. This feed exists because a scored field at zero stamps is indistinguishable in the journal whether its producer was never wired, its evidence source never fired on this install, or a wired producer stopped emitting.${noteText}`,
    '',
    `For each absent field, first decide which case it is — a field whose evidence journal is absent or legitimately silent on this install is coverage reality, not a bug; a field with no stamping site in src/ is dead scored schema the scoring function can never reward:${guidance}`,
    '',
    `When a field genuinely lacks a producer, wire an honest one or retire the scored term: stamp recordEvent rows only from recorded evidence — never fabricate a coverage delta, a risk class, a findings count or a fix count — and document the field's producer contract in docs/architecture/metrics.md beside the sibling field sections. If a field is intentionally unrecorded on this install, or produced outside recordEvent by design, document that instead; if the scored fields are simply unused because this install ships no production-deployed merges through the fleet path, the item may legitimately persist at low priority — but ${scored} scored merges say the write path is live while the fields are not. ${NO_CHANGE}`,
  ].join('\n');
}

function fieldItem(
  scored: number,
  events: number,
  invalidRows: number,
  absent: ReadonlyArray<{ name: string; consumer: string }>,
  journal: { truncated: boolean },
  journalLabel: string,
  repo: string,
): CloudBacklogItem {
  const names = absent.map((f) => f.name);
  const title = names.length === SCORED_PR_FIELDS.length
    ? 'Agent-quality telemetry consumes PR fields no scored merge ever records'
    : `Agent-quality telemetry never records scored PR field(s): ${names.join(', ')}`;
  return {
    id: `telemetry-field-${sha(names.join('|'))}`,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: fieldPrompt(scored, events, invalidRows, absent, journal, journalLabel),
    area: 'agent-quality',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/**
 * Backlog items for consumed PrRef fields the scored (deployed
 * pr.merged) population never records. Total: a withheld journal
 * read, another repository, a below-bar scored population or full
 * field coverage yields no items rather than throwing into discovery.
 */
export async function telemetryFieldBacklogItems(opts: TelemetryFieldItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const journalPath = opts.journalPath ?? join(ashlrHome(), 'metrics', 'events.jsonl');
    const journalLabel = opts.journalPath ?? ashlrHomePath('metrics', 'events.jsonl');
    const journal = opts.journal !== undefined
      ? opts.journal
      : await readLedgerTail(journalPath, TELEMETRY_JOURNAL_MAX_BYTES).catch((): LedgerTailRead => ({ state: 'unreadable' }));
    if (journal.state !== 'read') return [];

    const { events, invalidRows } = parseTelemetryQualityText(journal.text);
    const scored = scoredMerges(events);
    if (scored.size < TELEMETRY_FIELD_MIN_SCORED) return [];

    const absent = SCORED_PR_FIELDS.filter((f) => ![...scored.values()].some((pr) => fieldPresent(pr, f.name)));
    if (absent.length === 0) return [];

    return [fieldItem(scored.size, events.length, invalidRows, absent, journal, journalLabel, repo)];
  } catch {
    return [];
  }
}
