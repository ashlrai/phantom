/**
 * core/fleet/dirty-landed-inspect.ts — per-PR "has this conflicting PR's work
 * already landed on its base?" inspection shared by `ashlr fleet dirty-landed`
 * and the recut loop. See src/cli/fleet-dirty-landed.ts for the class meanings.
 * Git objects and scratch refs live in a temporary bare repository; the host
 * repository and GitHub state are never written.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultGitRunner } from '../verse/git-ops.js';

const SHA = /^[0-9a-f]{40}$/;
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BYTES = 16 * 1024 * 1024;
const DIRTY_HEADS_PER_FETCH = 25;

/** The one obvious next step for a dirty PR. */
export type DirtyLandedClass = 'landed' | 'partly-landed' | 'needs-recut' | 'unknown';

export interface DirtyLandedPr {
  number: number;
  title: string;
  /** Pinned head from the `gh pr list` read; '' when the row did not carry one. */
  head: string;
  /** The PR's base branch (`master` for every fleet PR); '' when unreadable. */
  base: string;
  /** Base tip used for this inspection; absent when the read failed. */
  baseSha?: string;
  class: DirtyLandedClass;
  /** Paths the PR changes relative to its merge-base. */
  changedPaths: string[];
  /** Changed paths already present on the base tip, including later base edits. */
  landedPaths: string[];
  /** Changed paths with missing or conflicting work on the base tip. */
  remainingPaths: string[];
  /** Fixed machine token explaining suppression or an unknown class; never stderr. */
  reason?: string;
  /** Bounded evidence for unusually wide zero-line diffs, when available. */
  diffAnomaly?: { kind: 'zero-line'; files: number; causes: ('mode-only' | 'generated-path' | 'other-zero-line')[] };
}

export interface DirtyRow {
  number: number;
  title: string;
  mergeable: string;
  mergeStateStatus: string;
  headSha: string;
  baseRef: string;
}

/** PURE: the class of one dirty PR from its changed paths vs the base tip. */
export function classifyDirtyLanded(changedPaths: readonly string[], stillDiffering: ReadonlySet<string>): DirtyLandedClass {
  const remaining = changedPaths.filter(path => stillDiffering.has(path));
  if (remaining.length === 0) return 'landed';
  return remaining.length === changedPaths.length ? 'needs-recut' : 'partly-landed';
}

async function git(dir: string, args: string[], maxStdoutBytes = GIT_MAX_BYTES) {
  return defaultGitRunner('git', args, { cwd: dir, timeoutMs: GIT_TIMEOUT_MS, maxStdoutBytes });
}

/** NUL-delimited `git diff --name-only`; null when the diff cannot be read. */
async function diffPaths(dir: string, a: string, b: string): Promise<string[] | null> {
  const diff = await git(dir, ['diff', '--no-renames', '--name-only', '-z', a, b]);
  if (diff.code !== 0 || diff.timedOut || diff.truncated) return null;
  return diff.stdout.split('\0').filter(path => path.length > 0);
}


/** Report only complete, non-binary zero-line diffs; generated paths are a naming heuristic. */
async function classifyWideDiff(dir: string, base: string, head: string, paths: string[]): Promise<DirtyLandedPr['diffAnomaly']> {
  if (paths.length < 1000) return undefined;
  const [stats, raw] = await Promise.all([
    git(dir, ['diff', '--no-renames', '--numstat', '-z', base, head]),
    git(dir, ['diff', '--no-renames', '--raw', '-z', base, head]),
  ]);
  if ([stats, raw].some(r => r.code !== 0 || r.timedOut || r.truncated)) return undefined;
  const entries = stats.stdout.split('\0').filter(Boolean);
  if (entries.length !== paths.length || entries.some(e => !/^0\t0\t/.test(e))) return undefined;
  const parts = raw.stdout.split('\0');
  if (parts.at(-1) === '') parts.pop();
  if (parts.length !== paths.length * 2) return undefined;
  let modes = 0, generated = 0, other = 0;
  for (let i = 0; i < parts.length; i += 2) {
    const match = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [A-Z]$/.exec(parts[i]!);
    if (!match) return undefined;
    const path = parts[i + 1]!;
    if (match[1] !== match[2] && match[3] === match[4]) modes++;
    else if (/(?:^|\/)(?:generated|dist|build|vendor|node_modules)(?:\/|$)|(?:\.generated|\.min)\.[^/]+$/i.test(path)) generated++;
    else other++;
  }
  const causes: NonNullable<DirtyLandedPr['diffAnomaly']>['causes'] = [];
  if (modes) causes.push('mode-only');
  if (generated) causes.push('generated-path');
  if (other) causes.push('other-zero-line');
  return { kind: 'zero-line', files: paths.length, causes };
}

export function unknownDirtyLanded(row: DirtyRow, reason: string): DirtyLandedPr {
  return {
    number: row.number, title: row.title, head: row.headSha, base: row.baseRef,
    class: 'unknown', changedPaths: [], landedPaths: [], remainingPaths: [], reason,
  };
}

async function dirtyRefs(dir: string, row: DirtyRow): Promise<[string, string] | null> {
  if (!Number.isSafeInteger(row.number) || row.number < 1 || !SHA.test(row.headSha)) return null;
  const baseRef = `refs/heads/${row.baseRef}`;
  if (!row.baseRef || (await git(dir, ['check-ref-format', baseRef])).code !== 0) return null;
  return [baseRef, `refs/pull/${row.number}/head`];
}

/** Fetch only refs not yet observed in this scan, and retain immutable commit IDs. */
async function fetchDirtyRefs(dir: string, remote: string, tips: Map<string, string | null>, refs: readonly string[]) {
  const pending = new Map([...new Set(refs)].filter(ref => !tips.has(ref))
    .map((ref, index) => [ref, `refs/dirty/${tips.size + index}`]));
  while (pending.size > 0) {
    const fetch = await git(dir, ['-c', 'core.hooksPath=/dev/null', 'fetch', '--atomic', '--no-tags', '--no-write-fetch-head',
      '--', remote, ...Array.from(pending, ([source, dest]) => `+${source}:${dest}`)]);
    if (fetch.code === 0 && !fetch.timedOut && !fetch.truncated) {
      for (const [source, dest] of pending) {
        const read = await git(dir, ['rev-parse', '--verify', `${dest}^{commit}`]);
        const sha = read.stdout.trim();
        tips.set(source, read.code === 0 && !read.timedOut && !read.truncated && SHA.test(sha) ? sha : null);
      }
      return;
    }
    // A vanished ref rejects the atomic fetch. Retry the remaining refs only
    // when Git identifies a requested missing ref; other failures stay unknown.
    const missing = fetch.code === 128 && !fetch.timedOut && !fetch.truncated
      ? /^fatal: couldn't find remote ref (.+)\s*$/m.exec(fetch.stderr)?.[1]?.trim() : undefined;
    if (missing !== undefined && pending.delete(missing)) {
      tips.set(missing, null);
      continue;
    }
    // Leave transient failures uncached so a later batch can retry them.
    return;
  }
}

/** One fresh snapshot per repository scan. Calling again explicitly refreshes it. */
export async function inspectDirtyLandedBatch(dir: string, rows: readonly DirtyRow[], remote: string): Promise<DirtyLandedPr[]> {
  const tips = new Map<string, string | null>();
  const results: DirtyLandedPr[] = [];
  for (let start = 0; start < rows.length; start += DIRTY_HEADS_PER_FETCH) {
    const entries = [];
    for (const row of rows.slice(start, start + DIRTY_HEADS_PER_FETCH)) {
      entries.push({ row, refs: await dirtyRefs(dir, row) });
    }
    await fetchDirtyRefs(dir, remote, tips, entries.flatMap(entry => entry.refs ?? []));
    for (const { row, refs } of entries) {
      if (!refs) { results.push(unknownDirtyLanded(row, 'row-unreadable')); continue; }
      const base = tips.get(refs[0]);
      const head = tips.get(refs[1]);
      if (!base || !head) { results.push(unknownDirtyLanded(row, 'fetch-failed')); continue; }
      try { results.push(await inspectFetched(dir, row, base, head)); }
      catch { results.push(unknownDirtyLanded(row, 'inspection-failed')); }
    }
  }
  return results;
}

/** Standalone checks always refresh both refs. */
export async function inspectDirtyLanded(dir: string, row: DirtyRow, remote: string): Promise<DirtyLandedPr> {
  return (await inspectDirtyLandedBatch(dir, [row], remote))[0]!;
}

async function inspectFetched(dir: string, row: DirtyRow, base: string, head: string): Promise<DirtyLandedPr> {
  if (head !== row.headSha) return unknownDirtyLanded(row, 'head-moved');
  const forks = await git(dir, ['merge-base', '--all', base, head]);
  if (forks.code !== 0 || forks.timedOut || forks.truncated) return unknownDirtyLanded(row, 'no-merge-base');
  const mergeBase = forks.stdout.trim();
  if (!SHA.test(mergeBase)) return unknownDirtyLanded(row, 'ambiguous-merge-base');
  const changedPaths = await diffPaths(dir, mergeBase, head);
  if (changedPaths === null) return unknownDirtyLanded(row, 'diff-failed');
  const differing = await diffPaths(dir, base, head);
  if (differing === null) return unknownDirtyLanded(row, 'diff-failed');
  const diffAnomaly = await classifyWideDiff(dir, mergeBase, head, changedPaths);
  let stillDiffering = new Set(differing);
  if (changedPaths.some(path => stillDiffering.has(path))) {
    // A clean merge can prove a patch landed even when later base edits make
    // whole files differ. Never infer absence from a conflicted/failed preview.
    // Override repository/global merge drivers: union or an "ours" driver can
    // silently discard missing work. This file belongs to the scratch repo.
    await writeFile(join(dir, 'info', 'attributes'), '* merge=text\n');
    const merge = await git(dir, ['-c', 'core.hooksPath=/dev/null', '-c', 'merge.renormalize=false',
      'merge-tree', '--write-tree', '--no-messages', base, head]);
    const tree = merge.stdout.trim();
    if (merge.code === 0 && !merge.timedOut && !merge.truncated && SHA.test(tree)) {
      const missing = await diffPaths(dir, base, tree);
      const changed = new Set(changedPaths);
      // A base-side rename can move missing work outside the original paths.
      if (missing !== null && missing.every(path => changed.has(path))) stillDiffering = new Set(missing);
    }
  }
  const classification = classifyDirtyLanded(changedPaths, stillDiffering);
  return {
    number: row.number, title: row.title, head: row.headSha, base: row.baseRef, baseSha: base,
    class: classification,
    ...(classification === 'landed' ? { reason: 'already-present-on-base' } : {}),
    ...(diffAnomaly ? { diffAnomaly } : {}),
    changedPaths,
    landedPaths: changedPaths.filter(path => !stillDiffering.has(path)),
    remainingPaths: changedPaths.filter(path => stillDiffering.has(path)),
  };
}

/** Run `fn` against a fresh temporary bare repo that is always removed afterwards. */
export async function withScratchRepo<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-dirty-landed-'));
  try {
    const init = await git(dir, ['init', '--bare', '--quiet']);
    if (init.code !== 0) throw new Error('scratch-init-failed');
    return await fn(dir);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
