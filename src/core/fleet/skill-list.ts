/**
 * skill-list.ts — read-only view of the learned skill-card corpus.
 *
 * `learnFromApplied` (skill-library.ts) writes one signed card per merged
 * proposal; this module only reads. It collapses revisions to the newest card
 * per skillId, scrubs and caps every text field, and reports counts it really
 * measured or the literal 'unknown'. It never verifies or grants authority:
 * `attestationPresent` says a signature field exists, not that it checks out.
 */
import { scrubSecrets } from '../util/scrub.js';
import { readSkillCardCorpus } from './skill-records.js';
import {
  foldSkillCardJobs,
  type SkillJobsEvidenceRead,
  type SkillJobsTally,
} from './skill-jobs-evidence.js';
import type {
  TrajectorySkillOutcomeRow,
  TrajectorySkillOutcomeSummary,
} from '../autonomy/trajectory-records.js';
import type { SkillCard, SkillCardStatus } from '../types.js';

export const SKILL_LIST_DEFAULT_LIMIT = 50;
export const SKILL_LIST_MAX_LIMIT = 200;
export const SKILL_LIST_TEXT_CAP = 240;

const STATUSES: readonly SkillCardStatus[] = ['candidate', 'verified', 'deprecated', 'revoked'];

export interface SkillListEntry {
  skillId: string;
  revision: number;
  name: string;
  summary: string;
  status: SkillCardStatus;
  source: SkillCard['source'];
  updatedAt: string;
  taskKinds: string[];
  commandKinds: string[];
  verificationPassed: boolean;
  evidenceCount: number | 'unknown';
  proposalId: string | 'unknown';
  attestationPresent: boolean;
  /**
   * Trajectory outcome tallies for this exact skill revision and digest, joined from
   * `trajectoryLearning.skillOutcomes`. Present only when the caller asked
   * for outcomes and this revision was observed on joined trajectories;
   * absent means unmeasured, never zero.
   */
  outcomes?: TrajectorySkillOutcomeRow;
  /**
   * Jobs-ledger outcome tallies for the distinct job ids this card
   * revision recorded in `sourceJobIds` — the evidence the shadow
   * skill-nudge drafts cite. Present only when the caller asked for
   * jobs evidence, the ledger read succeeded and the card recorded
   * source jobs; absent means unmeasured, never zero.
   */
  jobs?: SkillJobsTally;
}

export interface SkillListReport {
  schemaVersion: 1;
  /** Skills after the status filter, before the limit. */
  matched: number;
  returned: number;
  /** Distinct skills in the corpus. */
  total: number;
  corpus: 'missing' | 'healthy' | 'degraded';
  invalidRows: number | 'unknown';
  /**
   * Present only when outcomes were requested: 'observed' when per-skill
   * trajectory tallies were joined, 'withheld' when the sample gate or
   * ledger health kept them unpublished.
   */
  outcomeState?: 'observed' | 'withheld';
  /**
   * Present only when jobs evidence was requested: the health of the
   * jobs.jsonl tail the per-card source-job tallies were folded from
   * (`read`, `missing`, `unreadable` or `not-file`) and whether the
   * bounded tail dropped older bytes.
   */
  jobsLedger?: Pick<SkillJobsEvidenceRead, 'state' | 'truncated'>;
  skills: SkillListEntry[];
}

export interface SkillListOptions {
  status?: SkillCardStatus;
  limit?: number;
  /**
   * Trajectory outcome attribution to join per skill revision. Pass the
   * summary from `readSkillTrajectoryOutcomes`: an object joins rows,
   * explicit null marks outcomes as requested-but-withheld. Absent (or
   * undefined) leaves the report unchanged.
   */
  skillOutcomes?: TrajectorySkillOutcomeSummary | null;
  /**
   * Jobs-ledger outcome evidence to join onto each card's recorded
   * `sourceJobIds` — pass the read from `readSkillJobsEvidence`. An
   * object reports `jobsLedger` health on the report and joins per-card
   * `jobs` tallies when its state is `read`; absent leaves the report
   * unchanged.
   */
  jobsEvidence?: SkillJobsEvidenceRead;
}

export function isSkillCardStatus(value: string): value is SkillCardStatus {
  return (STATUSES as readonly string[]).includes(value);
}

function text(value: unknown, fallback = ''): string {
  if (typeof value !== 'string') return fallback;
  const clean = scrubSecrets(value).replace(/\s+/g, ' ').trim();
  return (clean || fallback).slice(0, SKILL_LIST_TEXT_CAP);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.map((v) => text(v)).filter(Boolean).slice(0, 12) : [];
}

function newer(a: SkillCard, b: SkillCard): boolean {
  return a.revision !== b.revision ? a.revision > b.revision : a.ts > b.ts;
}

function entry(card: SkillCard, outcomes?: TrajectorySkillOutcomeRow, jobs?: SkillJobsTally): SkillListEntry {
  const evidence = card.verification?.evidenceCount;
  return {
    skillId: text(card.skillId),
    revision: card.revision,
    name: text(card.name, '(unnamed)'),
    summary: text(card.summary),
    status: card.status,
    source: card.source,
    updatedAt: card.ts,
    taskKinds: strings(card.taskKinds),
    commandKinds: strings(card.commandKinds),
    verificationPassed: card.verification?.passed === true,
    evidenceCount: typeof evidence === 'number' && Number.isSafeInteger(evidence) ? evidence : 'unknown',
    proposalId: card.proposalId ? text(card.proposalId) : 'unknown',
    attestationPresent: typeof card.attestation === 'string' && card.attestation !== '',
    ...(outcomes ? { outcomes } : {}),
    ...(jobs ? { jobs } : {}),
  };
}

/** Newest revision per skill, newest first. Pure over the corpus; never throws. */
export function listSkills(opts: SkillListOptions = {}): SkillListReport {
  let corpus: ReturnType<typeof readSkillCardCorpus> | undefined;
  try {
    corpus = readSkillCardCorpus();
  } catch {
    corpus = undefined;
  }
  const latest = new Map<string, SkillCard>();
  for (const card of corpus?.cards ?? []) {
    const old = latest.get(card.skillId);
    if (!old || newer(card, old)) latest.set(card.skillId, card);
  }
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? SKILL_LIST_DEFAULT_LIMIT), 1), SKILL_LIST_MAX_LIMIT);
  const matched = [...latest.values()]
    .filter((card) => !opts.status || card.status === opts.status)
    .sort((a, b) => (a.ts === b.ts ? a.skillId.localeCompare(b.skillId) : a.ts < b.ts ? 1 : -1));
  const outcomeRows = new Map<string, TrajectorySkillOutcomeRow>();
  if (opts.skillOutcomes && corpus?.sourceState === 'healthy') {
    const disputed = new Set<string>();
    for (const card of corpus.cards) {
      const current = latest.get(card.skillId);
      if (current && current.revision === card.revision &&
          (current.contentHash !== card.contentHash || current.status !== card.status)) {
        disputed.add(card.skillId);
      }
    }
    for (const row of opts.skillOutcomes.perSkill) {
      const card = latest.get(row.skillId);
      if (card && card.revision === row.skillRevision && card.contentHash &&
          card.contentHash === row.skillContentHash && !disputed.has(row.skillId)) {
        outcomeRows.set(row.skillId, row);
      }
    }
  }
  const jobsById = opts.jobsEvidence?.state === 'read' ? opts.jobsEvidence.jobsById : undefined;
  const skills = matched.slice(0, limit).map((card) =>
    entry(card, outcomeRows.get(card.skillId),
      jobsById === undefined ? undefined : foldSkillCardJobs(card.sourceJobIds, jobsById)));
  return {
    schemaVersion: 1,
    matched: matched.length,
    returned: skills.length,
    total: latest.size,
    corpus: corpus?.sourceState ?? 'degraded',
    invalidRows: corpus ? corpus.invalidRows : 'unknown',
    ...(opts.skillOutcomes !== undefined
      ? { outcomeState: opts.skillOutcomes ? 'observed' as const : 'withheld' as const }
      : {}),
    ...(opts.jobsEvidence !== undefined
      ? { jobsLedger: { state: opts.jobsEvidence.state, truncated: opts.jobsEvidence.truncated } }
      : {}),
    skills,
  };
}

function tallyText(counts: Partial<Record<string, number>> | undefined): string {
  if (!counts) return '';
  return Object.keys(counts).sort()
    .filter((key) => typeof counts[key] === 'number')
    .map((key) => `${key} ${counts[key]}`)
    .join(', ');
}

function jobsLedgerNote(report: SkillListReport): string[] {
  if (report.jobsLedger === undefined) return [];
  if (report.jobsLedger.state !== 'read') {
    return [`Job evidence unavailable (jobs ledger ${report.jobsLedger.state}).`];
  }
  return report.jobsLedger.truncated
    ? ['Jobs ledger tail truncated; unseen counts may include aged-out ids.']
    : [];
}

export function formatSkillList(report: SkillListReport): string {
  if (report.skills.length === 0) {
    const withheld = report.outcomeState === 'withheld' ? ' Skill outcomes withheld (sample gate or degraded ledger).' : '';
    const notes = jobsLedgerNote(report);
    return `No skills yet (corpus ${report.corpus}). Skills are written after a verified PR merges.${withheld}${notes.length ? ` ${notes.join(' ')}` : ''}`;
  }
  const lines = [`${report.returned} of ${report.matched} skills (corpus ${report.corpus})`];
  for (const s of report.skills) {
    lines.push(`${s.status.padEnd(10)} ${s.skillId}  r${s.revision}  ${s.name}`);
    if (s.summary) lines.push(`           ${s.summary}`);
    if (s.outcomes) {
      const terminal = tallyText(s.outcomes.outcomes);
      const realized = tallyText(s.outcomes.realized);
      lines.push(`           outcomes: ${s.outcomes.selections} ${s.outcomes.selections === 1 ? 'trajectory' : 'trajectories'}${terminal ? ` (${terminal})` : ''}${realized ? `; realized ${realized}` : ''}`);
    }
    if (s.jobs) {
      const j = s.jobs;
      lines.push(`           jobs: ${j.cited} cited, ${j.resolved} resolved (held ${j.held}, reverted ${j.reverted}, broke-master ${j.brokeMaster}, failed ${j.failed}, empty ${j.empty}, cancelled ${j.cancelled}), ${j.pending} pending, ${j.unseen} unseen`);
    }
  }
  if (report.outcomeState === 'withheld') lines.push('Skill outcomes withheld (sample gate or degraded ledger).');
  lines.push(...jobsLedgerNote(report));
  return lines.join('\n');
}
