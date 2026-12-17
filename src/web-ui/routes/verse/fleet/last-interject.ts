export interface LastInterject { text: string; read: 'read' | 'waiting' | 'unknown' }

function ageText(ms: number): string {
  const min = Math.floor(Math.max(0, ms) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const hours = Math.floor(min / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

/** The newest inbox row, aged, with whether a leader pass has run since. A pass means the inbox was read, never that a leader acted. */
export function lastInterjectLine(
  inbox: readonly { at: string; source: string; text: string }[] | undefined,
  newestPassMs: number | null,
  nowMs: number,
): LastInterject | null {
  let best: { ms: number; source: string; text: string } | null = null;
  for (const row of inbox ?? []) {
    const ms = Date.parse(row.at);
    if (!Number.isFinite(ms) || row.text.trim() === '') continue;
    if (best === null || ms > best.ms) best = { ms, source: row.source, text: row.text };
  }
  if (best === null) return null;
  const flat = best.text.replace(/\s+/g, ' ').trim();
  const preview = flat.length > 80 ? `${flat.slice(0, 80)}…` : flat;
  const read = newestPassMs === null ? 'unknown' : newestPassMs >= best.ms ? 'read' : 'waiting';
  const tail = read === 'read' ? 'a leader pass has run since'
    : read === 'waiting' ? 'no leader pass since, so it has not been read yet'
      : 'no leader pass has reported';
  const via = best.source === '' ? '' : `, via ${best.source}`;
  return { text: `Your last message (${ageText(nowMs - best.ms)}${via}): "${preview}" · ${tail}`, read };
}
