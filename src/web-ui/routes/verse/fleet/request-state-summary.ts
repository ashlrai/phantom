import type { Tone } from '../../../components/primitives/StatusBadge.js';
import type { WorkStateChip } from './work-trace-model.js';

// Needs-attention first. Labels outside this list count as `state unknown`.
const ORDER = ['BLOCKED', 'RUNNING', 'ASSIGNED', 'RECEIVED', 'VERIFIED', 'state unknown'] as const;
type Bucket = (typeof ORDER)[number];

/** One line over the request rows' chips. Counts the label as given: a state is never upgraded here. */
export function summarizeRequestStates(chips: readonly WorkStateChip[]): { text: string; tone: Tone; total: number } | null {
  if (chips.length === 0) return null;
  const counts = new Map<Bucket, number>();
  for (const { label } of chips) {
    const bucket = (ORDER as readonly string[]).includes(label) ? label as Bucket : 'state unknown';
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }
  const parts = ORDER.filter(b => counts.has(b)).map(b => `${counts.get(b)} ${b === 'state unknown' ? b : b.toLowerCase()}`);
  const tone: Tone = counts.has('BLOCKED') ? 'danger' : counts.has('state unknown') ? 'warning'
    : counts.get('VERIFIED') === chips.length ? 'success' : 'neutral';
  return { text: `Your requests: ${parts.join(' · ')}`, tone, total: chips.length };
}
