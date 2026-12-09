/**
 * Agent-quality telemetry capture coverage → self-improvement backlog items.
 *
 * recordEvent (src/core/metrics/telemetry.ts) appends one schema-v1 row per
 * telemetry event to $ASHLR_HOME/metrics/events.jsonl — the Phantom home's
 * metrics dir, resolved by ashlrHome() ($ASHLR_HOME when absolute, else
 * ~/.ashlr). The closed kind vocabulary covers session.started/ended,
 * usage, tool.called, decision and the PR lifecycle pr.opened/merged/
 * reverted/rated; scoring.ts's quality() and rollup() turn the pr.* rows
 * into the per-agent shipped-PR quality the metrics-quality signal
 * measures.
 *
 * The vocabulary was designed for auto-ingest (docs/architecture/metrics.md's
 * Phase-2 roadmap: session lifecycle from run/session stores, usage and tool
 * events from agent runs, pr.* rows from merge/CI/revert evidence), and
 * producers have since landed for all of it: the daemon's
 * session-telemetry-sync, pr-telemetry-sync, outside-pr-telemetry-sync,
 * tool-telemetry-sync and pr-rating-sync off-tick jobs fold jobs.jsonl,
 * the outside-PR outcomes journal, the Verse session event logs and
 * unjudged pr.merged rows into session.started/ended, usage,
 * pr.opened, pr.merged, pr.reverted, tool.called and pr.rated rows
 * (src/core/metrics/session-lifecycle.ts, pr-lifecycle.ts,
 * outside-pr-lifecycle.ts, tool-lifecycle.ts, pr-rating-sync.ts →
 * pr-rating.ts → raters.ts), `phm decide` writes decision rows, and
 * `phm metrics rate` rates on demand. The coverage question outlived
 * the dead channel: a designed family at zero rows looks identical in
 * the journal whether its wired producer stopped producing — the
 * syncs are best-effort off-tick jobs — or its source journal is
 * legitimately empty, and every reader that folds only the rows that
 * DO arrive stays blind to both cases.
 *
 * telemetryCaptureBacklogItems carries that coverage gap into
 * discoverBacklog: it tallies the contract-valid events in the retained
 * journal tail per kind family and emits one item naming the families
 * with zero recorded rows — session lifecycle, usage accounting, tool
 * telemetry, PR lifecycle and PR ratings — with per-family guidance
 * naming each family's wired producer and what its silence means, so
 * the missing or stalled auto-ingest becomes scheduled self-improvement
 * work instead of a schema detail nobody reads.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's bounded
 *    no-follow tail at TELEMETRY_JOURNAL_MAX_BYTES; nothing is written and
 *    no network is touched. A missing journal is the writer's normal
 *    first-run/unused state and yields no items — absence of the file is
 *    not evidence of a dead channel. An unreadable or non-file path is
 *    telemetryQualityBacklogItems' journal-health item, not this feed's;
 *    this feed yields nothing for every non-'read' state rather than
 *    guessing a tally or duplicating that item.
 *  - Rows count only under the writer's contract. The parse reuses
 *    parseTelemetryQualityText — the same recordEvent validInput checks
 *    readTelemetry applies (schema v1, bounded id/ts, the closed kind
 *    vocabulary, the attribution field set and per-kind required
 *    fields). Malformed lines are counted as invalid rows and skipped,
 *    never folded; they are quoted in the prompt as context, not as
 *    kind evidence.
 *  - The retained tail is the evidence window. Kind tallies cover every
 *    contract-valid row the bounded tail returns — the journal
 *    self-compacts on append, so the tail is the install's recent
 *    history. A truncated tail read is stated in the prompt: rows beyond
 *    it are unknown, so "no rows" means "no rows in the retained tail",
 *    never "never recorded".
 *  - Coverage needs a live journal first. The item emits only at
 *    TELEMETRY_CAPTURE_MIN_ROWS contract-valid rows — enough recorded
 *    events that the write path is demonstrably in use; below that bar a
 *    fresh or barely-used journal cannot prove the channel is dead, so
 *    nothing emits. `decision` rows count toward the bar: they are the
 *    one kind with an in-tree producer, and their presence is exactly
 *    what proves recordEvent works while the runtime kinds do not.
 *  - Fleet machinery only. The journal describes this install's agents,
 *    so items emit only for the fleet's own repository ('phantom'
 *    last-segment match, the same rule the sibling machinery feeds
 *    apply); self-improvement pointed at another repository inherits
 *    nothing.
 *  - Dedup is downstream. The item id embeds a hash of the absent-family
 *    set — never counts or timestamps — so a refresh re-derives the same
 *    id while coverage is unchanged and appendUserBacklogItems adds only
 *    what is new; when a producer lands for one family the absent set
 *    changes, the id changes, and the backlog tracks the remaining gap.
 *  - Every emitted prompt keeps the evidence framing: the measured kind
 *    tally is quoted only as recorded, first/last-seen bounds are not
 *    claimed (the tail carries no per-kind window), a truncated tail is
 *    named, and the brief names the journal, the writer, each absent
 *    family's producer and the usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ashlrHome, ashlrHomePath, CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail, type LedgerTailRead } from '../router/outcomes.js';
import {
  parseTelemetryQualityText,
  TELEMETRY_JOURNAL_MAX_BYTES,
} from './telemetry-quality-backlog.js';

/** Contract-valid rows the retained tail needs before absent kinds mean anything. */
export const TELEMETRY_CAPTURE_MIN_ROWS = 5;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: telemetry evidence is this install's machinery. */
const FLEET_REPO_NAME = 'phantom';

/**
 * The designed auto-ingest families, grouped the way the
 * docs/architecture/metrics.md Phase-2 roadmap and the kind vocabulary
 * describe them. `decision` is
 * deliberately absent: it is the one kind with an in-tree producer
 * (`phm decide`), so its rows are the liveness evidence, never a gap.
 */
const KIND_FAMILIES: ReadonlyArray<{ name: string; kinds: readonly string[]; guidance: string }> = [
  {
    name: 'session lifecycle',
    kinds: ['session.started', 'session.ended'],
    guidance: 'session.started/session.ended are emitted by src/core/metrics/session-lifecycle.ts folding jobs.jsonl launch/finish/launch_failed rows on the daemon session-telemetry-sync tick — zero rows mean the sync is not running or the ledger has no launch/finish/launch_failed rows yet; verify the tick and the source journal before writing a new producer',
  },
  {
    name: 'usage accounting',
    kinds: ['usage'],
    guidance: 'usage rows come from the same session-telemetry-sync fold and only when a finish row carries an honest token measure — zero usage rows beside session rows mean lanes report no usage (finish rows mark the gap usage_missing), not a missing producer',
  },
  {
    name: 'tool telemetry',
    kinds: ['tool.called'],
    guidance: 'tool.called is emitted by src/core/metrics/tool-lifecycle.ts folding the Verse session event logs (~/.ashlr/verse/sessions/*.events.jsonl) on the daemon tool-telemetry-sync tick — zero rows mean the sync is not running, no Verse session has run, or every observed call lacked a paired tool-result in the scanned tail; verify the tick and the verse log before writing a new producer',
  },
  {
    name: 'PR lifecycle',
    kinds: ['pr.opened', 'pr.merged', 'pr.reverted'],
    guidance: 'pr.opened/pr.merged/pr.reverted are emitted by pr-telemetry-sync (fleet jobs.jsonl publish/open receipts and merge verdicts) and outside-pr-telemetry-sync (the outside-PR outcomes journal\'s createdAt, mergedAt and closedAt stamps) on the daemon ticks — zero rows mean the syncs are not running or both source journals are empty',
  },
  {
    name: 'PR ratings',
    kinds: ['pr.rated'],
    guidance: 'pr.rated is emitted by the daemon pr-rating-sync off-tick job (src/core/metrics/pr-rating-sync.ts running metrics/pr-rating.ts\'s rateMergedPrs through gradeBatch in src/core/metrics/raters.ts — router-auto llm-judge rater, deterministic sampled() gate, 5 gh fetches per run) and the caller-driven `phm metrics rate` — zero rows mean the sync is not running, its producer-missing skip fired, no unjudged pr.merged rows exist yet, or every fetch/rating was dropped; check the tick phase and the producer\'s own fetchFailed/dropped counts before writing a new producer',
  },
];

const GUIDANCE_BY_NAME = new Map(KIND_FAMILIES.map((f) => [f.name, f.guidance] as const));

export interface TelemetryCaptureItemsOptions {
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

const NO_CHANGE = 'If the journal is intentionally manual-only on this install (recordEvent called by hand for the kinds that matter, auto-ingest deliberately not wanted), a family\'s kinds are produced outside recordEvent by design, the window has rolled forward and producers have since landed, or the cause is owner-side state this repo does not own — report no-change and name the evidence.';

function capturePrompt(
  validRows: number,
  invalidRows: number,
  presentKinds: readonly string[],
  absentFamilies: readonly string[],
  journal: { truncated: boolean },
  journalLabel: string,
): string {
  const kindList = presentKinds.length > 0 ? presentKinds.join(', ') : 'none';
  const familyList = absentFamilies.join('; ');
  const notes: string[] = [];
  if (invalidRows > 0) notes.push(`${invalidRows} journal line(s) failed the recordEvent contract and were not folded`);
  if (journal.truncated) notes.push('the bounded tail read dropped older rows, so kinds recorded only beyond the tail are unknown');
  const noteText = notes.length > 0 ? ` ${notes.join('; ')}.` : '';
  const guidance = absentFamilies
    .map((family) => `- ${family}: ${GUIDANCE_BY_NAME.get(family) ?? 'wire the missing auto-ingest producer or document the kind as manual-only'}`)
    .join('\n');
  return [
    `Phantom's agent-quality telemetry journal keeps recording contract-valid events, but whole designed kind families have never arrived — ${validRows} retained row(s) carry only ${kindList}, while ${absentFamilies.length} family/families (${familyList}) recorded zero rows.`,
    '',
    `The evidence is ${journalLabel} — the append-only telemetry journal recordEvent (src/core/metrics/telemetry.ts) writes one v1 row per session/usage/tool/decision/pr event under $ASHLR_HOME/metrics (ashlrHome()'s resolution: $ASHLR_HOME when absolute, else ~/.ashlr). Its closed kind vocabulary was designed for auto-ingest, and all of it is now wired: the daemon's session-telemetry-sync off-tick job folds jobs.jsonl launch/finish/launch_failed rows into session.started/session.ended/usage (src/core/metrics/session-lifecycle.ts — launch_failed receipts close their attempt as an abandoned session.ended on the stamp delta), pr-telemetry-sync and outside-pr-telemetry-sync fold the jobs ledger and the outside-PR outcomes journal into pr.opened (publish/open receipts and journaled createdAt stamps), pr.merged and pr.reverted (src/core/metrics/pr-lifecycle.ts, src/core/metrics/outside-pr-lifecycle.ts), and \`phm decide\` writes decision rows (src/core/decide/options.ts), while tool-telemetry-sync folds the Verse session event logs into tool.called (src/core/metrics/tool-lifecycle.ts), and pr-rating-sync folds unjudged pr.merged rows into sampled pr.rated rows through gradeBatch (src/core/metrics/pr-rating-sync.ts → pr-rating.ts → raters.ts — \`phm metrics rate\` is the caller-driven surface). Every designed family now has a wired producer, so a zero-row family means its producer is not producing — the sync is not running, the source journal is empty, or every candidate dropped — never that no producer exists. telemetryQualityBacklogItems folds the pr.* rows that arrive for quality scoring; this feed exists because a designed family at zero rows is indistinguishable in the journal whether its wired producer stopped producing or its source is legitimately empty.${noteText}`,
    '',
    `For each absent family, first decide which case it is — a wired kind at zero rows points at the daemon sync tick or an empty source journal, not new code:\n${guidance}`,
    '',
    `When the absent family genuinely has no producer, wire one or retire the kind: emit recordEvent rows with honest agent/model/repo attribution and 'unknown' where attribution is absent, never fabricated — the bounded journal folds behind the session/pr telemetry syncs are the established pattern. If a family is intentionally manual-only or produced outside recordEvent by design, document that in docs/architecture/metrics.md instead; if telemetry recording is simply unused on this install the journal may legitimately stay decision-only — but ${validRows} recorded rows say the write path is live while the designed kinds are not. ${NO_CHANGE}`,
  ].join('\n');
}

function captureItem(
  validRows: number,
  invalidRows: number,
  presentKinds: readonly string[],
  absentFamilies: readonly string[],
  journal: { truncated: boolean },
  journalLabel: string,
  repo: string,
): CloudBacklogItem {
  const title = absentFamilies.length === KIND_FAMILIES.length
    ? 'Agent-quality telemetry records no runtime kinds — wired auto-ingest producers recorded nothing'
    : `Agent-quality telemetry missing producers for ${absentFamilies.length} event kind ${absentFamilies.length === 1 ? 'family' : 'families'}`;
  return {
    id: `telemetry-capture-${sha(absentFamilies.join('|'))}`,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: capturePrompt(validRows, invalidRows, presentKinds, absentFamilies, journal, journalLabel),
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
 * Backlog items for agent-quality telemetry kind families the journal's
 * retained tail never records. Total: a withheld journal read, another
 * repository, a below-bar journal or full family coverage yields no
 * items rather than throwing into discovery.
 */
export async function telemetryCaptureBacklogItems(opts: TelemetryCaptureItemsOptions): Promise<CloudBacklogItem[]> {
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
    if (events.length < TELEMETRY_CAPTURE_MIN_ROWS) return [];

    const counts = new Map<string, number>();
    for (const e of events) counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1);
    const absentFamilies = KIND_FAMILIES
      .filter((f) => f.kinds.every((k) => (counts.get(k) ?? 0) === 0))
      .map((f) => f.name);
    if (absentFamilies.length === 0) return [];

    const presentKinds = [...counts.keys()].sort();
    return [captureItem(events.length, invalidRows, presentKinds, absentFamilies, journal, journalLabel, repo)];
  } catch {
    return [];
  }
}
