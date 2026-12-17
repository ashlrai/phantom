import type { BottleneckItem } from '../../../../core/observe/types.js';
import { ageText } from './comms-rows.js';

export type BottleneckDirection = 'down' | 'up' | 'flat' | 'unknown';

const finite = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n);

/** Direction and rounded percent change from before to after; unknown unless both are finite. */
export function bottleneckChange(item: Pick<BottleneckItem, 'before' | 'after'>): { direction: BottleneckDirection; percent: number | null } {
  const { before, after } = item;
  if (!finite(before) || !finite(after)) return { direction: 'unknown', percent: null };
  const direction = after < before ? 'down' : after > before ? 'up' : 'flat';
  if (before === 0) return { direction, percent: null };
  const percent = Math.round(((after - before) / before) * 100);
  return { direction, percent: percent === 0 ? 0 : percent };
}

const num = (n: number | null | undefined): string => (finite(n) ? String(n) : 'unknown');

function percentText(direction: BottleneckDirection, percent: number | null): string {
  if (direction === 'flat') return ' (no change)';
  if (percent === null) return '';
  if (percent === 0) return ' (0%)';
  return ` (${percent < 0 ? '−' : '+'}${Math.abs(percent)}%)`;
}

/** One plain sentence for a Top 3 bottleneck row: current value, owner, before → after change, relative verified time. */
export function bottleneckRowText(item: BottleneckItem, nowMs: number): string {
  const { direction, percent } = bottleneckChange(item);
  const change = finite(item.before) && finite(item.after)
    ? `${item.before} → ${item.after} ${item.unit}${percentText(direction, percent)}`
    : `before ${num(item.before)}, after ${num(item.after)} ${item.unit}`;
  let verified = '';
  if (item.verifiedAt) {
    const age = ageText(item.verifiedAt, nowMs);
    verified = age === null ? ', verified time unknown' : `, verified ${age}`;
  }
  return `${item.metric}: ${num(item.value)} ${item.unit}. Owner ${item.owner}. ${change}${verified}`;
}
