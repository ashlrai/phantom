export interface RunsNowReadAge { text: string; stale: boolean; failed: boolean }

export function runsNowReadAge(generatedAt: string, nowMs: number, lastReadFailed: boolean): RunsNowReadAge | null {
  const parsed = Date.parse(generatedAt);
  if (!Number.isFinite(parsed)) return null;

  const age = Math.max(0, nowMs - parsed);
  const seconds = Math.round(age / 1000);
  let duration: string;
  if (seconds < 60) {
    duration = `${seconds} sec`;
  } else {
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) {
      duration = `${minutes} min`;
    } else {
      const hours = Math.round(minutes / 60);
      duration = hours < 24 ? `${hours} h` : `${Math.round(hours / 24)} d`;
    }
  }
  const text = `as of ${duration} ago`;
  return {
    text: lastReadFailed ? `last refresh failed · showing ${text}` : text,
    stale: age > 60_000,
    failed: lastReadFailed,
  };
}
