export function mergeJobId(title: string): string | null {
  if (title.length > 300) return null;
  const prefix = title.match(/^bridge(?::|\([^)]*\))/)?.[0];
  if (!prefix) return null;
  return title.slice(prefix.length).match(/\bRQ-[A-Z0-9]+(?:-[A-Z0-9]+)*\b/)?.[0] ?? null;
}
