export function quotaEmptyText({ status, data, gaugeCount }: {
  status: string;
  data: unknown;
  gaugeCount: number;
}): string | null {
  if (gaugeCount > 0) return null;
  if (status === 'error' || (data !== null && typeof data === 'object' && 'available' in data && data.available === false)) {
    return 'Provider usage could not be read. Showing no gauges rather than a guess.';
  }
  if (data === undefined) return 'Reading provider usage.';
  return 'No provider readings.';
}
