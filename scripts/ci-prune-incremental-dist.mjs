#!/usr/bin/env node
/**
 * ci-prune-incremental-dist.mjs: before an incremental CI test-shard build,
 * keep only the compiler outputs of the program recorded in the restored tsc
 * build info.
 *
 * Test shards restore the previous build's dist/ together with its tsc build
 * info, so `npm run build` recompiles only changed files. tsc never removes
 * outputs of deleted sources, and every non-tsc output (copied assets, the Vite
 * client, authority surface, dependency inventory, build identity) is rewritten
 * by a later build step. An output survives only when its source is in the
 * recorded program and still exists; everything else goes, which leaves what a
 * clean build keeps before those steps run. Missing or unreadable build info
 * empties dist/ and the build info, so tsc builds from scratch. Release builds
 * never call this; they build from an empty tree.
 *
 * Usage: node scripts/ci-prune-incremental-dist.mjs [root]
 */
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, rmdirSync, unlinkSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BUILD_INFO = 'node_modules/.cache/phantom-backend.tsbuildinfo';
const OUTPUT = /^(.*)\.(js|js\.map|d\.ts)$/;
const SOURCE = /^(.*)\.(ts|tsx)$/;

/** Root-relative stems (no extension, under src/) of every live program source. */
export function programStems(root) {
  const infoPath = join(root, BUILD_INFO);
  let info;
  try { info = JSON.parse(readFileSync(infoPath, 'utf8')); } catch { return null; }
  if (!Array.isArray(info?.fileNames)) return null;
  const src = join(root, 'src');
  const stems = new Set();
  for (const name of info.fileNames) {
    if (typeof name !== 'string') continue;
    const absolute = resolve(dirname(infoPath), name);
    const fromSrc = relative(src, absolute);
    if (fromSrc.startsWith('..') || fromSrc.includes(`node_modules${sep}`)) continue;
    const match = SOURCE.exec(fromSrc.split(sep).join('/'));
    if (!match || match[1].endsWith('.d') || !existsSync(absolute)) continue;
    stems.add(match[1]);
  }
  return stems;
}

export function pruneIncrementalDist(root) {
  const dist = join(root, 'dist');
  const stems = programStems(root);
  if (stems === null || stems.size === 0) {
    rmSync(dist, { recursive: true, force: true });
    rmSync(join(root, BUILD_INFO), { force: true });
    return { kept: 0, removed: null };
  }
  const removed = [];
  let kept = 0;
  const walk = (directory) => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      const stat = lstatSync(path);
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        walk(path);
        if (readdirSync(path).length === 0) rmdirSync(path);
        continue;
      }
      const match = OUTPUT.exec(relative(dist, path).split(sep).join('/'));
      if (match && stems.has(match[1])) { kept++; continue; }
      unlinkSync(path);
      removed.push(relative(root, path));
    }
  };
  if (existsSync(dist)) walk(dist);
  return { kept, removed };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(process.argv[2] ?? process.cwd());
  const { kept, removed } = pruneIncrementalDist(root);
  console.log(removed === null
    ? '[ci-prune-incremental-dist] no usable build info; cleared dist for a full build'
    : `[ci-prune-incremental-dist] kept ${kept} compiler outputs, removed ${removed.length} other files`);
}
