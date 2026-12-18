import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isBulkCommit } from './bulk-commit.js';

const exec = promisify(execFile);
export const JOB_SCAN_BOUND = 1000;
export const JOB_LIMIT_MAX = 100;

type Git = (args: string[]) => Promise<string>;
const git: Git = async args => (await exec('git', args, {
  encoding: 'utf8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024,
})).stdout;

export function validJobId(job: string): boolean {
  return /^RQ-[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*$/.test(job);
}

export function validJobRef(ref: string): boolean {
  return ref === 'HEAD' || (/^[A-Za-z0-9_][A-Za-z0-9._/-]*$/.test(ref)
    && !ref.includes('..') && !ref.includes('//') && !ref.includes('@{')
    && !ref.endsWith('/') && !ref.endsWith('.')
    && ref.split('/').every(part => !part.startsWith('.') && !part.endsWith('.lock')));
}

export function validCommitSha(sha: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha);
}

export function parseBridgeSubject(subject: string): { jobId: string; pr: number | null; title: string } | null {
  const match = /^bridge\(([A-Za-z0-9][A-Za-z0-9_-]*)\):\s+(.+)$/.exec(subject);
  if (!match) return null;
  const pr = /\s+\(#(\d+)\)$/.exec(match[2]!);
  return { jobId: match[1]!, pr: pr ? Number(pr[1]) : null,
    title: pr ? match[2]!.slice(0, pr.index) : match[2]! };
}

/** The adapter supplies git log order (newest first), including plain commits. */
export async function pathJobHistory(
  path: string,
  git: { log(path: string, limit: number): Promise<Array<{ sha: string; date: string; subject: string; filesChanged?: number | null }>> },
  opts?: { limit?: number; onBulkCommit?: () => void },
): Promise<Array<{ jobId: string; pr: number | null; sha: string; date: string; title: string }>> {
  const limit = opts?.limit ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('limit must be a positive safe integer');
  const rows: Array<{ jobId: string; pr: number | null; sha: string; date: string; title: string }> = [];
  const seen = new Set<string>();
  for (const commit of await git.log(path, limit)) {
    if (isBulkCommit(commit.filesChanged ?? null)) {
      opts?.onBulkCommit?.();
      continue;
    }
    const bridge = parseBridgeSubject(commit.subject);
    if (!bridge || seen.has(bridge.jobId)) continue;
    seen.add(bridge.jobId);
    rows.push({ ...bridge, sha: commit.sha, date: commit.date });
    if (rows.length === limit) break;
  }
  return rows;
}

/**
 * Scan at most 1000 commits, newest first; a full scan may have older history.
 * The caller's ref is resolved once to an immutable commit OID first, so the
 * log scan and every diff-tree path read describe the same tree even if the
 * ref moves mid-read — the same snapshot semantics as the batch reader.
 */
export async function jobPathHistory(job: string, ref: string, limit: number, run: Git = git, options: { before?: string } = {}) {
  if (!validJobId(job) || !validJobRef(ref) || !Number.isInteger(limit) || limit < 1 || limit > JOB_LIMIT_MAX
    || (options.before !== undefined && !validCommitSha(options.before))) {
    throw new Error('invalid job history arguments');
  }
  const resolvedRef = (await run(['rev-parse', '--verify', `${ref}^{commit}`])).trim();
  if (!/^[0-9a-f]{40,64}$/.test(resolvedRef)) throw new Error(`unable to resolve ${ref}`);
  const output = await run(['log', `-n${JOB_SCAN_BOUND}`, '--first-parent', '--format=%H%x00%cI%x00%s%x00', options.before ?? resolvedRef, '--']);
  const fields = output.split('\0');
  const commits: Array<{ sha: string; date: string; pr: number | null; paths: string[] }> = [];
  const paths = new Set<string>();
  let scanned = 0, matches = 0, oldest = '';
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const sha = fields[i]!.trim();
    if (!sha) continue;
    scanned++;
    oldest = sha;
    const bridge = parseBridgeSubject(fields[i + 2]!);
    if (bridge?.jobId !== job) continue;
    matches++;
    if (commits.length >= limit) continue;
    const changed = await run(['diff-tree', '--root', '-m', '--first-parent', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z', sha, '--']);
    const commitPaths = [...new Set(changed.split('\0').filter(Boolean))].sort();
    for (const path of commitPaths) paths.add(path);
    commits.push({ sha, date: fields[i + 1]!, pr: bridge.pr, paths: commitPaths });
  }
  let nextBefore: string | null = null;
  if (scanned === JOB_SCAN_BOUND) {
    const parents = (await run(['rev-list', '--parents', '-n', '1', oldest, '--'])).trim().split(/\s+/);
    if (parents[0] !== oldest || (parents[1] && !validCommitSha(parents[1]))) throw new Error('unable to resolve history boundary');
    nextBefore = parents[1] ?? null;
  }
  return { jobId: job, ref, resolvedRef, nextBefore, scanBound: JOB_SCAN_BOUND, scanned, scanMayBeTruncated: nextBefore !== null,
    limit, matchesTruncated: matches > limit, commits, paths: [...paths].sort() };
}
