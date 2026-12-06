import { expect, it, vi } from 'vitest';
import * as real from '../src/core/fleet/bus-inbox.js';

const spies = vi.hoisted(() => ({ append: vi.fn(), read: vi.fn(), inspect: vi.fn() }));
vi.mock('../src/core/fleet/bus-inbox.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/fleet/bus-inbox.js')>()),
  appendBusInbox: spies.append,
  listBusInboxAfter: spies.read,
  inspectBusInbox: spies.inspect,
}));

const CONSTANTS = ['BUS_INBOX_MAX_BYTES', 'BUS_INBOX_MAX_MESSAGES', 'BUS_INBOX_MAX_READ'] as const;

it('keeps the capacity constants and swaps only the three transports', async () => {
  const actual = await vi.importActual<typeof import('../src/core/fleet/bus-inbox.js')>(
    '../src/core/fleet/bus-inbox.js');
  for (const name of CONSTANTS) {
    expect(Number.isFinite(actual[name]) && actual[name] > 0).toBe(true);
    expect(real[name]).toBe(actual[name]);
  }
  expect(real.appendBusInbox).toBe(spies.append);
  expect(real.listBusInboxAfter).toBe(spies.read);
  expect(real.inspectBusInbox).toBe(spies.inspect);
  expect(real.scanBusInbox).toBe(actual.scanBusInbox);
  expect(spies.append).not.toHaveBeenCalled();
  expect(spies.read).not.toHaveBeenCalled();
  expect(spies.inspect).not.toHaveBeenCalled();
});
