import { expect, it } from 'vitest';
import { orderGaugesByConstraint } from './quota-order.js';

function gauge(account: string, usedPercent: number | null, limitReached = false, window = 'Weekly') {
  return { account, window, usedPercent, limitReached };
}

it('prioritizes a reached limit over higher readings even when a flagged window has no reading', () => {
  const high = gauge('Example A', 99);
  const limited = gauge('Example B', 40, true);
  const denied = gauge('Example C', null, true);

  expect(orderGaugesByConstraint([high, denied, limited])).toEqual([limited, denied, high]);
});

it('orders finite readings from highest to lowest', () => {
  const low = gauge('Example A', 0);
  const high = gauge('Example B', 95);
  const middle = gauge('Example C', 20);

  expect(orderGaugesByConstraint([low, high, middle])).toEqual([high, middle, low]);
});

it('puts missing and non-finite readings after finite readings', () => {
  const missing = gauge('Example A', null);
  const nan = gauge('Example B', NaN);
  const infinite = gauge('Example C', Infinity);
  const negativeInfinite = gauge('Example D', -Infinity);
  const measured = gauge('Example E', 0);

  expect(orderGaugesByConstraint([negativeInfinite, nan, infinite, missing, measured]))
    .toEqual([measured, missing, nan, infinite, negativeInfinite]);
});

it('breaks ties by account then window and preserves the order of identical keys', () => {
  const otherAccount = { ...gauge('Example B', 20, false, 'Daily'), id: 'other-account' };
  const otherWindow = { ...gauge('Example A', 20), id: 'other-window' };
  const first = { ...gauge('Example A', 20, false, 'Daily'), id: 'first' };
  const second = { ...first, id: 'second' };

  expect(orderGaugesByConstraint([otherAccount, first, otherWindow, second]))
    .toEqual([first, second, otherWindow, otherAccount]);
});

it('returns a sorted copy without changing the input array', () => {
  const low = gauge('Example A', 20);
  const high = gauge('Example B', 95);
  const input = Object.freeze([low, high]);
  const ordered = orderGaugesByConstraint(input);

  expect(ordered).toEqual([high, low]);
  expect(input).toEqual([low, high]);
});
