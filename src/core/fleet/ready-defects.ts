/**
 * core/fleet/ready-defects.ts — which ready.tsv rows does dispatchd's own
 * launch gate provably reject, so they sit forever? The pure read behind
 * the unified inbox's `queue-defects` source.
 *
 * dispatchd's candidate pass (`contrib/mac/dispatchd.py`) counts a ready
 * row `bad` — kept in `rest`, never launched, reported only as the
 * `invalid_queue_lines` tick metric — when either gate fails:
 *
 *   1. the launch ok-check: at least five tab fields, a dispatchd job id
 *      (`JID`), a known tier, a repo cell naming a real checkout under
 *      `~/Projects/ashlrai` with no `/`, and a prompt cell whose realpath
 *      stays under `<runs>/queue/prompts/` and names a file;
 *   2. `work_market.requirements` on the row's requirements cell — for a
 *      five-column row the routed pass first resolves the spec from the
 *      matching `queue/router-queue.md` `(attrs)` envelope (the envelope
 *      replaces the spec wholesale, leaving the lane column unread) or
 *      falls back to the bare row, whose lane cell is the preferred_lane
 *      hint; a rejection is recorded as `invalid_requirements`.
 *
 * Those rows are dead work: dispatchd re-counts them every tick, they
 * never launch, and until now the only surfaces were the `invalid_queue_
 * lines` metric and `phm fleet ready-bad`/`queue-lint` — places an agent
 * had to already know to look. `readFleetQueue`'s `malformed` count
 * overlaps but is not the same set (it has no filesystem verdict and a
 * different id/tier dialect), so this read ports dispatchd's checks
 * literally rather than reusing the queue projection — the surfaces can
 * never disagree about what dispatchd will never launch.
 *
 * Parked rows are held work, not dead work — the queue-parked source owns
 * them — so `parked_row` lines are skipped before any check. A missing
 * ready.tsv is verified-empty ('missing', zero defects is fact); an
 * over-bound or unreadable one is 'degraded' with `total` null — the
 * defect set is unknown, never an empty list passed off as fact.
 */
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';

import { KNOWN_STATUSES, readyEnvelopeSpec, readySpecCell, resolveReadyMarketRow } from './unfed-market.js';
import { MAX_READY, readSource, ROUTER_QUEUE_MAX_BYTES, type Source } from './runs-parked-queue.js';
import { envRunsDir } from './dispatch-events-path.js';

/** dispatchd `JID` — deliberately not lane-console's stricter JOB_ID: an id
 *  dispatchd accepts can still launch, so the defect verdict must too. */
const DISPATCH_JID = /^[A-Za-z0-9._-]+$/;
/** dispatchd `TIERS` — the four launchable tiers, case-sensitive. */
const DISPATCH_TIERS = new Set(['frontier', 'work', 'mid', 'fast']);
/** Defect rows kept for display; `total` still counts every row found. */
const MAX_DEFECTS = 500;
/** Scanned-line bound matching readFleetQueue's parsed-row bound. */
const MAX_LINES = 50_000;

/** Why dispatchd's gate rejects the row — the first failing check in
 *  ok-check order, then the market verdict. */
export type ReadyDefectReason =
  | 'too-few-fields'
  | 'bad-job-id'
  | 'unknown-tier'
  | 'repo-path'
  | 'repo-missing'
  | 'prompt-missing'
  | 'invalid-requirements';

export interface ReadyQueueDefect {
  /** 1-based line number in ready.tsv. */
  line: number;
  /** The row's first cell — its claimed job id — or null when the row has
   *  none. Capped: it is display text, never a trusted identifier. */
  id: string | null;
  /** The repo cell as written — the checkout name the row claims. */
  repo: string | null;
  /** The tier cell as written. */
  tier: string | null;
  reason: ReadyDefectReason;
}

export interface ReadyDefectsV1 {
  v: 1;
  generatedAt: string;
  /** ready.tsv read verdict: 'missing' verified-absent (no dead rows can
   *  exist), 'degraded' a partial or over-bound read (the defect set is a
   *  floor at best — `total` stays null), 'healthy' the full scan. */
  state: Source;
  /** Defect rows found in the scanned window — the exact count when
   *  'healthy'/'missing', null when the scan was incomplete. */
  total: number | null;
  /** The first MAX_DEFECTS defect rows in file order. */
  defects: ReadyQueueDefect[];
}

const cell = (value: string | undefined): string | null => {
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed.slice(0, 200);
};

const isDir = async (path: string): Promise<boolean> => {
  try { return (await stat(path)).isDirectory(); } catch { return false; }
};
const isFile = async (path: string): Promise<boolean> => {
  try { return (await stat(path)).isFile(); } catch { return false; }
};
/** os.path.realpath never raises on a missing tail where Node's does, so a
 *  failed resolution falls back to lexical resolution — the same
 *  best-effort answer Python gives, which keeps the prompts-prefix verdict
 *  honest for paths that do not exist yet. */
const realpathOf = async (path: string): Promise<string> => {
  try { return await realpath(path); } catch { return resolve(path); }
};
/** dispatchd `parked_row`: the first cell or the lane cell opens with
 *  `PARKED-` — held work the queue-parked source owns, never a defect. */
const parkedRow = (fields: string[]): boolean =>
  (fields[0] ?? '').startsWith('PARKED-') || (fields.length > 2 && (fields[2] ?? '').startsWith('PARKED-'));

/**
 * The job id a defect row provably names for `--job` matching: dispatchd's
 * job-id position is the first cell, but only when it is a dispatchd-valid
 * id that is not a positional-dialect status word — a status-first row's
 * real job id sits in another dialect's column this read does not claim,
 * so the citation stays absent rather than guessed.
 */
export function readyDefectJobId(defect: ReadyQueueDefect): string | null {
  return defect.id !== null && DISPATCH_JID.test(defect.id) && !KNOWN_STATUSES.has(defect.id.toUpperCase())
    ? defect.id : null;
}

export async function readReadyDefects(opts: {
  runsDir?: string;
  /** Home dispatchd expands `~` to for `~/Projects/ashlrai/<repo>` —
   *  defaults to os.homedir(), the same H the dispatcher uses. */
  home?: string;
  now?: () => number;
} = {}): Promise<ReadyDefectsV1> {
  const now = (opts.now ?? Date.now)();
  const generatedAt = new Date(now).toISOString();
  const root = opts.runsDir ?? envRunsDir();
  const queueDir = join(root, 'queue');
  const ready = await readSource(join(queueDir, 'ready.tsv'), MAX_READY, false);
  if (ready.state !== 'healthy') {
    return { v: 1, generatedAt, state: ready.state,
      total: ready.state === 'missing' ? 0 : null, defects: [] };
  }
  const home = opts.home ?? homedir();
  const repoRoot = join(home, 'Projects', 'ashlrai');
  // The prefix compares against realpath'd prompt paths, so it must be
  // resolved too — a symlinked runs dir (every macOS temp dir) would
  // otherwise reject every prompt. When the prompts dir does not exist the
  // fallback stays lexical and every prompt fails isFile anyway, which is
  // the same verdict.
  const promptsPrefix = (await realpathOf(join(queueDir, 'prompts'))) + sep;
  /** router-queue.md text for spec-less envelope resolution, read lazily on
   *  the first five-column row that reaches the market check — the same
   *  lazy bounded read readFleetQueue applies; null is the market's own
   *  fallback (missing or over-bound leaves the lane column). */
  let routerQueueText: string | null | undefined;
  const defects: ReadyQueueDefect[] = [];
  let total = 0;
  let truncated = false;
  let lineNo = 0;
  for (const raw of ready.text.split('\n')) {
    lineNo++;
    if (lineNo > MAX_LINES) { truncated = true; break; }
    const line = raw.replace(/\r$/, '');
    // dispatchd keeps only non-blank lines not starting with '#'.
    if (!line.trim() || line.startsWith('#')) continue;
    const fields = line.split('\t');
    if (parkedRow(fields)) continue;
    let reason: ReadyDefectReason | null = null;
    if (fields.length < 5) reason = 'too-few-fields';
    else if (!DISPATCH_JID.test(fields[0] ?? '')) reason = 'bad-job-id';
    else if (!DISPATCH_TIERS.has(fields[3] ?? '')) reason = 'unknown-tier';
    else {
      const repo = fields[1] ?? '';
      // dispatchd requires the repo cell to name a checkout directly under
      // ~/Projects/ashlrai — a '/' can never be one, whatever isdir says.
      if (repo.includes('/')) reason = 'repo-path';
      else if (!await isDir(join(repoRoot, repo))) reason = 'repo-missing';
      else {
        const prompt = fields[4] ?? '';
        const real = await realpathOf(prompt);
        if (!real.startsWith(promptsPrefix) || !await isFile(prompt)) reason = 'prompt-missing';
        else if (fields.length === 5) {
          // The routed pass resolves a spec-less row's requirements from
          // its router-queue.md `(attrs)` envelope — the envelope replaces
          // the spec wholesale, so the lane column is unread — or falls
          // back to the bare row where the lane cell is the hint.
          if (routerQueueText === undefined) {
            const queue = await readSource(join(queueDir, 'router-queue.md'), ROUTER_QUEUE_MAX_BYTES, false);
            routerQueueText = queue.state === 'healthy' ? queue.text : null;
          }
          const spec = readyEnvelopeSpec(routerQueueText, fields[0]!);
          const resolved = spec === 'invalid' ? null
            : resolveReadyMarketRow(fields, spec ?? {});
          if (spec === 'invalid' || resolved === null) reason = 'invalid-requirements';
        } else {
          const spec = readySpecCell(fields[5]);
          if (spec === 'invalid' || spec === null || resolveReadyMarketRow(fields, spec) === null) {
            reason = 'invalid-requirements';
          }
        }
      }
    }
    if (reason === null) continue;
    total++;
    if (defects.length < MAX_DEFECTS) {
      defects.push({ line: lineNo, id: cell(fields[0]), repo: cell(fields[1]), tier: cell(fields[3]), reason });
    }
  }
  return { v: 1, generatedAt, state: truncated ? 'degraded' : 'healthy',
    total: truncated ? null : total, defects };
}
