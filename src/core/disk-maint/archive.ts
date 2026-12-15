/**
 * disk-maint archive tier: when a volume labelled as the owner's backup drive
 * is mounted, cold bytes are moved there instead of deleted, with an index.
 *
 * The sink copies, proves the copy (sha256 for a file, file count and byte
 * total for a folder), appends one index line and only then lets the caller
 * remove the original. A copy that does not verify is deleted again and the
 * original stays. Nothing on the volume is ever overwritten or removed.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, createReadStream, lstatSync, mkdirSync, readdirSync, rmSync, statfsSync } from 'node:fs';
import { basename, join } from 'node:path';

/** Classes whose files and model folders move to the archive instead of vanishing. */
export const ARCHIVE_CLASSES: ReadonlySet<string> = new Set(['job-artifacts', 'run-logs', 'models']);
const SPARE_BYTES = 1e9;
const VOLUME_LABEL = /^[\w .-]{1,64}$/;

export interface ArchiveSink {
  volume: string;
  /** Copies `path` into the archive, verifies it and indexes it. Throws when it cannot. */
  put(path: string, meta: { cls: string; bytes: number }): Promise<{ dest: string }>;
}

function fileHash(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(path).on('data', chunk => hash.update(chunk)).on('end', () => resolve(hash.digest('hex'))).on('error', reject);
  });
}

/** Mounted volume whose name matches the label (exact, case-insensitive), or the first `*backup*` volume when no label is set. */
export function findArchiveVolume(label: string | null, volumesDir = '/Volumes'): string | null {
  if (label !== null && !VOLUME_LABEL.test(label)) return null;
  try {
    const names = readdirSync(volumesDir, { withFileTypes: true }).filter(e => e.isDirectory() || e.isSymbolicLink()).map(e => e.name).sort();
    const hit = names.find(n => label === null ? /backup/i.test(n) : n.toLowerCase() === label.toLowerCase());
    return hit && !lstatSync(join(volumesDir, hit)).isSymbolicLink() ? join(volumesDir, hit) : null;
  } catch { return null; }
}

function treeStats(path: string): { files: number; bytes: number } {
  const st = lstatSync(path);
  if (!st.isDirectory()) return { files: 1, bytes: st.size };
  let files = 0;
  let bytes = 0;
  for (const name of readdirSync(path)) {
    const inner = treeStats(join(path, name));
    files += inner.files;
    bytes += inner.bytes;
  }
  return { files, bytes };
}

export function createArchiveSink(opts: { volume: string; node: string; now?: number }): ArchiveSink {
  const base = join(opts.volume, 'PhantomArchive', opts.node);
  const day = new Date(opts.now ?? Date.now()).toISOString().slice(0, 10);
  return {
    volume: opts.volume,
    async put(path, meta) {
      const src = lstatSync(path);
      if (src.isSymbolicLink()) throw new Error('refusing to archive a link');
      const stat = statfsSync(opts.volume);
      if (Number(stat.bavail) * Number(stat.bsize) < meta.bytes + SPARE_BYTES) throw new Error('archive volume is full');
      const dir = join(base, day, meta.cls);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      let dest = join(dir, basename(path));
      for (let n = 1; lstatSyncOrNull(dest); n++) dest = join(dir, `${basename(path)}.${n}`);
      cpSync(path, dest, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
      try {
        const [from, to] = [treeStats(path), treeStats(dest)];
        if (from.files !== to.files || from.bytes !== to.bytes) throw new Error('archive copy does not match the original');
        const digest = src.isDirectory() ? null : await fileHash(dest);
        if (digest !== null && digest !== await fileHash(path)) throw new Error('archive copy does not match the original');
        appendFileSync(join(base, 'index.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), node: opts.node, class: meta.cls, from: path, to: dest, bytes: from.bytes, files: from.files, sha256: digest })}\n`, { mode: 0o600 });
      } catch (error) {
        rmSync(dest, { recursive: true, force: true });
        throw error;
      }
      return { dest };
    },
  };
}

function lstatSyncOrNull(path: string) { try { return lstatSync(path); } catch { return null; } }
