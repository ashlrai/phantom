import { expect, it } from 'vitest';
import { lastInterjectLine } from './last-interject.js';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const row = (minAgo: number, text = 'hello', source = 'web') => ({ at: new Date(NOW - minAgo * 60_000).toISOString(), source, text });

it('returns null for empty or undefined inbox', () => {
  expect(lastInterjectLine(undefined, null, NOW)).toBeNull();
  expect(lastInterjectLine([], null, NOW)).toBeNull();
});
it('picks the newest of three out-of-order rows', () => {
  expect(lastInterjectLine([row(30, 'old'), row(2, 'newest'), row(10, 'mid')], null, NOW)?.text).toContain('"newest"');
});
it('skips unparseable at and blank text', () => {
  const out = lastInterjectLine([{ at: 'nope', source: 'web', text: 'bad time' }, row(1, '   \n '), row(50, 'fine')], null, NOW);
  expect(out?.text).toContain('"fine"');
  expect(lastInterjectLine([row(1, ' ')], null, NOW)).toBeNull();
});
it('cuts long text and collapses whitespace', () => {
  const long = lastInterjectLine([row(1, 'a'.repeat(81))], null, NOW)!.text;
  expect(long).toContain(`"${'a'.repeat(80)}…"`);
  expect(lastInterjectLine([row(1, 'a'.repeat(80))], null, NOW)!.text).toContain(`"${'a'.repeat(80)}"`);
  expect(lastInterjectLine([row(1, 'one\n\n  two\tthree')], null, NOW)!.text).toContain('"one two three"');
});
it('buckets the age', () => {
  const age = (r: ReturnType<typeof row>) => lastInterjectLine([r], null, NOW)!.text;
  expect(age(row(0))).toContain('(just now, via web)');
  expect(age(row(5))).toContain('(5 min ago,');
  expect(age(row(180))).toContain('(3 h ago,');
  expect(age(row(2 * 24 * 60))).toContain('(2 d ago,');
  expect(age(row(-10))).toContain('(just now,');
});
it('words read, waiting and unknown', () => {
  const r = row(10);
  const at = Date.parse(r.at);
  expect(lastInterjectLine([r], at + 1, NOW)).toMatchObject({ read: 'read' });
  expect(lastInterjectLine([r], at, NOW)!.text).toMatch(/ · a leader pass has run since$/);
  const waiting = lastInterjectLine([r], at - 1, NOW)!;
  expect(waiting.read).toBe('waiting');
  expect(waiting.text).toMatch(/ · no leader pass since, so it has not been read yet$/);
  const unknown = lastInterjectLine([r], null, NOW)!;
  expect(unknown.read).toBe('unknown');
  expect(unknown.text).toMatch(/ · no leader pass has reported$/);
});
it('omits via when source is empty', () => {
  expect(lastInterjectLine([row(5, 'x', '')], null, NOW)!.text).toMatch(/^Your last message \(5 min ago\): "x"/);
});
