#!/usr/bin/env node
// Deterministic metric runner for the self-improvement outcome ledger
// (src/core/improve/measure.ts). Counts the literal `slot(s)` — the
// "N slot(s)" wording self-improvement backlog item `server-slot-plurals`
// exists to remove from user-facing reason strings — across shipped source
// under src/. The improve backlog item declares this script as its metric;
// measureAt runs it inside a detached worktree at the PR's merge base and
// head, so a fix that pluralises the remaining sites scores head < base.
//
// Scope and honesty:
//   - Only code files count (.ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs). Docs,
//     snapshots, fonts and other assets under src/ are not reason strings.
//   - Every occurrence counts, including test fixtures and comments that
//     must keep quoting the legacy wording (the web laneReasonText rewrite
//     tests old daemon sentences on purpose). Those keep a nonzero floor;
//     the metric measures the literal's presence, and only a decrease is an
//     improvement — the direction the item declares.
//   - A missing or unreadable src/ is not a zero: the script exits nonzero
//     so measureAt records the measurement unknown with the reason, never a
//     guessed count.
//
// Output contract (parseMetricOutput): the LAST stdout line is
// {"metric":"slot-plural-literals","value":<count>}. No other output.
// Exit codes: 0 measured, 1 src/ missing or unreadable.

import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const METRIC_NAME = 'slot-plural-literals';
const NEEDLE = /slot\(s\)/g;
const CODE_EXT = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

/** Count `slot(s)` occurrences in one file's text. */
export function countInText(text) {
  return text.match(NEEDLE)?.length ?? 0;
}

/** Recursive count over a directory; throws when the root cannot be read. */
export function countTree(dir) {
  let total = 0;
  const walk = (path) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.isFile() || !CODE_EXT.test(entry.name)) continue;
      let st;
      try { st = statSync(full); } catch { continue; }
      if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
      let text;
      try { text = readFileSync(full, 'utf8'); } catch { continue; }
      total += countInText(text);
    }
  };
  walk(dir);
  return total;
}

function main() {
  const root = process.cwd();
  const src = join(root, 'src');
  let value;
  try {
    if (!statSync(src).isDirectory()) throw new Error('src is not a directory');
    value = countTree(src);
  } catch (err) {
    process.stderr.write(`metric-slot-plural-count: cannot read ${src}: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify({ metric: METRIC_NAME, value })}\n`);
}

// Importable for tests; only runs when executed directly. argv[1] may be
// relative (measureAt spawns `node scripts/metric-slot-plural-count.mjs`
// with the worktree as cwd) and either side may cross a symlink (macOS
// tmpdir), so both are realpathed before comparing — a missed match would
// print nothing and the measurement would read unknown forever.
const invokedAs = process.argv[1] ? realpathSync(resolve(process.argv[1])) : null;
if (invokedAs !== null && invokedAs === realpathSync(fileURLToPath(import.meta.url))) {
  main();
}
