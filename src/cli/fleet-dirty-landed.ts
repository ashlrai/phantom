/**
 * `ashlr fleet dirty-landed` — READ-ONLY triage for open conflicting PRs.
 *
 * For every open PR GitHub calls conflicting (`mergeable` CONFLICTING or
 * `mergeStateStatus` DIRTY), the paths the PR changes are compared with the
 * tip of its base branch (master for every fleet PR) and the PR is classified:
 *
 *   landed        — every changed path's work is present on the base tip: it
 *                   shipped some other way and the PR adds nothing
 *   partly-landed — some changed paths have landed, some still need work:
 *                   only the remaining paths need a recut
 *   needs-recut   — no changed path is proven landed; preserve the recut
 *   unknown       — a read failed (bad row, fetch, moved head, merge-base,
 *                   diff): the PR is never guessed at
 *
 * Changed paths come from `git diff --no-renames merge-base head`. Matching
 * tip content proves landing; a clean scratch merge also recognizes work
 * followed by newer base edits. Conflicts or failed previews retain the tip
 * comparison. JSON reason `already-present-on-base` explains suppression.
 * Git objects and
 * scratch refs live in a temporary bare repository — the host repository and
 * GitHub state are never written.
 */
import { tmpdir } from 'node:os';
import { describeGhFailure, type GhFailure } from '../core/fleet/landed-gh-failure.js';
import type { CloudGh } from '../core/cloud/pr-actions.js';
import { defaultGitRunner } from '../core/verse/git-ops.js';
import {
  classifyDirtyLanded, inspectDirtyLanded, unknownDirtyLanded, withScratchRepo, type DirtyLandedClass, type DirtyLandedPr, type DirtyRow,
} from '../core/fleet/dirty-landed-inspect.js';

export { classifyDirtyLanded, type DirtyLandedClass, type DirtyLandedPr };

const REPO = 'ashlrai/phantom';
const REMOTE = 'https://github.com/ashlrai/phantom.git';
const USAGE = 'Usage: ashlr fleet dirty-landed [--json] [--limit N]';
const GH_LIST_FIELDS = 'number,title,mergeable,mergeStateStatus,headRefOid,baseRefName';
const MAX_TITLE = 200;
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BYTES = 16 * 1024 * 1024;

export interface DirtyLandedReport {
  schema: 'fleet.dirty-landed.v1';
  repo: string;
  generatedAt: string;
  /** Open PRs the list read returned. */
  open: number;
  /** Of those, the conflicting ones this command classified. */
  dirty: number;
  /** False when the list hit the --limit page size and dirty PRs may be unseen. */
  complete: boolean;
  counts: Record<DirtyLandedClass, number>;
  prs: DirtyLandedPr[];
}

type GhReader = (args: string[]) => Promise<Awaited<ReturnType<CloudGh>> & { missing?: boolean; timedOut?: boolean }>;

export interface FleetDirtyLandedDeps {
  /** gh reader; defaults to the bounded production runner. */
  gh?: GhReader;
  /** Internal recovery callers can scope scratch inspection to observed PR heads. */
  only?: ReadonlySet<string>;
  /** Remote the scratch repo fetches base/pull refs from (tests inject a local repo). */
  remote?: string;
  now?: () => Date;
  /** Stdout seam for the --json report; defaults to console.log. */
  output?: (text: string) => void;
  /**
   * Failure seam. `unavailable` = the open-PR list could not be read at all (no gh, not signed in,
   * offline): nothing is wrong with any report. `malformed` = gh answered with something unreadable.
   */
  onFailure?: (kind: 'unavailable' | 'malformed', message: string) => void;
  onGhFailure?: (failure: GhFailure) => void;
}

/** A row counts as conflicting the way classifyFleetPrGh reads conflict. */
function isConflicting(row: DirtyRow): boolean {
  return row.mergeable === 'CONFLICTING' || row.mergeStateStatus === 'DIRTY';
}

function parseRow(raw: unknown): DirtyRow | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const number = row['number'];
  if (!Number.isSafeInteger(number) || (number as number) < 1) return null;
  const mergeable = row['mergeable'];
  const mergeStateStatus = row['mergeStateStatus'];
  if (typeof mergeable !== 'string' || typeof mergeStateStatus !== 'string') return null;
  const headSha = row['headRefOid'];
  const baseRef = row['baseRefName'];
  const title = row['title'];
  return {
    number: number as number,
    title: typeof title === 'string' ? title.slice(0, MAX_TITLE) : '',
    mergeable: mergeable.toUpperCase(),
    mergeStateStatus: mergeStateStatus.toUpperCase(),
    headSha: typeof headSha === 'string' ? headSha : '',
    baseRef: typeof baseRef === 'string' ? baseRef : '',
  };
}

const defaultGh: GhReader = async args => {
  const result = await defaultGitRunner('gh', args, {
    cwd: tmpdir(), timeoutMs: GIT_TIMEOUT_MS, maxStdoutBytes: GIT_MAX_BYTES,
  });
  return { ok: result.code === 0 && !result.timedOut && !result.truncated, stdout: result.stdout, stderr: result.stderr, missing: result.missing, timedOut: result.timedOut };
};

function describe(pr: DirtyLandedPr): string {
  const where = pr.base || 'master';
  if (pr.diffAnomaly) return `diff anomaly: ${pr.diffAnomaly.files} zero-line files (${pr.diffAnomaly.causes.join(', ')}); automatic recut skipped`;
  switch (pr.class) {
    case 'landed': return `landed: all ${pr.changedPaths.length} changed path(s) already on ${where}`;
    case 'partly-landed': return `partly-landed: ${pr.remainingPaths.length} of ${pr.changedPaths.length} changed path(s) still differ from ${where}`;
    case 'needs-recut': return `needs-recut: ${pr.remainingPaths.length} changed path(s) still differ from ${where}`;
    case 'unknown': return `unknown: ${pr.reason ?? 'read-failed'}`;
  }
}

export async function cmdFleetDirtyLanded(args: string[], deps: FleetDirtyLandedDeps = {}): Promise<number> {
  let limit = 500, json = false, seenLimit = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') { console.log(USAGE); return 0; }
    if (arg === '--json' && !json) { json = true; continue; }
    if (arg === '--limit' && !seenLimit && /^\d+$/.test(args[i + 1] ?? '')) {
      limit = Number(args[++i]); seenLimit = true;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) { console.error(`Invalid limit. ${USAGE}`); return 2; }
      continue;
    }
    console.error(`Invalid argument. ${USAGE}`);
    return 2;
  }

  const gh = deps.gh ?? defaultGh;
  const fail = (kind: 'unavailable' | 'malformed', message: string): number => {
    console.error(`fleet dirty-landed: ${message}`);
    deps.onFailure?.(kind, message);
    return 1;
  };
  let read: Awaited<ReturnType<GhReader>>;
  try { read = await gh(['pr', 'list', '--repo', REPO, '--state', 'open', '--limit', String(limit), '--json', GH_LIST_FIELDS]); }
  catch { deps.onGhFailure?.(describeGhFailure({ stderr: '' })); return fail('unavailable', 'gh pr list could not run'); }
  if (!read.ok) { deps.onGhFailure?.(describeGhFailure(read)); return fail('unavailable', 'gh pr list failed'); }
  let rows: unknown;
  try { rows = JSON.parse(read.stdout); } catch { return fail('malformed', 'invalid gh response'); }
  if (!Array.isArray(rows)) return fail('malformed', 'invalid gh response');
  const parsed = rows.map(parseRow);
  if (parsed.some(row => row === null)) return fail('malformed', 'unreadable PR row');
  const dirty = (parsed as DirtyRow[]).filter(row => isConflicting(row) && (!deps.only || deps.only.has(`${row.number}:${row.headSha}`)));

  const prs: DirtyLandedPr[] = [];
  if (dirty.length > 0) {
    try {
      await withScratchRepo(async dir => {
        for (const row of dirty) {
          try { prs.push(await inspectDirtyLanded(dir, row, deps.remote ?? REMOTE)); }
          catch { prs.push(unknownDirtyLanded(row, 'inspection-failed')); }
        }
      });
    } catch (error) {
      const init = error instanceof Error && error.message === 'scratch-init-failed';
      console.error(`fleet dirty-landed: could not ${init ? 'initialize' : 'create'} temporary object store`);
      return 1;
    }
  }

  const counts: Record<DirtyLandedClass, number> = { landed: 0, 'partly-landed': 0, 'needs-recut': 0, unknown: 0 };
  for (const pr of prs) counts[pr.class] += 1;
  const report: DirtyLandedReport = {
    schema: 'fleet.dirty-landed.v1', repo: REPO,
    generatedAt: (deps.now ?? (() => new Date()))().toISOString(),
    open: rows.length, dirty: dirty.length, complete: rows.length < limit, counts, prs,
  };
  if (json) {
    (deps.output ?? console.log)(JSON.stringify(report));
  } else {
    console.log(`dirty-landed (${REPO}): ${dirty.length} conflicting open PR(s) — ` +
      `${counts.landed} landed, ${counts['partly-landed']} partly-landed, ` +
      `${counts['needs-recut']} needs-recut, ${counts.unknown} unknown` +
      `${report.complete ? '' : ' (page limit reached)'}`);
    for (const pr of prs) console.log(`#${pr.number} ${describe(pr)}${pr.title ? ` — ${pr.title}` : ''}`);
  }
  return 0;
}
