/**
 * diff-paths.ts — build the complete changed-path list that
 * classifyCiRiskTier (src/core/ci/risk-tier.ts) requires as input.
 *
 * The classifier's contract is deliberately strict: it must see EVERY path
 * the diff touches — added, modified, deleted, type-changed — and for a
 * rename or copy BOTH endpoints, because either side can carry the
 * higher-risk rule. `git diff --name-status -z --find-renames` emits exactly
 * that evidence in a NUL-separated form that cannot be confused by
 * whitespace or quoting in path names.
 *
 * Nothing here classifies. This module only gathers paths; the tier
 * decision stays in the pure classifier so the same list can feed other
 * consumers (Merge Gate selection, frictionless-path qualification) later.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Runs git with the given args in cwd and returns stdout. Injectable for tests. */
export type GitRunner = (args: string[], cwd: string) => Promise<string>;

export interface CiDiffPathsOptions {
  /** Revision to diff from, e.g. `origin/master`. Combined as `<base>...<head>`. */
  base: string;
  /** Revision to diff to (default `HEAD`). */
  head?: string;
  /** Repository directory for git (default `process.cwd()`). */
  cwd?: string;
  /** Git invocation override (tests). */
  run?: GitRunner;
}

const defaultRunner: GitRunner = async (args, cwd) => {
  const { stdout } = await execFileAsync('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 });
  return stdout;
};

const STATUS = /^[A-Z]/;

/**
 * Parse `git diff --name-status -z` output into a sorted, deduplicated path
 * list. Rename (R*) and copy (C*) records carry TWO paths — source then
 * destination — and both are kept, per the classifier's complete-diff
 * contract. Throws on malformed records: silently dropping a path could
 * under-classify a diff into a cheaper lane, so bad evidence fails closed
 * at the caller instead of producing a partial list.
 */
export function parseGitNameStatusZ(output: string): string[] {
  const fields = output.split('\0');
  if (fields[fields.length - 1] === '') fields.pop();
  const paths: string[] = [];
  for (let i = 0; i < fields.length;) {
    const status = fields[i]!;
    i += 1;
    if (!STATUS.test(status)) throw new Error('unparseable git diff --name-status output');
    const count = status.startsWith('R') || status.startsWith('C') ? 2 : 1;
    const take = fields.slice(i, i + count);
    if (take.length < count || take.some((p) => p === undefined || p === '')) {
      throw new Error('unparseable git diff --name-status output');
    }
    paths.push(...take);
    i += count;
  }
  return [...new Set(paths)].sort();
}

/**
 * The complete changed-path list for `<base>...<head>` in `cwd`.
 * Untracked files are not part of a committed diff and are not included;
 * callers needing them supply paths explicitly.
 */
export async function collectCiDiffPaths(opts: CiDiffPathsOptions): Promise<string[]> {
  const head = opts.head ?? 'HEAD';
  const cwd = opts.cwd ?? process.cwd();
  const range = `${opts.base}...${head}`;
  const output = await (opts.run ?? defaultRunner)(
    ['diff', '--name-status', '-z', '--find-renames', range],
    cwd,
  );
  return parseGitNameStatusZ(output);
}

/**
 * Read an explicit path list: either a JSON array of strings or one path
 * per line (`#` comments and blank lines ignored). Throws when neither
 * shape parses — an unreadable list must not become an empty diff.
 */
export async function readCiPathsFile(file: string): Promise<string[]> {
  const text = await readFile(file, 'utf8');
  const trimmed = text.trim();
  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`${file}: not valid JSON`);
    }
    if (!Array.isArray(parsed) || parsed.some((p) => typeof p !== 'string')) {
      throw new Error(`${file}: JSON paths file must be an array of strings`);
    }
    return parsed as string[];
  }
  return trimmed === ''
    ? []
    : trimmed.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'));
}
