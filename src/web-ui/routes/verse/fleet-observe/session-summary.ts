import type { ObserveSession } from './observe-model.js';

/**
 * One count line for the Sessions region ("9 running · 2 claimed · 1 held · 2 stuck? · 1 long").
 * Status buckets and age buckets are independent, so a held row that is also stuck counts in both.
 */
export function sessionSummary(
  sessions: readonly Pick<ObserveSession, 'status' | 'ageState'>[],
): { text: string | null; stuck: number; long: number } {
  const count = (pred: (s: Pick<ObserveSession, 'status' | 'ageState'>) => boolean) => sessions.filter(pred).length;
  const stuck = count((s) => s.ageState === 'stuck');
  const long = count((s) => s.ageState === 'long');
  const parts = [
    [count((s) => s.status === 'running'), 'running'],
    [count((s) => s.status === 'claimed'), 'claimed'],
    [count((s) => s.status === 'held'), 'held'],
    [stuck, 'stuck?'],
    [long, 'long'],
  ] as const;
  const text = parts.filter(([n]) => n > 0).map(([n, label]) => `${n} ${label}`).join(' · ');
  return { text: text === '' ? null : text, stuck, long };
}
