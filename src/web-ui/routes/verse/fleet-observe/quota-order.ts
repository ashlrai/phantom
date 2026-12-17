function sortablePercent(usedPercent: number | null): number {
  return usedPercent !== null && Number.isFinite(usedPercent) ? usedPercent : -Infinity;
}

export function orderGaugesByConstraint<T extends {
  usedPercent: number | null;
  limitReached: boolean;
  account: string;
  window: string;
}>(gauges: readonly T[]): T[] {
  return [...gauges].sort((a, b) => {
    if (a.limitReached !== b.limitReached) return a.limitReached ? -1 : 1;

    const aPercent = sortablePercent(a.usedPercent);
    const bPercent = sortablePercent(b.usedPercent);
    if (aPercent !== bPercent) return bPercent - aPercent;

    return a.account.localeCompare(b.account) || a.window.localeCompare(b.window);
  });
}
