export function sessionEtaText(
  ageSeconds: number | null,
  typicalMinutes: number | null,
): { text: string; title: string; overrun: boolean } {
  if (ageSeconds === null || typicalMinutes === null || !Number.isFinite(typicalMinutes) || typicalMinutes <= 0) {
    return { text: '—', title: 'No typical length for this lane', overrun: false };
  }

  const ageMinutes = ageSeconds / 60;
  const remaining = Math.ceil(typicalMinutes - ageMinutes);
  if (remaining >= 1) {
    return { text: `~${remaining}m`, title: 'Typical job length for this lane, minus age', overrun: false };
  }

  const over = Math.max(1, Math.floor(ageMinutes - typicalMinutes));
  const duration = over >= 60 ? `${Math.floor(over / 60)}h ${over % 60}m` : `${over}m`;
  return {
    text: `over ${duration}`,
    title: `Past this lane's typical length of ${Math.round(typicalMinutes)}m`,
    overrun: true,
  };
}
