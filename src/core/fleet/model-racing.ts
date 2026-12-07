/**
 * src/core/fleet/model-racing.ts — M166: Model Racing + Distillation Dataset
 *
 * Races the LOCAL engine (qwen3-coder / any api-model) against a FRONTIER
 * engine (claude or codex) on the SAME work item. The frontier diff is the
 * teacher target for later fine-tuning the local model. Accumulates a
 * distillation dataset at ~/.ashlr/racing/<date>.jsonl.
 *
 * Flag-gated: cfg.foundry.modelRacing.enabled (DEFAULT false — doubles
 * inference cost per raced task; opt-in only).
 *
 * Never-throws: any internal error is caught and surfaced in the result.
 * Secret-safe: diffs are scrubbed before writing to disk.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  existsSync,
  mkdirSync,
  appendFileSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import type { AshlrConfig, EngineId, WorkItem, Proposal } from '../types.js';
import { judgeProposal, type ManagerVerdict } from './manager.js';
import { scoreVerdict } from './verdict-score.js';
import { recordDecision } from './decisions-ledger.js';
import { causalMetadataFromProposal } from '../learning/causal.js';
import {
  runApiModelSandboxed,
  runEngineSandboxed,
  type SandboxedEngineResult,
} from '../run/sandboxed-engine.js';
import { resolveEngineSpec } from '../run/engine-registry.js';
import { loadProposal } from '../inbox/store.js';
import { scrubSecrets } from '../util/scrub.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface RaceResult {
  /** Engine id used for the local run (e.g. 'local-coder'). */
  localEngine: string;
  /** Engine id used for the frontier run (e.g. 'claude'). */
  frontierEngine: string;
  /** Proposal id from the local run, if any. */
  localProposalId?: string;
  /** Proposal id from the frontier run, if any. */
  frontierProposalId?: string;
  /** Judge score for local (0 = failed / no proposal). */
  localScore: number;
  /** Judge score for frontier (0 = failed / no proposal). */
  frontierScore: number;
  /** Which side won: 'local' | 'frontier' | 'tie'. */
  winner: 'local' | 'frontier' | 'tie';
  /** Absolute point difference: frontierScore − localScore (may be negative). */
  scoreDelta: number;
}

/** One persisted record in ~/.ashlr/racing/<date>.jsonl. */
export interface RaceRecord {
  taskId: string;
  taskTitle: string;
  /** Secret-scrubbed unified diff from the local run. Teacher INPUT. */
  localDiff: string;
  /** Secret-scrubbed unified diff from the frontier run. Teacher TARGET. */
  frontierDiff: string;
  localScore: number;
  frontierScore: number;
  winner: 'local' | 'frontier' | 'tie';
  ts: string;
}

export interface RacingStats {
  /** Total races persisted. */
  races: number;
  /** Fraction of races where frontier won (0..1). */
  frontierWinRate: number;
  /** Average (frontierScore − localScore) over all races. */
  avgScoreDelta: number;
  /** Number of races where local won. */
  localWins: number;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Directory for distillation dataset: ~/.ashlr/racing/ */
function racingDir(): string {
  return join(homedir(), '.ashlr', 'racing');
}

/** Today's JSONL path: ~/.ashlr/racing/YYYY-MM-DD.jsonl */
function todayPath(): string {
  const today = new Date().toISOString().slice(0, 10); // 'YYYY-MM-DD'
  return join(racingDir(), `${today}.jsonl`);
}

/** Ensure the racing directory exists. Never throws. */
function ensureDir(): void {
  try {
    const dir = racingDir();
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  } catch {
    // best-effort
  }
}

/**
 * Run one side of the race through the runner that owns its engine kind:
 * api-model specs run in-process via runApiModelSandboxed; cli-agent (and
 * every other spec kind, including unknown engines) run through
 * runEngineSandboxed, which refuses unsupported engines honestly — a race
 * on a missing engine records a failed side, never throws.
 */
async function runRacerSide(
  engine: string,
  goal: string,
  cfg: AshlrConfig,
  opts: { sourceRepo: string; propose: boolean; runId: string; signal?: AbortSignal },
): Promise<SandboxedEngineResult> {
  const spec = resolveEngineSpec(engine, cfg);
  const run = spec?.kind === 'api-model' ? runApiModelSandboxed : runEngineSandboxed;
  return run(engine as EngineId, goal, cfg, opts);
}

/** Resolve the local engine to race. Default: 'local-coder'. */
function resolveLocalEngine(cfg: AshlrConfig): string {
  const racing = cfg.foundry?.modelRacing;
  return racing?.localEngine ?? 'local-coder';
}

/** Resolve the frontier engine to race. Default: 'claude'. */
function resolveFrontierEngine(cfg: AshlrConfig): string {
  const racing = cfg.foundry?.modelRacing;
  return racing?.frontierEngine ?? 'claude';
}

/**
 * Build a minimal judge client for scoring. Uses the Claude CLI path when
 * available (same approach as manager.ts resolveJudgeClient), falling back to
 * a no-op that returns an empty string (triggering the parse-failure → 'review'
 * safe path in judgeProposal).
 */
function buildMinimalJudgeClient(): { complete: (system: string, user: string) => Promise<string> } {
  return {
    complete: async (_system: string, _user: string): Promise<string> => {
      // Minimal stub: returns empty string → judgeProposal parse-failure path
      // returns a safe 'review' verdict with score 0. In production use,
      // callers should pass a real client. The race result still records
      // scores of 0 for unscored runs (never throws).
      return '';
    },
  };
}

/**
 * A parse/network judge failure is a synthetic fallback, not a real
 * judgment (see judgeProposal's fallback() in manager.ts) — judgeProposal
 * never throws for it, it just returns a ManagerVerdict tagged
 * `judgeFailure`. Without recording it explicitly, that failure is
 * invisible to BOTH judge-trace (already skipped on failure) and the
 * decisions ledger, so the dashboard's judgeFailures24h counter can't see
 * it. Mirrors the exact recording convention used by
 * fleet/automerge-pass.ts:224-246 and fleet/manager.ts's runManager loop.
 *
 * Only recorded when the caller supplied a REAL judge client via
 * opts.judgeClient. The default client (buildMinimalJudgeClient, used when
 * no client is passed) always returns '' and therefore always trips the
 * parse-failure fallback — that is a deliberate "no judge configured"
 * no-op (the same case manager.ts's own no-client path treats as
 * 'no judge available', NOT as a judgeFailure), not a real infrastructure
 * fault. Recording it unconditionally would make judgeFailures24h report a
 * permanent 100% failure rate for every unconfigured race instead of
 * reflecting genuine judge-call health.
 */
function recordRaceJudgeFailure(
  proposal: Proposal,
  verdict: ManagerVerdict,
  judgeClient: { complete: (system: string, user: string) => Promise<string>; model?: string },
  judgeClientIsReal: boolean,
): void {
  if (!judgeClientIsReal || !verdict.judgeFailure) return;
  try {
    const ts = new Date().toISOString();
    recordDecision({
      ts,
      proposalId: proposal.id,
      ...causalMetadataFromProposal(proposal, {
        ts,
        learningSource: 'decision-ledger',
        labelBasis: 'judge-verdict',
      }),
      action: 'judged',
      engine: judgeClient.model ?? 'unknown',
      model: judgeClient.model ?? 'unknown',
      verdict: verdict.verdict,
      detail: verdict.judgeFailure === 'parse' ? 'judge-parse-failure' : 'judge-network-failure',
    });
  } catch { /* best-effort — never disrupts the race */ }
}

/** Persist one race record. Never throws. */
function persistRace(record: RaceRecord): void {
  try {
    ensureDir();
    appendFileSync(todayPath(), JSON.stringify(record) + '\n', 'utf8');
  } catch {
    // best-effort: disk write failure must not propagate
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Race the SAME work item through the local engine AND a frontier engine.
 * Scores each via judgeProposal, determines the winner + score delta, and
 * persists the record to the distillation dataset.
 *
 * - Flag-gated: returns a zeroed no-op result when cfg.foundry.modelRacing is
 *   absent or enabled:false.
 * - Never throws: any run/judge failure is caught; the failing side scores 0.
 * - Each side runs through the runner for its engine kind
 *   (runApiModelSandboxed for api-model specs, runEngineSandboxed otherwise),
 *   so frontier cli-agent engines like 'claude' actually execute.
 * - The judged diff and the persisted distillation record come from the
 *   FILED inbox proposal (loadProposal), not the run's task result text —
 *   tasks[0].result is agent prose, not a patch.
 * - Diffs are secret-scrubbed before writing to disk.
 *
 * @param item  The work item to race on.
 * @param cfg   AshlrConfig — must have foundry.modelRacing.enabled:true to run.
 * @param opts  Optional overrides (judgeClient, sourceRepo, signal).
 */
export async function raceTask(
  item: WorkItem,
  cfg: AshlrConfig,
  opts?: {
    /** Judge client to use for scoring. Defaults to a minimal no-op stub. */
    judgeClient?: { complete: (system: string, user: string) => Promise<string>; model?: string };
    /** Source repo path for the sandbox. Defaults to item.repo. */
    sourceRepo?: string;
    /** Caller-owned cancellation (daemon off-tick deadline / shutdown). */
    signal?: AbortSignal;
  },
): Promise<RaceResult> {
  // ----- Flag gate (default OFF) -----
  const racing = cfg.foundry?.modelRacing;
  if (!racing?.enabled) {
    return {
      localEngine: resolveLocalEngine(cfg),
      frontierEngine: resolveFrontierEngine(cfg),
      localScore: 0,
      frontierScore: 0,
      winner: 'tie',
      scoreDelta: 0,
    };
  }

  const localEngine = resolveLocalEngine(cfg);
  const frontierEngine = resolveFrontierEngine(cfg);
  const sourceRepo = opts?.sourceRepo ?? item.repo ?? process.cwd();
  const judgeClient = opts?.judgeClient ?? buildMinimalJudgeClient();
  const judgeClientIsReal = opts?.judgeClient !== undefined;

  /**
   * Run one engine on the item, then judge the FILED proposal it produced.
   * The filed inbox proposal is the authoritative captured diff — judging
   * it (rather than a stub built from run-task prose) gives the verdict the
   * real title/summary/repo/diff the normal proposal pipeline would see.
   * A run that produced no loadable proposal scores 0 — there is nothing
   * judgeable, and recording a prose blob as a "diff" would poison the
   * distillation dataset.
   */
  const raceOneSide = async (
    engine: string,
    side: 'local' | 'frontier',
  ): Promise<{ proposalId?: string; diff?: string; score: number }> => {
    if (opts?.signal?.aborted) return { score: 0 };
    const result = await runRacerSide(engine, item.detail ?? item.title, cfg, {
      sourceRepo,
      propose: true,
      runId: `race-${side}-${item.id}`,
      ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
    });
    const proposalId = result.proposalId;
    const filed = proposalId ? loadProposal(proposalId) : null;
    const diff = filed?.diff;
    if (!filed || !diff) return { proposalId, score: 0 };
    try {
      const verdict = await judgeProposal(
        filed,
        cfg,
        judgeClient,
        opts?.signal !== undefined ? { signal: opts.signal } : {},
      );
      const score = scoreVerdict(verdict);
      recordRaceJudgeFailure(filed, verdict, judgeClient, judgeClientIsReal);
      return { proposalId, diff, score };
    } catch {
      return { proposalId, diff, score: 0 };
    }
  };

  // ----- Run local, then frontier (skipped early when aborted) -----
  let local: { proposalId?: string; diff?: string; score: number };
  let frontier: { proposalId?: string; diff?: string; score: number };
  try {
    local = await raceOneSide(localEngine, 'local');
  } catch {
    local = { score: 0 };
  }
  try {
    frontier = await raceOneSide(frontierEngine, 'frontier');
  } catch {
    frontier = { score: 0 };
  }
  const localProposalId = local.proposalId;
  const frontierProposalId = frontier.proposalId;
  const localDiff = local.diff;
  const frontierDiff = frontier.diff;
  const localScore = local.score;
  const frontierScore = frontier.score;

  // ----- Determine winner -----
  const scoreDelta = frontierScore - localScore;
  const winner: 'local' | 'frontier' | 'tie' =
    frontierScore > localScore ? 'frontier' :
    localScore > frontierScore ? 'local' :
    'tie';

  // ----- Persist distillation record (secret-scrubbed) -----
  const record: RaceRecord = {
    taskId: item.id,
    taskTitle: item.title,
    localDiff: scrubSecrets(localDiff ?? ''),
    frontierDiff: scrubSecrets(frontierDiff ?? ''),
    localScore,
    frontierScore,
    winner,
    ts: new Date().toISOString(),
  };
  persistRace(record);

  return {
    localEngine,
    frontierEngine,
    localProposalId,
    frontierProposalId,
    localScore,
    frontierScore,
    winner,
    scoreDelta,
  };
}

/**
 * Aggregate stats from the persisted distillation dataset.
 * Reads all JSONL files under ~/.ashlr/racing/.
 * Never throws — returns zeroed stats on any read/parse error.
 */
export function racingStats(): RacingStats {
  try {
    const dir = racingDir();
    if (!existsSync(dir)) {
      return { races: 0, frontierWinRate: 0, avgScoreDelta: 0, localWins: 0 };
    }

    const files = readdirSync(dir).filter(f => f.endsWith('.jsonl'));
    let races = 0;
    let frontierWins = 0;
    let localWins = 0;
    let totalDelta = 0;

    for (const file of files) {
      try {
        const lines = readFileSync(join(dir, file), 'utf8')
          .split('\n')
          .filter(l => l.trim().length > 0);

        for (const line of lines) {
          try {
            const rec = JSON.parse(line) as RaceRecord;
            races++;
            totalDelta += (rec.frontierScore - rec.localScore);
            if (rec.winner === 'frontier') frontierWins++;
            if (rec.winner === 'local') localWins++;
          } catch {
            // skip malformed lines
          }
        }
      } catch {
        // skip unreadable files
      }
    }

    return {
      races,
      frontierWinRate: races > 0 ? frontierWins / races : 0,
      avgScoreDelta: races > 0 ? totalDelta / races : 0,
      localWins,
    };
  } catch {
    return { races: 0, frontierWinRate: 0, avgScoreDelta: 0, localWins: 0 };
  }
}

// ---------------------------------------------------------------------------
// Racing journal reader (bounded — used by the daemon's sampled sync)
// ---------------------------------------------------------------------------

/** Per-file byte bound; matches the improve racing-outcome backlog reader. */
const RACING_JOURNAL_MAX_FILE_BYTES = 8 * 1024 * 1024;
/** File-count bound on the newest-first scan. */
const RACING_JOURNAL_MAX_FILES = 62;
/** Default dedup window: a taskId raced inside this span is never re-raced. */
export const RACING_DEFAULT_DEDUP_WINDOW_MS = 7 * 24 * 60 * 60_000;

export interface RacingJournalSummary {
  /** Parseable records found inside the scanned window. */
  recordsScanned: number;
  /** Records whose ts falls on the current UTC day (daily-cap input). */
  today: number;
  /** Newest record timestamp in ms, or null when nothing parsed. */
  newestMs: number | null;
  /** taskIds stamped inside the dedup window — never race these again. */
  racedTaskIds: ReadonlySet<string>;
  /**
   * False when the bounded read could not prove the window complete
   * (oversized/unreadable file, or the file bound hit mid-window). Callers
   * gating spend on this data must treat !complete as "unknown", not empty.
   */
  complete: boolean;
}

/**
 * Bounded newest-first read of the racing JSONL journal. Files are named by
 * write-day (YYYY-MM-DD.jsonl) so ISO names sort chronologically; the scan
 * stops once file dates fall before the dedup window (today's file is always
 * inside it). Never throws.
 */
export function readRacingJournalSummary(
  dir: string,
  opts: {
    nowMs?: number;
    dedupWindowMs?: number;
    maxFiles?: number;
    maxFileBytes?: number;
  } = {},
): RacingJournalSummary {
  const racedTaskIds = new Set<string>();
  const summary: RacingJournalSummary = {
    recordsScanned: 0,
    today: 0,
    newestMs: null,
    racedTaskIds,
    complete: true,
  };
  try {
    if (!existsSync(dir)) return summary;
    const nowMs = opts.nowMs ?? Date.now();
    const windowMs = opts.dedupWindowMs ?? RACING_DEFAULT_DEDUP_WINDOW_MS;
    const maxFiles = opts.maxFiles ?? RACING_JOURNAL_MAX_FILES;
    const maxFileBytes = opts.maxFileBytes ?? RACING_JOURNAL_MAX_FILE_BYTES;
    const todayUtc = new Date(nowMs).toISOString().slice(0, 10);
    const windowStartMs = nowMs - windowMs;
    const windowStartDate = new Date(windowStartMs).toISOString().slice(0, 10);
    const names = readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .sort()
      .reverse();
    let scanned = 0;
    for (const name of names) {
      const fileDate = name.slice(0, 10);
      if (fileDate < windowStartDate) break;
      if (scanned >= maxFiles) {
        summary.complete = false;
        break;
      }
      scanned++;
      const filePath = join(dir, name);
      let text: string;
      try {
        const st = statSync(filePath);
        if (!st.isFile() || st.size > maxFileBytes) {
          summary.complete = false;
          continue;
        }
        text = readFileSync(filePath, 'utf8');
      } catch {
        summary.complete = false;
        continue;
      }
      for (const line of text.split('\n')) {
        if (line.trim().length === 0) continue;
        let rec: RaceRecord;
        try {
          rec = JSON.parse(line) as RaceRecord;
        } catch {
          continue;
        }
        if (typeof rec.taskId !== 'string' || typeof rec.ts !== 'string') continue;
        summary.recordsScanned++;
        const tsMs = Date.parse(rec.ts);
        if (!Number.isFinite(tsMs)) continue;
        if (summary.newestMs === null || tsMs > summary.newestMs) summary.newestMs = tsMs;
        if (tsMs >= windowStartMs) racedTaskIds.add(rec.taskId);
        if (new Date(tsMs).toISOString().slice(0, 10) === todayUtc) summary.today++;
      }
    }
    return summary;
  } catch {
    summary.complete = false;
    return summary;
  }
}
