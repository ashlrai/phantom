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
 * The vocabulary was designed for auto-ingest (docs/metrics.md's Phase-2
 * roadmap: session lifecycle from run/session stores, usage and tool
 * events from agent runs, pr.* rows from merge/CI/revert evidence), but
 * when this feed was written no producer existed: the only recordEvent
 * callers were `phm decide` (decision rows) and the manual
 * `phm metrics record <json>` verb, and the pr.rated raters
 * (gradeBatch in src/core/metrics/raters.ts) had no caller either. A
 * journal that accumulates contract-valid rows therefore carried
 * decision events only — the runtime kinds the quality fold needs
 * (pr.merged above all) never arrived, so telemetryQualityBacklogItems
 * saw zero shipped merges and gatherProposals' metrics-quality
 * proposal saw zero shipped PRs. The dead channel was invisible
 * because every existing reader folds the rows that DO arrive; none
 * measured which designed kinds never do.
 *
 * Producers have since landed for most families — pr-telemetry-sync,
 * session-telemetry-sync and outside-pr-telemetry-sync fold the fleet
 * ledgers into pr.merged/pr.reverted and session/usage rows, and
 * `phm metrics rate` is the caller-driven pr.rated surface — but
 * coverage is only as live as the producers that actually run:
 * tool.called still has no producer and pr.rated rows appear only
 * when the verb is invoked, so whole families can still sit at zero.
 * telemetryCaptureBacklogItems carries that remaining coverage gap
 * into discoverBacklog: it tallies the contract-valid events in the
 * retained journal tail per kind family and emits one item naming the
 * families with zero recorded rows, so a missing or never-run
 * producer stays scheduled self-improvement work instead of a schema
 * detail nobody reads.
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
 *    named, and the brief names the journal, the writer, the absent
 *    producers and the usual no-change escape.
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
 * The designed auto-ingest families, grouped the way the metrics.md
 * Phase-2 roadmap and the kind vocabulary describe them. `decision` is
 * deliberately absent: it is the one kind with an in-tree producer
 * (`phm decide`), so its rows are the liveness evidence, never a gap.
 */
const KIND_FAMILIES: ReadonlyArray<{ name: string; kinds: readonly string[] }> = [
  { name: 'session lifecycle', kinds: ['session.started', 'session.ended'] },
  { name: 'usage accounting', kinds: ['usage'] },
  { name: 'tool telemetry', kinds: ['tool.called'] },
  { name: 'PR lifecycle', kinds: ['pr.opened', 'pr.merged', 'pr.reverted'] },
  { name: 'PR ratings', kinds: ['pr.rated'] },
];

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
  return [
    `Phantom's agent-quality telemetry journal keeps recording contract-valid events, but whole designed kind families have never arrived — ${validRows} retained row(s) carry only ${kindList}, while ${absentFamilies.length} family/families (${familyList}) recorded zero rows.`,
    '',
    `The evidence is ${journalLabel} — the append-only telemetry journal recordEvent (src/core/metrics/telemetry.ts) writes one v1 row per session/usage/tool/decision/pr event under $ASHLR_HOME/metrics (ashlrHome()'s resolution: $ASHLR_HOME when absolute, else ~/.ashlr). Its closed kind vocabulary was designed for auto-ingest — session lifecycle from run/session stores, usage and tool events from agent runs, pr.opened/merged/reverted from merge/CI/revert evidence, pr.rated from the LLM-judge raters. The lifecycle producers have since landed — pr-telemetry-sync, session-telemetry-sync and outside-pr-telemetry-sync fold the fleet ledgers into pr.merged/pr.reverted and session/usage rows on the daemon's self-improvement cadence, \`phm decide\` writes decision rows and \`phm metrics record\` is the manual path — and \`phm metrics rate\` (src/core/metrics/pr-rating.ts) is the caller-driven pr.rated surface that finally calls gradeBatch. But coverage is only as live as what runs: pr.rated rows appear only when the verb is invoked and tool.called still has no producer, so a family can sit at zero even with its machinery shipped. telemetryQualityBacklogItems folds the pr.* rows that do arrive and gatherProposals' metrics-quality proposal reads the same channel — families at zero starve both.${noteText}`,
    '',
    `Close the remaining gaps for the absent families: for tool telemetry, wire the agent loop's tool-call evidence into recordEvent rows with honest tool/ok/ms fields; for PR ratings, schedule or daemon-wire \`phm metrics rate\` (or document the family as intentionally manual) so sampled merged PRs actually get llm-judge rows; for session/usage/PR-lifecycle families at zero, first check whether the daemon's self-improvement syncs are running and whether the journals they fold (jobs.jsonl, outside-pr-outcomes.jsonl) are being written — a live producer over an absent source is an upstream gap, not a telemetry one. Emit recordEvent rows with honest agent/model/repo attribution and 'unknown' where attribution is absent, never fabricated. If a family is intentionally manual-only or produced outside recordEvent by design, document that in docs/metrics.md instead; if telemetry recording is simply unused on this install the journal may legitimately stay sparse — but ${validRows} recorded rows say the write path is live while the designed kinds are not. ${NO_CHANGE}`,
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
    ? 'Agent-quality telemetry records no runtime kinds — auto-ingest producers were never wired'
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
