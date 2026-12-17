function isKnownCount(merged: number | null): merged is number {
  return merged !== null && Number.isFinite(merged) && merged >= 0;
}

export function mergeBarHeights(
  days: ReadonlyArray<{ date: string; merged: number | null }>,
  maxPx = 36,
  minPx = 2,
): Array<{ date: string; heightPx: number; unknown: boolean; label: string }> {
  const maxHeight = Number.isFinite(maxPx) ? Math.max(0, maxPx) : 0;
  const minHeight = Number.isFinite(minPx) ? Math.min(maxHeight, Math.max(0, minPx)) : 0;
  const peak = days.reduce((highest, { merged }) =>
    isKnownCount(merged) ? Math.max(highest, merged) : highest, 0);

  return days.map(({ date, merged }) => {
    if (!isKnownCount(merged)) {
      return { date, heightPx: maxHeight, unknown: true, label: `${date}: merged count unknown` };
    }
    const scaled = peak === 0 ? 0 : Math.round((merged / peak) * maxHeight);
    const heightPx = Math.min(maxHeight, Math.max(minHeight, scaled));
    return { date, heightPx, unknown: false, label: `${date}: ${merged} merged` };
  });
}
