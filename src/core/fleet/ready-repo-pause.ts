/**
 * ready-repo-pause.ts — dispatchd's repo-priority pause gate.
 *
 * The shared work market lets the owner steer per-repo throughput:
 * ~/.ashlr/repo-priority/<owner>@<repo> holds `boost`, `normal` or `pause`
 * (contrib/mac/work_market.py repo_priority, promoted from
 * repo-priority-requests/ each tick). Every tick dispatchd publishes the
 * verdict it actually used as queue/repo-shares.json —
 * {"at": NOW, "repos": {<repo_key>: {priority, score, share, ...}}} — one
 * row per repo_key() of a surviving candidate, where `priority` is the same
 * nudge repo_priority returned. In the launch fill's per-row gate order the
 * pause check runs FIRST (contrib/mac/dispatchd.py): a ready row whose
 * repo_key(repo) is "pause" is deferred (`rest.append`, `seen.add`) before
 * the claude-recovery drop, ACTIVE_LAUNCHES, retired(), the recut and
 * duplicate-request checks, the RESULT/lease drops, the empty gate, market
 * selection, quota pacing, the finished-worktree mark, launch_hold, the
 * parked/repair freshness checks and the batch/desktop-interlock legs — so
 * a paused repo's rows wait every tick on every lane until the owner
 * unpauses. The replay records that verdict as `repo_paused`.
 *
 * repo-shares.json is a runs-root read like the other market inputs, so the
 * gate evaluates on any host with a runs directory and degrades to
 * unmodelled when the file is absent or unreadable — never a guessed pause.
 * `readReadyRepoPauses` returns the paused JOB ids (each job's first valid
 * ready row decides, matching dispatchd's `seen` dedup), undefined without
 * ready text or share evidence; `repoKey` is a byte-exact port of
 * work_market.repo_key and `pausedRepoKeys` the pure repo_shares fold both
 * consumers and tests share.
 */
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { parseReadyMarketRows } from './unfed-market.js';

/** The market reason code the replay records for a repo-priority pause. */
export const REPO_PAUSED = 'repo_paused';

/** work_market.repo_key's fullmatch pattern — owner/name after lowercasing. */
const REPO_KEY = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$/;

const REPO_SHARES_MAX_BYTES = 256 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Port of work_market.repo_key: lowercase the label, prepend the `ashlrai/`
 * owner when it carries no `/`, then keep it only when it fullmatches the
 * owner/name pattern — anything else (empty, multi-slash, illegal chars)
 * yields null, which repo_priority reads as "normal" (never paused).
 * Distinct from repo-market.ts canonicalMarketRepo, which resolves bare
 * names only through the enrolled ecosystem list: dispatchd's gate keys on
 * this exact function, so a bare ready column like `mylib` maps to
 * `ashlrai/mylib` here even though canonicalMarketRepo would return null.
 */
export function repoKey(label: string): string | null {
  const lower = label.toLowerCase();
  const keyed = lower.includes('/') ? lower : `ashlrai/${lower}`;
  return REPO_KEY.test(keyed) ? keyed : null;
}

/**
 * The paused repo keys dispatchd published in queue/repo-shares.json this
 * tick: every `repos` entry whose `priority` is `pause` — the same nudge
 * work_market.repo_priority returned when repo_shares scored the market.
 * Returns null when the text is absent, unparseable or lacks a `repos`
 * record (unmodelled — the gate cannot be evaluated), else the key set,
 * empty when the dispatcher ran the market and paused nothing.
 */
export function pausedRepoKeys(text: string | null | undefined): ReadonlySet<string> | null {
  if (text === null || text === undefined) return null;
  let data: unknown;
  try { data = JSON.parse(text); } catch { return null; }
  if (!isRecord(data)) return null;
  const repos = data.repos;
  if (!isRecord(repos)) return null;
  const paused = new Set<string>();
  for (const [repo, entry] of Object.entries(repos)) {
    if (isRecord(entry) && entry.priority === 'pause') paused.add(repo);
  }
  return paused;
}

/** The filesystem seam a caller may substitute; defaults to a bounded local read. */
export interface ReadyRepoPauseIo {
  /** Bounded text read — null on missing, unreadable, non-file or oversized input. */
  readText?: (path: string, maxBytes: number) => Promise<string | null>;
}

export interface ReadyRepoPauseReadOptions {
  io?: ReadyRepoPauseIo;
}

async function probeReadText(path: string, maxBytes: number): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > maxBytes) return null;
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * The job ids dispatchd's repo-priority pause defers among the ready rows
 * the market replay can see: each surviving row's repo column repo_key()s
 * to a repo the published repo_shares marks `pause`. dispatchd checks the
 * pause FIRST in its per-row gate order — before the claude-recovery drop,
 * ACTIVE_LAUNCHES, retired() and market selection — so a paused repo's rows
 * wait on every lane; the replay records `repo_paused` for them. Only the
 * first valid row per job decides (dispatchd's `seen` dedup keeps the same
 * row), and an over-bound or unreadable repo-shares.json yields no verdicts
 * rather than a guessed pause. Returns `undefined` without ready text or
 * when the shares file cannot serve the fold — unmodelled, never wrong.
 */
export async function readReadyRepoPauses(
  root: string,
  ready: string | null,
  routerQueue?: string | null,
  options: ReadyRepoPauseReadOptions = {},
): Promise<ReadonlySet<string> | undefined> {
  if (ready === null) return undefined;
  const readText = options.io?.readText ?? probeReadText;
  const pausedKeys = pausedRepoKeys(
    await readText(join(root, 'queue', 'repo-shares.json'), REPO_SHARES_MAX_BYTES));
  if (pausedKeys === null) return undefined;
  const { rows } = parseReadyMarketRows(ready, routerQueue);
  // dispatchd's `seen` dedup keeps each job's first valid row — the repo
  // cell the pause check reads comes from that same row (f[1]).
  const firstRow = new Map<string, string>();
  for (const row of rows) {
    if (!firstRow.has(row.id)) firstRow.set(row.id, row.repoCell);
  }
  const paused = new Set<string>();
  for (const [job, repoCell] of firstRow) {
    const key = repoKey(repoCell);
    if (key !== null && pausedKeys.has(key)) paused.add(job);
  }
  return paused;
}
