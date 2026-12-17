import { expect, it } from 'vitest';
import { sessionEtaText } from './session-eta.js';

const unknownEta = { text: '—', title: 'No typical length for this lane', overrun: false };

it('shows an unknown ETA when the session age is missing', () => {
  expect(sessionEtaText(null, 30)).toEqual(unknownEta);
});

it.each([null, 0, -1, NaN, Infinity])('shows an unknown ETA for lane length %s', (typicalMinutes) => {
  expect(sessionEtaText(10 * 60, typicalMinutes)).toEqual(unknownEta);
});

it('shows the remaining minutes before the typical lane length', () => {
  expect(sessionEtaText(10 * 60, 30)).toEqual({
    text: '~20m', title: 'Typical job length for this lane, minus age', overrun: false,
  });
});

it.each([
  [30, 30, 'over 1m', 30],
  [48, 30, 'over 18m', 30],
  [95, 30, 'over 1h 5m', 30],
  [48.5, 30.75, 'over 17m', 31],
])('shows an overrun at age %s with lane length %s', (age, typical, text, roundedTypical) => {
  expect(sessionEtaText(age * 60, typical)).toEqual({
    text, title: `Past this lane's typical length of ${roundedTypical}m`, overrun: true,
  });
});
