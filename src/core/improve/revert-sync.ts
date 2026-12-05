/**
 * revert-sync.ts — the scheduled producer for the revert-outcomes ledger.
 *
 * `improve/revert-outcomes.jsonl` (./revert-ledger.ts) is the evidence
 * store behind every git-history revert consumer: the router's hold-rate
 * fold (router/outcomes.ts, weight-proposals.ts), observe-sync's
 * checkout-free `reverted` observations for cloud/Devin/fleet tasks,
 * community-seats' per-agent revert verdicts on outside PRs,
 * area-outcomes, skill-nudge, lesson withholding via revertedPrKeys and
 * the daemon's reward-signal fold. Until now the only writer was the
 * manual `phm fleet reverts --repo-dir <dir> --prs <file> --record` verb
 * (./revert-scan.ts via src/cli/fleet-reverts.ts): an operator had to
 * export gh's merged-PR list per repo, point the scan at a checkout with
 * the ref already fetched, and run it by hand. Nothing scheduled it, so
 * a merge reverted in git history reached the ledger only when someone
 * remembered the verb — the consumers above read 'missing' or a stale
 * prefix and every downstream verdict stayed blind to reverts no
 * jobs-ledger, cloud-task or post-merge-observation row named. (The
 * daemon's outcome-watcher covers a different cohort: auto-merged
 * inbox proposals, not fleet or community merges.)
 *
 * This sync closes that gap on the cloud scheduler's hourly improve
 * tick, beside syncOutsidePrOutcomes and syncCloudOutcomeObservations —
 * it runs FIRST in that job so the standing revert set the outside-PR
 * outcomes read and the observation fold consult is fresh in the same
 * pass. Per present fleet mirror it:
 *
 *   1. enumerates merged PRs through the same bounded `gh pr list
 *      --state merged --json url,number,mergeCommit,mergedAt` read the
 *      manual verb's docs prescribe — windowed to REVERT_SYNC_GH_LOOKBACK_MS
 *      (a week: the 72h revert window plus missed-pass margin), capped at
 *      REVERT_SYNC_GH_LIMIT rows, run inside the mirror so gh resolves
 *      the repo from its origin remote;
 *   2. adds every PR the ledger already recorded for that repo as a
 *      candidate built from the record's own mergeSha/mergedAt — gh is
 *      not needed to re-resolve a recorded revert, and rescan is the only
 *      way a later reland (`relandedBy`) ever clears a standing key;
 *   3. resolves the mirror's scan ref exactly like the manual report
 *      (origin/HEAD, then HEAD — mirrors carry no origin/HEAD, so HEAD,
 *      the base branch the daemon's mirror-prep phase resets to
 *      origin/<base> every tick) and runs the same 72h-window detector
 *      over a `--since`-bounded `git log` — bounded to
 *      REVERT_SYNC_LOG_BASE_MS normally, extended back to the oldest
 *      recorded revert for that repo so reland evidence keeps resolving;
 *   4. appends detections through recordRevertOutcomes — deduplicated,
 *      fail-closed on a non-intact ledger.
 *
 * Honesty rules, same as the sibling syncs:
 *  - Total. An unreadable ledger contributes nothing and refuses the
 *    whole pass up front (recordRevertOutcomes would refuse anyway);
 *    a missing ledger is a genuine empty evidence set. A mirror that is
 *    gone, a ref git cannot read, a failed gh export, a failed git log
 *    or a failed append degrades that repo or the pass — never throws,
 *    never guesses.
 *  - Bounded. At most REVERT_SYNC_MAX_REPOS mirrors per pass, one gh
 *    list and one git log per repo, REVERT_SYNC_GH_LIMIT export rows —
 *    one slow repo can never flood the tick. Mirrors past the cap are
 *    counted, not silently dropped.
 *  - Freshness is evidence, not assumption. Each repo result names the
 *    scanned ref and head commit (the same coverage claim
 *    revert.scan.v1 makes); a mirror whose head predates the log window
 *    is skipped as 'stale-head' rather than scanned for nothing, and a
 *    truncated gh export sets hitLimit so "no reverts" is never read as
 *    "no coverage".
 *  - gh absent is not a stopped pass. The git side still resolves
 *    recorded reverts and relands — only NEW-merge discovery degrades,
 *    reported as gh:'missing' with per-repo candidates from the ledger
 *    alone.
 *  - Idempotent. recordRevertOutcomes skips exact duplicates, so a
 *    second pass on unchanged history appends nothing; a deeper scan
 *    that finds a reland appends the differing record, matching the
 *    manual verb's semantics exactly.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { credentialExecFile as execFile, credentialExecFileSync as execFileSync } from '../integrations/secrets.js';
import { listMirrors, type MirrorStatus } from '../fleet/mirrors.js';
import type { OutsidePrsGhRunner } from '../fleet/outside-prs.js';
import type { ObserveExec } from './observe.js';
import { prKey } from './lesson-trial.js';
import { revertCandidatesFromExport, resolveRevertScanRef } from './revert-scan.js';
import {
  REVERT_LOG_FORMAT,
  REVERT_WINDOW_MS,
  revertOutcomeRecords,
  type RevertCandidate,
  type RevertOutcomeRecord,
} from './reverted.js';
import {
  readRevertOutcomeRecords,
  recordRevertOutcomes,
  revertOutcomesLedgerPath,
  type RevertLedgerRead,
  type RevertRecordResult,
} from './revert-ledger.js';

const GH_BIN = 'gh';
const GH_TIMEOUT_MS = 15_000;
const MAX_JSON_CHARS = 512 * 1024;
/** Mirrors scanned per pass — the grant's repo list is small; the cap is defensive. */
export const REVERT_SYNC_MAX_REPOS = 12;
/** gh merged-PR rows fetched per repo per pass. */
export const REVERT_SYNC_GH_LIMIT = 500;
/**
 * Merged-PR lookback for the gh export: the 72h revert window plus four
 * days of margin, so merges whose windows closed during a scheduler or
 * gh outage still reach the scan. Older merges can only matter through
 * ledger-recorded reverts, which step 2 supplies without gh.
 */
export const REVERT_SYNC_GH_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Base `git log --since` window: covers every commit that could revert a
 * fetched merge (a merge at the lookback edge can be reverted up to 72h
 * later) plus skew margin. Per repo it extends back to the oldest
 * recorded revert so reland evidence keeps resolving.
 */
export const REVERT_SYNC_LOG_BASE_MS = 8 * 24 * 60 * 60 * 1000;
/** Margin subtracted from the oldest recorded revert when extending the log window. */
const LEDGER_SINCE_MARGIN_MS = 60 * 60 * 1000;
/** Same git flags reverted.ts/revert-scan.ts run under: no hooks, no fsmonitor. */
const GIT = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];

/** Same spawn shape as outside-prs.ts's realGh / outside-pr-outcomes.ts's: no shell, array args, tight timeout. */
const realGh: OutsidePrsGhRunner = (cwd, args) =>
  new Promise((resolveOut) => {
    try {
      execFile(GH_BIN, [...args], {
        cwd, timeout: GH_TIMEOUT_MS, encoding: 'utf8', maxBuffer: MAX_JSON_CHARS * 2, windowsHide: true,
        env: { ...process.env, GH_HOST: 'github.com', GH_NO_UPDATE_NOTIFIER: '1', GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
      }, (err, stdout) => resolveOut(err || typeof stdout !== 'string' ? null : stdout.trim()));
    } catch {
      resolveOut(null);
    }
  });

/** Same exec shape reverted.ts's realExec uses: sync, scrubbed, 64 MiB cap. */
const realExec: ObserveExec = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });

/** Per-repo gh outcome: 'ok' rows parsed, 'failed' the export read/parse failed, 'unavailable' gh absent this pass. */
export type RevertSyncRepoGh = 'ok' | 'failed' | 'unavailable';

/** Per-repo outcome of one pass. */
export interface RevertSyncRepoResult {
  /** `owner/name` — the only repo spelling that leaves this module. */
  repo: string;
  state: 'scanned' | 'skipped' | 'failed';
  /** Bounded skip/failure vocabulary; absent on 'scanned'. */
  reason?: 'no-git-dir' | 'no-ref' | 'stale-head' | 'log-failed';
  /** gh outcome this pass — 'failed' narrows candidate coverage but never stops the git scan. */
  gh?: RevertSyncRepoGh;
  /** The resolved scan ref and head commit — the coverage claim, like revert.scan.v1's. */
  ref?: string;
  head?: { sha: string; at: string };
  /** gh merged rows inside the lookback window (0 when gh was unavailable or failed). */
  listed?: number;
  /** True when gh's --limit may have cut the export short. */
  hitLimit?: boolean;
  /** Candidates evaluated: gh-windowed merges plus ledger-recorded PRs for the repo. */
  candidates: number;
  /** Detections this repo's scan produced (pre-dedup). */
  records: number;
}

export interface RevertOutcomeSyncResult {
  /** 'ok' = the pass ran to completion (per-repo degradation still possible). */
  state: 'ok' | 'ledger-unreadable' | 'source-unavailable';
  /** Ledger integrity reasons when state is 'ledger-unreadable'. */
  reasons: string[];
  /** 'missing' when the gh probe failed — ledger candidates still scanned. */
  gh: 'available' | 'missing';
  /** Present mirrors enumerated this pass. */
  repos: number;
  /** Mirrors actually scanned (subset of repos; the rest skipped or failed). */
  scanned: number;
  skipped: number;
  failed: number;
  /** Present mirrors beyond REVERT_SYNC_MAX_REPOS — counted, never silently dropped. */
  overflow: number;
  candidates: number;
  /** Detections across all repos before ledger dedup. */
  records: number;
  appended: number;
  duplicates: number;
  /** ISO time of the ledger append; absent when nothing was appended or the append failed. */
  appendedAt?: string;
  /** Set when the pass stopped early; absent on a complete run. */
  reason?: 'append-failed';
  repoResults: RevertSyncRepoResult[];
}

export interface RevertSyncDeps {
  /** Mirror enumeration; defaults to listMirrors(). Present mirrors only are scanned. */
  mirrors?: () => readonly MirrorStatus[];
  /** gh runner; defaults to the realGh spawn. */
  gh?: OutsidePrsGhRunner;
  /** git exec for ref resolution and the bounded history log; defaults to realExec. */
  exec?: ObserveExec;
  /** Revert-ledger read; defaults to readRevertOutcomeRecords(ledgerPath). */
  ledger?: () => RevertLedgerRead;
  /** Ledger append; defaults to recordRevertOutcomes(records, { path: ledgerPath }). */
  record?: (records: readonly RevertOutcomeRecord[]) => RevertRecordResult;
  /** Ledger path for the default ledger/record seams (tests). */
  ledgerPath?: string;
  now?: () => Date;
  /** Mirrors scanned per pass (default REVERT_SYNC_MAX_REPOS). */
  maxRepos?: number;
  /** gh merged-PR lookback (default REVERT_SYNC_GH_LOOKBACK_MS). */
  ghLookbackMs?: number;
  /** Base git-log window (default REVERT_SYNC_LOG_BASE_MS). */
  logBaseMs?: number;
}

/** UTC `YYYY-MM-DD` for the gh `merged:>=` qualifier — day granularity, client filter tightens. */
const ghSearchDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * One repo's pass: ledger candidates + gh export → bounded git log →
 * detections. Never throws; every failure lands in the repo result.
 */
async function scanRepo(
  mirror: { nameWithOwner: string; path: string },
  ctx: {
    gh: OutsidePrsGhRunner | null;
    exec: ObserveExec;
    ledgerRecords: readonly RevertOutcomeRecord[];
    nowMs: number;
    ghCutoffMs: number;
    logBaseMs: number;
    ghLimit: number;
  },
): Promise<{ result: RevertSyncRepoResult; records: RevertOutcomeRecord[] }> {
  const base: RevertSyncRepoResult = { repo: mirror.nameWithOwner, state: 'scanned', candidates: 0, records: 0 };
  const repoDir = mirror.path;
  if (!existsSync(join(repoDir, '.git'))) {
    return { result: { ...base, state: 'skipped', reason: 'no-git-dir' }, records: [] };
  }
  const resolved = resolveRevertScanRef(repoDir, null, ctx.exec);
  if (resolved === null) {
    return { result: { ...base, state: 'failed', reason: 'no-ref' }, records: [] };
  }
  base.ref = resolved.ref;
  base.head = { sha: resolved.sha, at: resolved.at };

  // Ledger-recorded PRs for this repo first — they need no gh, and
  // rescan is the only way a later reland (`relandedBy`) ever clears a
  // standing key. Oldest recorded revert sets how deep the log must go.
  const seen = new Set<string>();
  const ledgerCandidates: RevertCandidate[] = [];
  let oldestRevertedMs = Number.POSITIVE_INFINITY;
  for (const rec of ctx.ledgerRecords) {
    if (rec.repository.toLowerCase() !== mirror.nameWithOwner.toLowerCase()) continue;
    const revertedMs = Date.parse(rec.revertedAt);
    if (Number.isFinite(revertedMs)) oldestRevertedMs = Math.min(oldestRevertedMs, revertedMs);
    const key = prKey(rec.repository, rec.number);
    if (seen.has(key)) continue;
    seen.add(key);
    ledgerCandidates.push({ repository: rec.repository, number: rec.number, mergeSha: rec.mergeSha, mergedAt: rec.mergedAt });
  }

  // The log window: base lookback, extended back to just before the
  // oldest recorded revert so its reland chain stays in view. A mirror
  // head older than the window holds no commits the scan could use —
  // skip before paying the gh call.
  const sinceMs = Math.min(ctx.nowMs - ctx.logBaseMs, oldestRevertedMs - LEDGER_SINCE_MARGIN_MS);
  const headMs = Date.parse(resolved.at);
  if (Number.isFinite(headMs) && headMs < sinceMs) {
    return { result: { ...base, state: 'skipped', reason: 'stale-head' }, records: [] };
  }

  // The gh merged export (windowed) — new-merge discovery. A failed or
  // absent gh narrows candidate coverage only; ledger candidates still
  // scan, so recorded reverts and relands keep resolving.
  const candidates: RevertCandidate[] = [...ledgerCandidates];
  let listed = 0;
  let hitLimit = false;
  if (ctx.gh === null) {
    base.gh = 'unavailable';
  } else {
    const raw = await ctx.gh(repoDir, [
      'pr', 'list', '--state', 'merged', '--limit', String(ctx.ghLimit),
      '--search', `merged:>=${ghSearchDate(ctx.ghCutoffMs)}`, '--json', 'url,number,mergeCommit,mergedAt',
    ]);
    const parsed = raw === null ? null : (() => { try { return JSON.parse(raw) as unknown; } catch { return null; } })();
    if (!Array.isArray(parsed)) {
      base.gh = 'failed';
    } else {
      base.gh = 'ok';
      listed = parsed.length;
      hitLimit = listed >= ctx.ghLimit;
      const { candidates: ghCandidates } = revertCandidatesFromExport(raw!);
      for (const c of ghCandidates) {
        // A parseable mergedAt outside the lookback is provably dead —
        // its 72h window closed before the cutoff; null stays (the
        // detector bounds it by the merge commit's own committer time).
        const mergedMs = typeof c.mergedAt === 'string' ? Date.parse(c.mergedAt) : Number.NaN;
        if (Number.isFinite(mergedMs) && mergedMs < ctx.ghCutoffMs) continue;
        const key = prKey(c.repository, c.number);
        if (seen.has(key)) continue;
        seen.add(key);
        candidates.push(c);
      }
    }
  }
  base.listed = listed;
  base.hitLimit = hitLimit || undefined;
  base.candidates = candidates.length;
  if (candidates.length === 0) return { result: base, records: [] };

  let log: string;
  try {
    log = ctx.exec('git', [...GIT, 'log', `--format=${REVERT_LOG_FORMAT}`, `--since=${new Date(sinceMs).toISOString()}`, resolved.ref], repoDir);
  } catch {
    return { result: { ...base, state: 'failed', reason: 'log-failed' }, records: [] };
  }
  const records = revertOutcomeRecords(log, candidates);
  base.records = records.length;
  return { result: base, records };
}

/**
 * One scheduled pass over every present fleet mirror: gh merged-PR
 * exports + recorded ledger PRs → bounded git-history revert detection →
 * recordRevertOutcomes. Safe on the hourly improve tick: never throws,
 * appends nothing on a non-intact ledger, and a second pass on unchanged
 * evidence appends nothing.
 */
export async function syncRevertOutcomes(deps: RevertSyncDeps = {}): Promise<RevertOutcomeSyncResult> {
  const out: RevertOutcomeSyncResult = {
    state: 'ok', reasons: [], gh: 'available', repos: 0, scanned: 0, skipped: 0, failed: 0,
    overflow: 0, candidates: 0, records: 0, appended: 0, duplicates: 0, repoResults: [],
  };
  const now = deps.now ?? (() => new Date());
  const nowMs = now().getTime();
  const ledgerPath = deps.ledgerPath ?? revertOutcomesLedgerPath();
  let ledger: RevertLedgerRead;
  try {
    ledger = (deps.ledger ?? (() => readRevertOutcomeRecords(ledgerPath)))();
  } catch {
    return { ...out, state: 'source-unavailable' };
  }
  // Fail-closed like every consumer: a corrupt ledger refuses appends, so
  // scanning would only burn gh/git to produce records that cannot land.
  if (!ledger.intact) return { ...out, state: 'ledger-unreadable', reasons: ledger.reasons };

  let mirrors: readonly MirrorStatus[];
  try {
    mirrors = (deps.mirrors ?? listMirrors)().filter((m) => m.present);
  } catch {
    return { ...out, state: 'source-unavailable' };
  }
  out.repos = mirrors.length;
  const maxRepos = Math.max(1, deps.maxRepos ?? REVERT_SYNC_MAX_REPOS);
  out.overflow = Math.max(0, mirrors.length - maxRepos);
  const targets = mirrors.slice(0, maxRepos);

  const ghLookbackMs = Math.max(REVERT_WINDOW_MS, deps.ghLookbackMs ?? REVERT_SYNC_GH_LOOKBACK_MS);
  const logBaseMs = Math.max(REVERT_WINDOW_MS, deps.logBaseMs ?? REVERT_SYNC_LOG_BASE_MS);
  const ghCutoffMs = nowMs - ghLookbackMs;

  // One gh probe: absent gh degrades only NEW-merge discovery — the git
  // side still resolves recorded reverts and relands for every repo.
  const ghRunner = deps.gh ?? realGh;
  let ghAvailable = true;
  try {
    ghAvailable = (await ghRunner(process.cwd(), ['--version'])) !== null;
  } catch {
    ghAvailable = false;
  }
  if (!ghAvailable) out.gh = 'missing';

  const exec = deps.exec ?? realExec;
  const detections: RevertOutcomeRecord[] = [];
  for (const mirror of targets) {
    const { result, records } = await scanRepo(mirror, {
      gh: ghAvailable ? ghRunner : null,
      exec,
      ledgerRecords: ledger.records,
      nowMs,
      ghCutoffMs,
      logBaseMs,
      ghLimit: REVERT_SYNC_GH_LIMIT,
    });
    out.repoResults.push(result);
    if (result.state === 'scanned') out.scanned += 1;
    else if (result.state === 'skipped') out.skipped += 1;
    else out.failed += 1;
    out.candidates += result.candidates;
    out.records += records.length;
    detections.push(...records);
  }

  if (detections.length === 0) return out;
  const record = deps.record ?? ((records: readonly RevertOutcomeRecord[]) => recordRevertOutcomes(records, { path: ledgerPath }));
  try {
    const res = record(detections);
    out.appended = res.appended;
    out.duplicates = res.duplicates;
    if (res.appended > 0) out.appendedAt = now().toISOString();
  } catch {
    return { ...out, reason: 'append-failed' };
  }
  return out;
}
