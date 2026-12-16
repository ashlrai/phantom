/**
 * One shared read for concurrent and back-to-back callers of a slow GET.
 *
 * The Fleet › Compute pane is pulsed every 4.5 s, but the session map scans
 * the whole runs directory (5.7 s measured 2026-12-15 with 140k entries) and
 * the org map took 33 s+. Without this every pulse started another full read
 * behind the last one: the server ran a growing pile of identical reads (the
 * desktop sidecar sat at ~93% CPU) and every endpoint got slower still.
 *
 * Callers while a read is in flight, or within `reuseMs` after it settled,
 * get the same promise. A failed read is never reused.
 */
export function sharedRead<T>(read: () => Promise<T>, reuseMs = 5_000, clock: () => number = Date.now): () => Promise<T> {
  let last: { settledAt: number | null; value: Promise<T> } | null = null;
  return () => {
    const now = clock();
    if (last && (last.settledAt === null || (now >= last.settledAt && now - last.settledAt < reuseMs))) return last.value;
    const entry: { settledAt: number | null; value: Promise<T> } = { settledAt: null, value: read() };
    last = entry;
    entry.value.then(() => { entry.settledAt = clock(); }, () => { if (last === entry) last = null; });
    return entry.value;
  };
}
