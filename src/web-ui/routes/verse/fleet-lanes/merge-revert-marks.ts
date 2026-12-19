import type { FleetRuns } from '../ops/ops-runs-model.js';

export interface MergeMark { kind: 'revert' | 'reverted'; other: number | null }

type MergeItem = FleetRuns['mergesLastHour']['items'][number];
type MatchableItem = { repo: string; number: number; title: string };

const REVERT_PREFIX_RE = /^revert:\s*(.+?)(\s*\(auto\))?$/i;
const REVERT_QUOTE_RE = /^revert\s+"(.+)"$/i;

function revertedTitle(title: unknown): string | null {
  if (typeof title !== 'string') return null;
  const prefixed = REVERT_PREFIX_RE.exec(title);
  if (prefixed) return prefixed[1].trim();
  const quoted = REVERT_QUOTE_RE.exec(title);
  if (quoted) return quoted[1].trim();
  return null;
}

function isMatchableItem(item: MergeItem): item is MatchableItem {
  return typeof item.repo === 'string'
    && typeof item.title === 'string'
    && Number.isSafeInteger(item.number);
}

function keyOf(item: Pick<MatchableItem, 'repo' | 'number'>): string {
  return `${item.repo}#${item.number}`;
}

export function mergeRevertMarks(items: readonly MergeItem[]): Map<string, MergeMark> {
  const marks = new Map<string, MergeMark>();
  const byRepo = new Map<string, MatchableItem[]>();

  for (const item of items) {
    if (!isMatchableItem(item)) continue;
    const repoItems = byRepo.get(item.repo);
    if (repoItems) repoItems.push(item);
    else byRepo.set(item.repo, [item]);
  }

  for (const item of items) {
    if (!isMatchableItem(item)) continue;
    const targetTitle = revertedTitle(item.title);
    if (targetTitle === null) continue;
    const repoItems = byRepo.get(item.repo) ?? [];
    let matched: MatchableItem | null = null;
    for (const candidate of repoItems) {
      if (candidate.number >= item.number || candidate.title.trim() !== targetTitle) continue;
      if (!matched || candidate.number > matched.number) matched = candidate;
    }

    marks.set(keyOf(item), { kind: 'revert', other: matched?.number ?? null });
    if (matched) marks.set(keyOf(matched), { kind: 'reverted', other: item.number });
  }

  return marks;
}

export function mergeMarkLabel(mark: MergeMark): string {
  if (mark.kind === 'revert') return mark.other === null ? 'Revert' : `Revert of #${mark.other}`;
  return mark.other === null ? 'Reverted' : `Reverted by #${mark.other}`;
}
