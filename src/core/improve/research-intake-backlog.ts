/**
 * Research intake starvation → self-improvement backlog items.
 *
 * WHY THIS FEED. Phantom's research loop is a three-stage intake:
 * docs/research/TOPICS.md declares research topics, DRIVER-3's restock
 * seam (src/core/driver/restock.ts restockQueue →
 * research-restock.ts generateResearchLines) is meant to mint
 * RQ-RESEARCH-<yyyymmdd>-<topic> P2 queue lines from them on a daily
 * target, and docs/research/*.md digests carry `## Proposals` bullets
 * that `phm fleet research-digest --apply` (src/core/research/
 * proposals.ts planResearchDigest) queues after a review pass.
 * Two of the three stages still starve for want of a consumer: the
 * DRIVER-3 restock seam's only caller is the reviewed
 * `phm fleet research-restock` gate — nothing runs it on a cadence
 * (TOPICS.md itself records "DRIVER-3 is absent in this checkout") —
 * and the digest review gate "installs no timer and dispatches nothing"
 * (docs/RESEARCH-LOOP.md). Until now nothing read either gap, so a
 * designed work supply — research jobs feeding docs/research/ — could
 * starve forever without a signal. researchIntakeBacklogItems carries
 * both starvation readings into discoverBacklog, so `phm improve
 * discover` and the scheduler's autoDiscover queue them like every
 * sibling evidence feed.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The fleet mirror's docs/research corpus and the runs
 *    dir's queue/router-queue.md and metrics/jobs.jsonl are read
 *    through bounded tail and stable-file readers; nothing is written,
 *    no queue lock is taken and no network is touched.
 *  - Degraded evidence yields no items. A missing mirror checkout, an
 *    unreadable TOPICS.md, router-queue.md or docs/research listing, or
 *    zero readable digests is unknown — never a guessed starvation
 *    tally.
 *  - Recorded windows are stated. router-queue.md and jobs.jsonl are
 *    read through readLedgerTail's bounded windows; when either
 *    truncates, the item says the counts cover the retained window
 *    only — a lower bound, not a census.
 *  - The dedup corpus is the gate's own. planResearchDigest runs with
 *    the retained router-queue.md text as its queue corpus and the
 *    jobs ledger tail as shipped evidence — the same corpora `phm fleet
 *    research-digest --apply` and the ideation loop dedup against — so
 *    a proposal counted here is one the real review gate would admit
 *    today. Admitted totals are exact (candidates minus drops), never
 *    the plan's per-digest apply bound.
 *  - Dedup is downstream. Item ids are fixed per kind, so a refresh
 *    re-derives the same id and appendUserBacklogItems adds only what
 *    is new; shifting counts do not spawn twin items, and a restored
 *    intake simply stops re-adding.
 *  - Emitted only for the fleet's own repository. The mirror corpus,
 *    queue and jobs ledger describe this install's phantom checkout —
 *    self-improvement pointed at another repository never inherits
 *    evidence it cannot attribute (the same fleetRepoName rule the
 *    gate, policy and mirror-state feeds apply).
 */
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { mirrorPathFor } from '../fleet/mirrors.js';
import { planResearchDigest, type ResearchPlan } from '../research/proposals.js';
import type { RestockLintOptions } from '../portfolio/restock-lint.js';
import { readLedgerTail } from '../router/outcomes.js';
import { readStableRegularFile } from '../util/stable-file-read.js';
import { scrubSecrets } from '../util/scrub.js';

/** Newest docs/research/*.md files one pass plans; the corpus is small but unbounded in principle. */
export const RESEARCH_INTAKE_MAX_DIGESTS = 12;
/** Per-digest byte cap, the same 1 MiB the harness-digest reader applies. */
export const RESEARCH_INTAKE_DIGEST_MAX_BYTES = 1024 * 1024;
/** TOPICS.md byte cap; the file is a topic list, never a document. */
export const RESEARCH_INTAKE_TOPICS_MAX_BYTES = 256 * 1024;
/** router-queue.md retained window — the dedup corpus and the RQ-RESEARCH census share it. */
export const RESEARCH_INTAKE_QUEUE_TAIL_BYTES = 8 * 1024 * 1024;
/** jobs.jsonl retained window for the shipped-evidence corpus. */
export const RESEARCH_INTAKE_JOBS_TAIL_BYTES = 8 * 1024 * 1024;
/** Shipped lines one pass feeds planResearchDigest; recent landed work is what dedup needs. */
export const RESEARCH_INTAKE_SHIPPED_MAX_LINES = 10_000;
/** planResearchDigest's own per-digest bound; admitted totals stay exact past it. */
const DIGEST_LIMIT = 20;
const MIN_SCORE = 2;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: the research corpus is this repo's intake. */
const FLEET_REPO_NAME = 'phantom';
/** Digest filenames are repo-controlled text; flatten and scrub before they reach a prompt. */
const MAX_DIGEST_NAME_CHARS = 120;
/** Per-digest admitted counts named inside one item prompt. */
const MAX_NAMED_DIGESTS = 8;

const RESEARCH_JOB_ID = /\bRQ-RESEARCH-[A-Z0-9][A-Z0-9-]*/g;
/** The topic-line grammar generateResearchLines accepts (src/core/driver/research-restock.ts). */
const TOPIC_LINE = /^- ([A-Z][A-Z0-9-]{0,63}) \| (.+)$/;

export interface ResearchIntakeItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding queue/router-queue.md and metrics/jobs.jsonl; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir and repos root (default: os.homedir()). */
  homeDir?: string;
  /**
   * Fleet mirror checkout supplying docs/research (default:
   * mirrorPathFor(repo) — the autonomous lane's own clone, never Mason's
   * checkout). Tests inject a temp tree.
   */
  checkoutDir?: string;
  /** Queue markdown path override (default: <runsDir>/queue/router-queue.md). */
  queuePath?: string;
  /** Jobs ledger path override (default: <runsDir>/metrics/jobs.jsonl). */
  jobsPath?: string;
  /** Lint overrides forwarded to planResearchDigest (reposRoot, isDir, pools, landed). */
  lint?: RestockLintOptions;
  /** Clock for digest staleness inside the plan (default: new Date()). */
  now?: Date;
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

function digestName(name: string): string {
  return scrubSecrets(name).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, MAX_DIGEST_NAME_CHARS);
}

interface DigestFold {
  name: string;
  candidates: number;
  /** Exact gate-passing count: candidates minus every recorded drop. */
  admitted: number;
  /** Proposals the plan's per-digest apply bound would queue this run. */
  queued: number;
  drops: Record<string, number>;
}

interface IntakeEvidence {
  topics: number | null;
  researchIds: number;
  /** Either bounded ledger read truncated — counts then cover the retained window only. */
  tailsTruncated: boolean;
  digests: DigestFold[];
  digestsUnreadable: number;
  shippedLines: number | null;
}

async function readStableText(path: string, anchor: string, maxBytes: number): Promise<string | null> {
  const read = readStableRegularFile(path, { anchorPath: anchor, maxFileBytes: maxBytes, remainingBytes: maxBytes });
  return read.ok ? read.text : null;
}

/**
 * Gather the intake evidence. Returns null when any required corpus is
 * unreadable — the feed then emits nothing rather than guessing. The
 * jobs ledger is the one optional corpus: its absence degrades shipped
 * dedup to the queue alone, which is exactly what `research-digest
 * --apply` does when --shipped is omitted.
 */
async function gatherIntakeEvidence(opts: ResearchIntakeItemsOptions, researchDir: string, queuePath: string, jobsPath: string): Promise<IntakeEvidence | null> {
  const queue = await readLedgerTail(queuePath, RESEARCH_INTAKE_QUEUE_TAIL_BYTES);
  if (queue.state !== 'read') return null;

  const topicsText = await readStableText(join(researchDir, 'TOPICS.md'), researchDir, RESEARCH_INTAKE_TOPICS_MAX_BYTES);
  let topics: number | null = null;
  if (topicsText !== null) {
    const declared = new Set<string>();
    for (const line of topicsText.split(/\r?\n/)) {
      const match = TOPIC_LINE.exec(line);
      if (match) declared.add(match[1]!);
    }
    topics = declared.size;
  }

  const jobs = await readLedgerTail(jobsPath, RESEARCH_INTAKE_JOBS_TAIL_BYTES);
  const shipped = jobs.state === 'read' ? jobs.text.split('\n').slice(-RESEARCH_INTAKE_SHIPPED_MAX_LINES) : [];

  let names: string[];
  try {
    const entries = await readdir(researchDir, { withFileTypes: true });
    names = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => entry.name)
      .sort()
      .reverse()
      .slice(0, RESEARCH_INTAKE_MAX_DIGESTS);
  } catch {
    return null;
  }

  const now = opts.now ?? new Date();
  const digests: DigestFold[] = [];
  let digestsUnreadable = 0;
  for (const name of names) {
    const text = await readStableText(join(researchDir, name), researchDir, RESEARCH_INTAKE_DIGEST_MAX_BYTES);
    if (text === null) { digestsUnreadable++; continue; }
    if (!text.includes('## Proposals')) continue;
    const plan: ResearchPlan = planResearchDigest(text, {
      queue: queue.text,
      shipped,
      digestLabel: name,
      limit: DIGEST_LIMIT,
      minScore: MIN_SCORE,
      now,
      ...(opts.lint !== undefined ? { lint: opts.lint } : {}),
    });
    const drops: Record<string, number> = {};
    for (const drop of plan.drops) drops[drop.stage] = (drops[drop.stage] ?? 0) + 1;
    digests.push({
      name,
      candidates: plan.candidates,
      admitted: plan.candidates - plan.drops.length,
      queued: plan.proposals.length,
      drops,
    });
  }

  const researchIds = new Set(queue.text.match(RESEARCH_JOB_ID) ?? []).size;
  return {
    topics,
    researchIds,
    tailsTruncated: queue.truncated || (jobs.state === 'read' && jobs.truncated),
    digests,
    digestsUnreadable,
    shippedLines: jobs.state === 'read' ? shipped.length : null,
  };
}

const EVIDENCE = 'The evidence is the fleet mirror\'s docs/research corpus (~/.ashlr/fleet/mirrors/<owner>__<repo>, reset to origin/<base> every tick — the autonomous lane\'s own clone, never Mason\'s checkout) read together with the runs dir\'s queue/router-queue.md and metrics/jobs.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR). TOPICS.md declares the DRIVER-3 research topics; src/core/driver/restock.ts restockQueue + research-restock.ts generateResearchLines mint RQ-RESEARCH-<yyyymmdd>-<topic> P2 lines from them — `phm fleet research-restock --topics <TOPICS.md> [--apply]` (src/core/driver/research-restock-run.ts) is now their reviewed production caller, a manual gate that still installs no timer, and TOPICS.md itself records "DRIVER-3 is absent in this checkout". docs/research/*.md digests carry ## Proposals bullets; planResearchDigest (src/core/research/proposals.ts) scores, dedups against the queue corpus and shipped evidence, lints each rendered - READY line through the same admission lint the restocker uses, and `phm fleet research-digest --apply` is the only digest writer — a manual review gate that "installs no timer and dispatches nothing" (docs/RESEARCH-LOOP.md).';

const NO_CHANGE = 'If the intake has since been wired — a scheduled consumer now calls restockQueue under the queue lock or `phm fleet research-restock --apply` has run and RQ-RESEARCH- lines appear in router-queue.md, the digest review runs on a cadence or its proposals reach the queue — this checkout is not the fleet install the mirror and runs dir describe, or queueing research work needs an owner decision this session cannot make — report no-change and name the evidence.';

function boundNote(truncated: boolean): string {
  return truncated
    ? ' The queue and jobs ledgers were read through bounded tails, so these counts cover only the retained window — a lower bound, not the full history.'
    : '';
}

function starvedPrompt(topics: number, evidence: IntakeEvidence): string {
  return [
    `Phantom's research intake is starved: docs/research/TOPICS.md declares ${topics} research topic(s), but the retained queue/router-queue.md window holds no RQ-RESEARCH- job id — the DRIVER-3 restock seam has never queued a research job.`,
    '',
    `generateResearchLines mints up to 2-4 RQ-RESEARCH-<yyyymmdd>-<topic> P2 lines per day (pool=codex-personal, tier=work, repo=phantom) from the declared topics, rotating daily and honouring the hold list; restockQueue returns the appended queue for the caller to persist under the queue lock. The reviewed gate \`phm fleet research-restock --topics <TOPICS.md> [--apply]\` now gives the seam a production caller, but nothing runs it on a cadence — the designed research supply, jobs whose acceptance tail writes findings only to docs/research/, still never reaches the queue.`,
    '',
    EVIDENCE,
    '',
    `The seam is pure and caller-owned by design: restockQueue(input) takes the topics text, a fresh full-queue snapshot, the hold list and now, and returns { queue, added } — the caller holds the queue lock and persists once (the same <queue>.research-digest.lock research-digest --apply, the ideation loop and research-restock --apply share is the in-repo precedent). Run the reviewed gate deliberately — \`phm fleet research-restock --topics docs/research/TOPICS.md --queue <runs>/queue/router-queue.md --apply\` dry-runs first and writes only the day's minted lines, atomically — or wire a scheduled consumer (a src/core/improve sync beside the cloud-api scheduler jobs, or the queue driver's restock tick where one exists) and record the cadence. Queue writes spend dispatch capacity, so if unattended queueing needs an owner decision, surface that decision rather than silently spending.`,
    '',
    NO_CHANGE,
    '',
    boundNote(evidence.tailsTruncated),
  ].join('\n');
}

function reviewPrompt(digests: DigestFold[], evidence: IntakeEvidence): string {
  const admitted = digests.reduce((sum, digest) => sum + digest.admitted, 0);
  const queued = digests.reduce((sum, digest) => sum + digest.queued, 0);
  const candidates = digests.reduce((sum, digest) => sum + digest.candidates, 0);
  const drops: Record<string, number> = {};
  for (const digest of digests) for (const [stage, count] of Object.entries(digest.drops)) drops[stage] = (drops[stage] ?? 0) + count;
  const dropText = Object.entries(drops).sort((a, b) => b[1] - a[1]).map(([stage, count]) => `${stage}=${count}`).join(', ');
  const named = [...digests].sort((a, b) => b.admitted - a.admitted || (a.name < b.name ? -1 : 1)).slice(0, MAX_NAMED_DIGESTS);
  const perDigest = named.map((digest) => `${digestName(digest.name)} admits ${digest.admitted} of ${digest.candidates} proposal bullet(s)`).join('; ');
  const shippedText = evidence.shippedLines === null
    ? ' The jobs ledger was unreadable, so shipped dedup ran against the queue corpus alone — the same default `research-digest --apply` uses when --shipped is omitted.'
    : '';
  const unreadableText = evidence.digestsUnreadable > 0
    ? ` ${evidence.digestsUnreadable} scanned digest file(s) were unreadable and contributed nothing — their proposals, if any, are unknown, not zero.`
    : '';
  const more = digests.length > named.length ? `; ${digests.length - named.length} more scanned digest(s) also carry proposals` : '';
  return [
    `Phantom's research digests hold ${candidates} proposal bullet(s) across ${digests.length} file(s); the review plan admits ${admitted} of them today${queued < admitted ? ` (one --apply run would queue ${queued} under the plan's per-digest bound)` : ''} — and dedup against the retained queue/router-queue.md window found no match for them.`,
    '',
    `planResearchDigest scored, deduped against the queue corpus and shipped evidence, and linted every survivor through the restocker's own admission lint; drops by stage: ${dropText || 'none'}. Per-digest: ${perDigest}${more}.${shippedText}${unreadableText}`,
    '',
    EVIDENCE,
    '',
    `The review gate is deliberately manual — nothing reaches a queue by default — but with no scheduled consumer the admitted proposals are work the fleet already researched and scored, sitting unqueued. Run the review pass per digest: \`phm fleet research-digest --file docs/research/<name> --queue <runs>/queue/router-queue.md --shipped <landed-ids> --apply\` writes only proposals that re-pass parse, dedup and lint under the shared research-digest lock, atomically; or wire the digest review into a scheduled seam if unattended queueing is inside the fleet's authority. Proposals dropped at lint name real spec bugs (bad repo=, a missing acceptance tail, an unreachable pool) — fix the digest or the lint input, never bypass the gate.`,
    '',
    NO_CHANGE,
    '',
    boundNote(evidence.tailsTruncated),
  ].join('\n');
}

function intakeItem(kind: 'restock' | 'digest', title: string, prompt: string, repo: string): CloudBacklogItem {
  const seed = kind === 'restock' ? 'research-intake-restock-starved' : 'research-intake-digest-review';
  const id = `research-intake-${createHash('sha256').update(seed).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: 'research-intake',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the research intake's two stages no cadence consumes. Total: any
 * read or plan failure yields no items rather than throwing into
 * discovery.
 */
export async function researchIntakeBacklogItems(opts: ResearchIntakeItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env.startsWith('/') ? env : join(home, '.ashlr-runs');
    })();
    let checkoutDir = opts.checkoutDir;
    if (checkoutDir === undefined) {
      try {
        checkoutDir = mirrorPathFor(repo);
      } catch {
        return [];
      }
    }
    const researchDir = join(checkoutDir, 'docs', 'research');
    const queuePath = opts.queuePath ?? join(runsDir, 'queue', 'router-queue.md');
    const jobsPath = opts.jobsPath ?? join(runsDir, 'metrics', 'jobs.jsonl');
    const evidence = await gatherIntakeEvidence(opts, researchDir, queuePath, jobsPath);
    if (evidence === null) return [];

    const items: CloudBacklogItem[] = [];
    if (evidence.topics !== null && evidence.topics > 0 && evidence.researchIds === 0) {
      items.push(intakeItem('restock', 'Research-topic restock has never queued a job', starvedPrompt(evidence.topics, evidence), repo));
    }
    const proposalDigests = evidence.digests.filter((digest) => digest.admitted > 0);
    if (proposalDigests.length > 0) {
      items.push(intakeItem('digest', 'Research digest proposals pass the gate but were never queued', reviewPrompt(proposalDigests, evidence), repo));
    }
    return items;
  } catch {
    return [];
  }
}
