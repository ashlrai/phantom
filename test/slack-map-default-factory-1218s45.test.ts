import { afterEach, expect, it, vi } from 'vitest';
import { buildSlackMapReport, type SlackMapReport } from '../src/core/agents/slack-status.js';
import { handleCommsSlackMapTool } from '../src/core/comms/slack-map-mcp.js';
import { readFleetSlackMap } from '../src/mcp/fleet-slack-map.js';

vi.mock('../src/core/agents/slack-status.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/agents/slack-status.js')>();
  return { ...actual, buildSlackMapReport: vi.fn() };
});

const fixture: SlackMapReport = {
  v: 1,
  dryRun: true,
  at: '2026-01-01T00:00:00.000Z',
  config: { path: '/synthetic-home/.ashlr/agent-network.toml', state: 'missing' },
  bridge: null,
  mappings: [],
  route: { topic: 'example-topic', ok: false, reason: 'unmapped-topic' },
  audienceGates: ['team-only'],
  comms: { confirmedByMason: false },
  memberCap: 10,
  note: 'offline dry run',
};

afterEach(() => {
  vi.restoreAllMocks();
});

it('refuses caller roots and recovers both default map surfaces after a factory throw', async () => {
  const factory = vi.mocked(buildSlackMapReport);
  const privateDetail = 'synthetic failure /private/example/map-state.txt';
  factory.mockImplementation(() => { throw new Error(privateDetail); });

  expect(await handleCommsSlackMapTool({ root: '/synthetic-root' })).toEqual({ error: 'invalid' });
  expect(factory).not.toHaveBeenCalled();

  const input = { topic: 'example-topic' };
  for (const read of [() => handleCommsSlackMapTool(input), () => readFleetSlackMap(input)]) {
    const result = await read();
    expect(result).toEqual({ status: 'unknown', reason: 'slack-map-unavailable' });
    expect(JSON.stringify(result)).not.toContain(privateDetail);
    for (const field of ['config', 'route', 'audience', 'sendPolicy', 'dispatch']) {
      expect(result).not.toHaveProperty(field);
    }
  }
  expect(factory).toHaveBeenCalledTimes(2);
  expect(factory).toHaveBeenNthCalledWith(1, input);
  expect(factory).toHaveBeenNthCalledWith(2, input);

  factory.mockReturnValue(fixture);
  const expected = { ...fixture, config: { ...fixture.config, path: 'agent-network.toml' } };
  expect(await handleCommsSlackMapTool(input)).toEqual(expected);
  expect(await readFleetSlackMap(input)).toEqual(expected);
  expect(factory).toHaveBeenCalledTimes(4);
  expect(factory).toHaveBeenNthCalledWith(3, input);
  expect(factory).toHaveBeenNthCalledWith(4, input);
});
