/**
 * routes/verse/fleet-observe/merge-revert.ts — marks which merges in the
 * Observe ticker are auto-reverts and which were undone by one, so a
 * reverted change is not read as shipped. Pure, no React.
 */
import type { ObserveMerge } from './observe-model.js';

export type RevertMark = 'revert' | 'reverted' | null;
export type MarkedMerge = ObserveMerge & { revert: RevertMark };

const PR_SUFFIX = /\s*\(#\d+\)\s*$/;
const PREFIX = /^revert:\s*(.+?)(?:\s*\(auto\))?$/i;
const GITHUB = /^revert\s+"(.+)"$/i;

const subject = (s: string): string => s.replace(PR_SUFFIX, '').trim();

/** The subject a revert title undoes, or null when the title is not a revert. */
export function revertTarget(title: string): string | null {
  const t = title.trim();
  const m = GITHUB.exec(t) ?? PREFIX.exec(t);
  const target = m ? subject(m[1] ?? '') : '';
  return target ? target : null;
}

const key = (repo: string, title: string): string => `${repo}\n${title.toLowerCase()}`;

export function markReverts(merges: readonly ObserveMerge[]): MarkedMerge[] {
  const targets = new Set<string>();
  for (const m of merges) {
    const t = revertTarget(m.title);
    if (t) targets.add(key(m.repo, t));
  }
  return merges.map((m) => ({
    ...m,
    revert: revertTarget(m.title) ? 'revert' : targets.has(key(m.repo, subject(m.title))) ? 'reverted' : null,
  }));
}

/** "N reverted": undone rows plus reverts whose original is outside the list. */
export function revertCountText(marked: readonly MarkedMerge[]): string | null {
  const present = new Set(marked.map((m) => key(m.repo, subject(m.title))));
  let n = 0;
  for (const m of marked) {
    if (m.revert === 'reverted') n++;
    else if (m.revert === 'revert') {
      const t = revertTarget(m.title);
      if (t && !present.has(key(m.repo, t))) n++;
    }
  }
  return n === 0 ? null : `${n} reverted`;
}
