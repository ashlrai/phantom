/**
 * Read-only summary of node runner result artifacts for the status digest.
 *
 * Scope: `~/.ashlr-runs/node-results/<jobId>.json` on THIS computer only. Other
 * nodes keep their own results; nothing here sees them. An artifact is local
 * evidence, not proof of completion (worker.complete is the fencing boundary,
 * see docs/NODES.md). Two artifact shapes share the directory and both count:
 * the reference runner's `phm-node-runner.v1` finish row and the pack result
 * payload (`schemaVersion: 1`) that `contrib/mac/node-runner.mjs` and
 * `runCodexFilePack` write. Only job ids (taken from file names, never file
 * bodies) and timestamps leave this module: claim tokens, leader tokens,
 * result bodies and output sizes are parsed away. Nothing is written.
 */
import { lstatSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { assurePrivateStoragePath } from '../../util/private-storage.js';
import { readStableRegularFile } from '../../util/stable-file-read.js';
import { CODEX_OUTPUT_LIMIT } from './codex-pack.js';

export interface NodeResultsSummary {
  v: 1;
  authority: 'none';
  status: 'ok' | 'none' | 'unavailable';
  asOf: string;
  windowMs: number;
  /** Readable artifacts whose mtime falls inside the window; a lower bound while `scanBounded` — unexamined names may hold more. */
  inWindow: number;
  /** Newest readable artifact by mtime; `at` is that mtime as ISO. Null while `scanBounded`: an arbitrary readdir-order subset cannot prove the newest. */
  newest: { jobId: string; at: string } | null;
  /** Looked-at files that were corrupt, oversized, unsafe or unreadable; the examined subset only while `scanBounded`. */
  unreadable: number;
  /** More than `max` examined artifacts exist; only the newest `max` of the examined names were read. */
  truncated: boolean;
  /** Artifact-shaped names readdir returned before the scan bound sliced them. */
  matched: number;
  /** True when `matched` exceeded the scan bound: examined names are an arbitrary readdir-order subset, so `newest` is unproven (null) and `inWindow`/`unreadable` are lower bounds over that subset only. */
  scanBounded: boolean;
  reason?: 'unsafe-dir' | 'unreadable-dir' | 'reader-failed';
}

/** Result payloads keep the pack's 48 KiB output tail; JSON string escaping
 * expands it at most ~6x, so the read bound covers the largest artifact a
 * shipped runner writes while still refusing floods. */
const MAX_FILE_BYTES = CODEX_OUTPUT_LIMIT * 6 + 32 * 1024;
const MAX_SCANNED = 5000; // bounds lstat work if the directory is flooded
const SCHEMA = 'phm-node-runner.v1';
const JOB_FILE = /^([A-Za-z0-9][A-Za-z0-9._-]{0,127})\.json$/;

/** True for either shipped artifact shape naming this job id. The payload
 * check requires the fields both writers always emit, so a bare
 * `{schemaVersion: 1}` file cannot pass as a result. */
function isRunnerArtifact(body: unknown, jobId: string): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const row = body as Record<string, unknown>;
  if (row['jobId'] !== jobId) return false;
  if (row['schema'] === SCHEMA) return true;
  return row['schemaVersion'] === 1 && typeof row['pack'] === 'string' && row['pack'].length > 0 &&
    typeof row['completedAt'] === 'string';
}

export function readNodeResults(opts: { dir?: string; nowMs?: number; windowMs?: number; max?: number; maxScanned?: number } = {}): NodeResultsSummary {
  const nowMs = opts.nowMs ?? Date.now();
  const windowMs = opts.windowMs ?? 24 * 3_600_000;
  const max = Math.max(1, Math.floor(opts.max ?? 200));
  const maxScanned = Math.max(1, Math.floor(opts.maxScanned ?? MAX_SCANNED));
  const dir = opts.dir ?? join(homedir(), '.ashlr-runs', 'node-results');
  const result = (status: NodeResultsSummary['status'], extra: Partial<NodeResultsSummary> = {}): NodeResultsSummary =>
    ({ v: 1, authority: 'none', status, asOf: new Date(nowMs).toISOString(), windowMs, inWindow: 0, newest: null, unreadable: 0, truncated: false, matched: 0, scanBounded: false, ...extra });

  let matched: string[];
  try {
    let st;
    try { st = lstatSync(dir); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result('none');
      return result('unavailable', { reason: 'unreadable-dir' });
    }
    const foreign = typeof process.getuid === 'function' && st.uid !== process.getuid();
    if (!st.isDirectory() || st.isSymbolicLink() || foreign || (st.mode & 0o077) !== 0 ||
        !assurePrivateStoragePath(dir, 'directory', 'inspect-owned', { anchorPath: dir }).ok) {
      return result('unavailable', { reason: 'unsafe-dir' });
    }
    matched = readdirSync(dir).filter(name => JOB_FILE.test(name));
  } catch { return result('unavailable', { reason: 'unreadable-dir' }); }
  // The bound slices readdir order before any mtime is known, so a flooded
  // directory yields an arbitrary subset: `newest` cannot be proven and the
  // counts below cover that subset only.
  const scanBounded = matched.length > maxScanned;
  const names = matched.slice(0, maxScanned);

  const files: Array<{ name: string; mtimeMs: number }> = [];
  let unreadable = 0;
  for (const name of names) {
    try {
      const st = lstatSync(join(dir, name));
      if (st.isFile()) files.push({ name, mtimeMs: st.mtimeMs }); else unreadable++; // symlinks and others are skipped, not followed
    } catch { unreadable++; }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : 1));
  const truncated = files.length > max;
  let inWindow = 0;
  let newest: NodeResultsSummary['newest'] = null;
  for (const file of files.slice(0, max)) {
    const jobId = JOB_FILE.exec(file.name)![1]!;
    const read = readStableRegularFile(join(dir, file.name), { anchorPath: dir, maxFileBytes: MAX_FILE_BYTES, remainingBytes: MAX_FILE_BYTES });
    let valid = false;
    if (read.ok) {
      try { valid = isRunnerArtifact(JSON.parse(read.text), jobId); } catch { /* counted as unreadable below */ }
    }
    if (!valid) { unreadable++; continue; }
    newest ??= { jobId, at: new Date(file.mtimeMs).toISOString() };
    if (file.mtimeMs >= nowMs - windowMs) inWindow++;
  }
  if (files.length === 0 && unreadable === 0) return result('none', { matched: matched.length, scanBounded });
  return result('ok', { inWindow, newest: scanBounded ? null : newest, unreadable, truncated, matched: matched.length, scanBounded });
}
