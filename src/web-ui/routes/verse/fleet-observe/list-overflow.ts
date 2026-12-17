export function overflowText(total: number, shown: number, noun: string): string | null {
  if (!Number.isFinite(total) || !Number.isFinite(shown) || total < 0 || shown < 0 || total <= shown) return null;
  return `+${total - shown} more ${noun}`;
}
