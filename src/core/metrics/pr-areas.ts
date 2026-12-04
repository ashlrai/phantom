/**
 * pr-areas.ts — derive `areas` labels from repo-relative file paths.
 *
 * The recorded-label vocabulary itself (PR_AREA_PATTERN, PR_AREAS_MAX,
 * USER_FACING_AREA_ROOTS, userFacingArea, prAreaLabel) lives in
 * telemetry.ts next to the `PrRef.areas`/`userFacing` contract it
 * bounds, so every producer and the journal parser share one alphabet.
 * This module is the outside-PR channel's producer half: gh's per-PR
 * `files` evidence read (outside-pr-outcomes.ts) is the only caller —
 * the fleet channel's `area` label arrives already recorded on the
 * jobs ledger and never derives from paths.
 */
import { PR_AREA_PATTERN, PR_AREAS_MAX } from './telemetry.js';

/**
 * Test trees count as area evidence only when a change names nothing
 * else — batcher.py's TEST_DIRS rule, so a PR touching src/ and test/
 * records its product surface, not its test scaffolding.
 */
const TEST_AREA_ROOTS: ReadonlySet<string> = new Set(['test', 'tests']);

/** Repo-relative path bound: gh file paths are far shorter; longer strings are not path evidence. */
const MAX_PATH_CHARS = 500;

/**
 * The area label one repo-relative file path names, or null when the
 * path names no directory surface. The depth rule is batcher.py's
 * area_of verbatim: `src/<a>/<b>` keeps three segments, every other
 * top-level tree keeps two (`docs/guide.md` → `docs`,
 * `contrib/mac/x.py` → `contrib/mac`). Unlike batcher's prompt scan
 * the last path segment is always the file name — gh's `files` entries
 * are files — so directories are `parts.slice(0, -1)` unconditionally,
 * and a root-level file (`README.md`, `package.json`) names no
 * directory and contributes nothing. A directory name outside the
 * label alphabet (leading `.`, spaces, unicode) fails PR_AREA_PATTERN
 * and the file contributes no label rather than a corrupted one — the
 * same alphabet the fleet channel applies to recorded batch areas, so
 * a hidden-dir-only diff honestly records no area in either channel.
 */
export function prAreaForPath(path: string): string | null {
  if (path.length === 0 || path.length > MAX_PATH_CHARS) return null;
  const parts = path.split('/');
  if (parts.length < 2) return null;
  const dirs = parts.slice(0, -1);
  const label = dirs.slice(0, dirs[0] === 'src' ? 3 : 2).join('/');
  return PR_AREA_PATTERN.test(label) ? label : null;
}

/**
 * The distinct area labels a set of repo-relative file paths touches —
 * the outside-PR channel's `areas` evidence, derived from gh's recorded
 * `files` list through the same depth rule the fleet's batch `area`
 * label uses. Non-test labels win outright; test-tree labels appear
 * only when every recorded path lives under test/tests (batcher's
 * fallback). Output is sorted for determinism and capped at
 * PR_AREAS_MAX — gh itself caps `files` at 100 entries, so the cap only
 * bites on pathological diffs, and telemetry's own bound makes a larger
 * list unrecordable anyway. Returns [] when the paths name no
 * directory surface — a real "no area evidence" answer, distinct from
 * the null a failed or absent files read reports.
 */
export function prAreasFromPaths(paths: readonly string[]): string[] {
  const areas = new Set<string>();
  const testAreas = new Set<string>();
  for (const path of paths) {
    const label = prAreaForPath(path);
    if (label === null) continue;
    (TEST_AREA_ROOTS.has(label.split('/')[0] ?? '') ? testAreas : areas).add(label);
  }
  return [...(areas.size > 0 ? areas : testAreas)].sort().slice(0, PR_AREAS_MAX);
}
