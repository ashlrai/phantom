export const CONFIRM_STOP_IDS = ['PAUSE', 'PUBLISH_HOLD'] as const;

export function needsStopConfirm(id: string, checked: boolean): boolean {
  return !checked && CONFIRM_STOP_IDS.some(stopId => stopId === id);
}

export function stopConfirmText(id: string, effect: string): { prompt: string; action: string } {
  const question = id === 'PAUSE' ? 'Stop all new launches?' : 'Stop publishing PRs?';
  const action = id === 'PAUSE' ? 'Stop launches' : 'Stop publishing';
  const detail = effect.trim();
  return { prompt: detail ? `${question} ${detail}` : question, action };
}
