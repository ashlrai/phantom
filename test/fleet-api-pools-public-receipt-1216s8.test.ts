import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetApiPools } from '../src/cli/fleet-api-pools.js';

afterEach(() => vi.restoreAllMocks());

it('sanitizes public receipts without changing recorded pool evidence', async () => {
  const credential = 'ghp_' + 'AbCdEf0123456789GhIjKlMnOpQr'; // synthetic fixture
  const hostile = 'gift\nPool forged\u001b[31m\u202eend';
  const entry = { spent: 2, balance: 50, hours_left: 10, need_usd_per_hour: 8 };
  const status = { budget: { 'claude-api': { estimated_cost_per_job: 2, ceiling: 8,
    pools: { monthly: entry, [hostile]: entry, [credential]: entry } } } };
  const original = structuredClone(status);
  const reader = vi.fn(async () => JSON.stringify(status));
  const out = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});

  expect(await cmdFleetApiPools(['--json'], reader)).toBe(0);
  const json = out.mock.calls.at(-1)![0] as string;
  const report = JSON.parse(json);
  expect(json).not.toContain(credential);
  expect(report).toMatchObject({ schema: 'fleet.api-pools.v1', readOnly: true,
    need_usd_per_hour: 24, slot_target: 3, ceiling: 8 });
  expect(report.pools[0]).toMatchObject({ name: 'monthly', spent: 2, balance: 50 });
  expect(report.pools).toHaveLength(3);

  expect(await cmdFleetApiPools([], reader)).toBe(0);
  const text = out.mock.calls.at(-1)![0] as string;
  expect(text).toContain('Pool "monthly": spent $2');
  expect(text).toContain('Pool "gift Pool forged [31m end":');
  expect(text).not.toContain(credential);
  expect(text).not.toContain('\u001b');
  expect(text).not.toContain('\u202e');
  expect(text.split('\n')).toHaveLength(4);
  expect(status).toEqual(original);
  expect(err).not.toHaveBeenCalled();
});

it('keeps array-form JSON usable', async () => {
  const status = { budget: { 'claude-api': { pools: [{ open: true, remaining: 10, need_usd_per_hour: 4 }] } } };
  const original = structuredClone(status);
  const out = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(await cmdFleetApiPools(['--json'], async () => JSON.stringify(status))).toBe(0);
  expect(JSON.parse(out.mock.calls[0]![0] as string)).toMatchObject({ schema: 'fleet.api-pools.v1', readOnly: true,
    pools: [{ remaining: 10, need_usd_per_hour: 4 }], need_usd_per_hour: 4 });
  expect(status).toEqual(original);
  expect(err).not.toHaveBeenCalled();
});
