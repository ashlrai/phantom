import { describe, expect, it } from 'vitest';
import { isOwnerStatusRequest } from '../src/core/agents/owner-status-reply.js';
import { isOrdersAsk, isReviewAsk, isStatusAsk } from '../src/core/fleet/status-ask.js';
import { isOperatorStatusAsk } from '../src/core/fleet/operator-glance.js';

it('accepts the union of exact status requests and normalizes them', () => {
  const owner = ['status', 'phantom status', 'fleet status', '/status', "what's the status", 'whats the status'];
  const operator = ['/status@ashlrbot', 'glance', "what's up", 'what is up', 'whats up', "what's happening", 'what is happening', "what's running", 'what is running', "how's the fleet", 'how is the fleet', 'hows the fleet', "how's it going", 'how is it going', 'hows it going', 'how are we', 'how are things'];
  for (const phrase of [...owner, ...operator, 'Phantom status?', 'PHANTOM STATUS', ' WHAT’S THE STATUS?! ']) {
    expect(isStatusAsk(phrase), phrase).toBe(true);
    expect(isOperatorStatusAsk(phrase), phrase).toBe(true);
  }
  for (const phrase of owner) {
    expect(isOwnerStatusRequest(phrase)).toBe(true);
    expect(isStatusAsk(phrase)).toBe(true);
  }
  for (const phrase of ['status of the release pr #12', 'status: ship 3.30.9 now', 'x'.repeat(41), '']) expect(isStatusAsk(phrase)).toBe(false);
});

describe('isOrdersAsk', () => {
  it.each([
    'orders', '/orders', 'my orders', 'phantom orders', 'fleet orders', 'order state',
    'Orders?', 'ORDERS!', '  Phantom Orders.  ', 'Order State?', '/ORDERS', 'MY ORDERS',
    'orders?!', 'fleet orders.',
  ])('accepts %j', ask => { expect(isOrdersAsk(ask)).toBe(true); });

  it.each([
    'orders for PR #5315 please', 'status', 'recheck', '', '   ', 'order', 'orders please',
    'show orders', 'my order', 'fleet order', 'order states', 'orders state', 'orders status',
    'the orders', 'orders list', 'list orders', 'recent orders',
  ])('rejects %j', ask => { expect(isOrdersAsk(ask)).toBe(false); });

  it('rejects a 41-char string even when it otherwise reads as an orders ask', () => {
    const long = `orders${' '.repeat(34)}x`;
    expect(long).toHaveLength(41);
    expect(isOrdersAsk(long)).toBe(false);
    const padded = `${'orders'.padEnd(40, '?')}?`;
    expect(padded).toHaveLength(41);
    expect(isOrdersAsk(padded)).toBe(false);
  });

  it('rejects non-string input', () => {
    expect(isOrdersAsk(undefined as unknown as string)).toBe(false);
    expect(isOrdersAsk(null as unknown as string)).toBe(false);
  });

  it('folds a curly apostrophe the same way status-ask does — without opening a new ask', () => {
    expect(isOrdersAsk('orders’')).toBe(false);
    expect(isOrdersAsk('mason’s orders')).toBe(false);
  });
});

describe('isReviewAsk', () => {
  it.each([
    'review', 'Review', 'REVIEW', '  review  ', 'review?', 'Review?!', 'review.',
    'review pick', 'Review Pick', 'REVIEW PICK?', '  review pick  ',
    'unowned review', 'Unowned Review', 'UNOWNED REVIEW?', 'unowned review!',
  ])('accepts %j', ask => { expect(isReviewAsk(ask)).toBe(true); });

  it.each([
    'review PR #12 please', 'review pr #12', 'review please', 'please review',
    'reviews', 'review queue', 'my review', 'the review', 'review status',
    'pick review', 'review pick please', 'unowned review please', 'unowned reviews',
    'status', 'recheck', 'orders', '', '   ',
  ])('rejects %j', ask => { expect(isReviewAsk(ask)).toBe(false); });

  it('rejects a 41-char string even when it otherwise reads as a review ask', () => {
    const long = `review${' '.repeat(34)}x`;
    expect(long).toHaveLength(41);
    expect(isReviewAsk(long)).toBe(false);
    const padded = `unowned review${'?'.repeat(27)}`;
    expect(padded).toHaveLength(41);
    expect(isReviewAsk(padded)).toBe(false);
    const boundary = `unowned review${'?'.repeat(26)}`;
    expect(boundary).toHaveLength(40);
    expect(isReviewAsk(boundary)).toBe(true);
  });

  it('rejects non-string input', () => {
    expect(isReviewAsk(undefined as unknown as string)).toBe(false);
    expect(isReviewAsk(null as unknown as string)).toBe(false);
  });

  it('folds a curly apostrophe the same way status-ask does — without opening a new ask', () => {
    expect(isReviewAsk('review’')).toBe(false);
    expect(isReviewAsk('mason’s review')).toBe(false);
  });
});
