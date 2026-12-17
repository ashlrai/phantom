import { expect, it } from 'vitest';
import type { ObserveLane } from './observe-model.js';
import { laneStarveSummary, laneStarveTellLabel, laneStarveTellPrefill, starvedSlots, starvedText } from './lane-starve.js';

const lane = (over: Partial<ObserveLane> = {}): ObserveLane => ({
  lane: 'claude', running: 3, target: 15, queued: 12, held: false, heldReason: null, ...over,
} as ObserveLane);

it('counts free slots only for partly running, unheld lanes with queued work', () => {
  expect(starvedSlots(lane())).toBe(12);
  expect(starvedSlots(lane({ held: true, heldReason: 'quota' }))).toBe(0);
  expect(starvedSlots(lane({ running: 0 }))).toBe(0);
  expect(starvedSlots(lane({ running: 15 }))).toBe(0);
  expect(starvedSlots(lane({ queued: 0 }))).toBe(0);
  expect(starvedSlots(lane({ target: 0 }))).toBe(0);
});

it('words the free slots, singular and plural', () => {
  expect(starvedText(lane())).toBe('12 free slots unused');
  expect(starvedText(lane({ running: 14 }))).toBe('1 free slot unused');
  expect(starvedText(lane({ queued: 0 }))).toBeNull();
});

it('summarises starved lanes by free slots, then name', () => {
  expect(laneStarveSummary([lane({ lane: 'x', queued: 0 })])).toEqual({ count: 0, text: null });
  const text = laneStarveSummary([
    lane({ lane: 'devin', running: 4, target: 6 }),
    lane({ lane: 'claude' }),
    lane({ lane: 'agy', running: 4, target: 6 }),
  ]);
  expect(text.count).toBe(3);
  expect(text.text).toBe('3 lanes not filling free slots: claude (12 free, 12 queued), agy (2 free, 12 queued), devin (2 free, 12 queued)');
  expect(laneStarveSummary([lane({ running: 14 })]).text).toBe('1 lane not filling free slots: claude (1 free, 12 queued)');
});

it('builds a plain tell with numbers and no paths', () => {
  const prefill = laneStarveTellPrefill(lane());
  expect(prefill).toBe('Lane claude runs 3 of 15 with 12 queued and is not filling 12 free slots. Please check why it is not launching.');
  expect(prefill).not.toContain('/');
  expect(laneStarveTellLabel(lane())).toBe('Tell the leaders about lane claude');
});
