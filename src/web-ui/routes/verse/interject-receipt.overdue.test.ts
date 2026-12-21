import { expect, it } from 'vitest';
import { ACK_OVERDUE_MS, buildInterjectReceipt, MIRROR_OVERDUE_MS, type InterjectSend } from './interject-receipt.js';
import type { AgentBusReceipt } from './fleet-bus/agent-bus-queries.js';

const T0 = Date.UTC(2026, 10, 12, 22, 31);
const sent: InterjectSend = { phase: 'sent', text: 'test message', sentAtMs: T0 };
const busId = 'fake-desktop-0123456789abcdef';
const row = (cursor: number, id: string, from: string, body: unknown, receivedAt: number): AgentBusReceipt =>
  ({ cursor, receivedAt, envelope: { id, from, to: 'leaders', priority: 'P0', ttl: 1000, body } });
const mirror = row(1, busId, 'mason', { kind: 'interjection', text: sent.text }, T0 + 60_000);
const reply = row(2, 'fake-reply', 'fake-agent', { inReplyTo: busId }, T0 + 120_000);

it('keeps the waiting text after 30 seconds', () => {
  const receipt = buildInterjectReceipt(sent, [], T0 + 30_000);
  expect(receipt.text).toMatch(/^received \d\d:\d\d · inbox line written · awaiting bus event$/);
  expect(receipt).not.toHaveProperty('overdue');
});

it.each([[MIRROR_OVERDUE_MS, 2], [3 * 60_000, 3], [3 * 60_000 + 59_999, 3]])('marks a missing mirror overdue after %i ms', (elapsed, minutes) => {
  const receipt = buildInterjectReceipt(sent, [], T0 + elapsed);
  expect(receipt.text.endsWith(` · awaiting bus event · no bus event after ${minutes}m`)).toBe(true);
  expect(receipt).toMatchObject({ state: 'received', overdue: true });
});

it.each([[ACK_OVERDUE_MS, 10], [11 * 60_000, 11]])('marks a missing ack overdue after %i ms from the mirror', (elapsed, minutes) => {
  const receipt = buildInterjectReceipt(sent, [mirror], mirror.receivedAt + elapsed);
  expect(receipt.text.endsWith(` · bus event 89abcdef · no agent ack after ${minutes}m`)).toBe(true);
  expect(receipt).toMatchObject({ state: 'received', busEventId: busId, overdue: true });
});

it('keeps the mirrored text just before the ack deadline', () => {
  const receipt = buildInterjectReceipt(sent, [mirror], mirror.receivedAt + ACK_OVERDUE_MS - 1);
  expect(receipt.text).toMatch(/ · bus event 89abcdef$/);
  expect(receipt).not.toHaveProperty('overdue');
});

it('keeps an acknowledged receipt after 30 minutes', () => {
  const receipt = buildInterjectReceipt(sent, [mirror, reply], T0 + 30 * 60_000);
  expect(receipt.state).toBe('acknowledged');
  expect(receipt.text).toMatch(/ · acknowledged by fake-agent \d\d:\d\d$/);
  expect(receipt).not.toHaveProperty('overdue');
});

it.each(['failed', 'sending'] as const)('keeps a %s send after 30 minutes', phase => {
  const receipt = buildInterjectReceipt({ ...sent, phase }, [], T0 + 30 * 60_000);
  expect(receipt.state).toBe(phase);
  expect(receipt.text.startsWith(phase === 'failed' ? 'not sent' : 'sending')).toBe(true);
  expect(receipt).not.toHaveProperty('overdue');
});

it.each([NaN, Infinity, -Infinity])('keeps existing receipt text for non-finite timestamps (%s)', invalid => {
  for (const rows of [[], [mirror]]) {
    const invalidNow = buildInterjectReceipt(sent, rows, invalid);
    expect(invalidNow).toEqual(buildInterjectReceipt(sent, rows, T0));
    expect(invalidNow).not.toHaveProperty('overdue');
    const invalidSend = { ...sent, sentAtMs: invalid };
    const receipt = buildInterjectReceipt(invalidSend, rows, T0 + 30 * 60_000);
    expect(receipt).toEqual(buildInterjectReceipt(invalidSend, rows, T0));
    expect(receipt).not.toHaveProperty('overdue');
  }
});
