import { afterEach, expect, it, vi } from 'vitest';
import { buildSlackBridgeStatus, type SlackBridgeStatus } from '../src/core/agents/slack-status.js';
import { handleCommsSlackStatusTool } from '../src/core/comms/slack-status-mcp.js';
import { readFleetSlackStatus } from '../src/mcp/fleet-slack-status.js';

vi.mock('../src/core/agents/slack-status.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/agents/slack-status.js')>();
  return { ...actual, buildSlackBridgeStatus: vi.fn() };
});

const fixture: SlackBridgeStatus = {
  v: 1,
  at: '2026-01-01T00:00:00.000Z',
  config: { path: '/synthetic-home/.ashlr/agent-network.toml', state: 'missing' },
  slackSection: 'absent',
  bridge: null,
  credentials: { custody: 'phantom-secrets', botTokenRef: null, appTokenRef: null },
  mappings: [],
  teamIdentities: { slack: 0, total: 0 },
  comms: { confirmedByMason: false },
  journal: { state: 'missing', ingested: 0, ignored: 0, lastAt: null },
  outbound: {
    state: 'missing', lastAt: null, skipped: 0,
    deliveries: { sent: 0, duplicate: 0, uncertain: 0, refused: 0 },
    noticePasses: { completed: 0, degraded: 0, dryRun: 0, boardUnavailable: 0,
      ledgerUnavailable: 0, bindingsUnavailable: 0, prevUnavailable: 0, error: 0 },
  },
  replies: { state: 'missing', answered: 0, unanswered: 0, oldestUnansweredAt: null,
    uncertainSends: 0, unverified: 0, uncertainRequests: 0, rejected: 0, futureDated: 0,
    unansweredSample: [], busFailed: 0, busFailedSample: [] },
  work: { asOf: null, inbox: 'missing', truncated: false, items: [] },
  ready: false,
  transport: { health: 'unknown', observedAt: null, probeCommand: 'phm channels slack probe --json' },
  next: 'configure Slack',
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('refuses invalid roots before the default factory and safely recovers from factory failures', async () => {
  const factory = vi.mocked(buildSlackBridgeStatus);
  const privateDetail = 'synthetic failure /private/example/secret-state.txt';
  factory.mockImplementation(() => { throw new Error(privateDetail); });

  expect(await handleCommsSlackStatusTool({ root: '/synthetic-root' })).toEqual({ error: 'invalid' });
  expect(factory).not.toHaveBeenCalled();

  for (const read of [() => handleCommsSlackStatusTool({}), () => readFleetSlackStatus()]) {
    const result = await read();
    expect(result).toEqual({ status: 'unknown', reason: 'slack-status-unavailable' });
    expect(JSON.stringify(result)).not.toContain(privateDetail);
    expect(result).not.toHaveProperty('ready');
    expect(result).not.toHaveProperty('journal');
    expect(result).not.toHaveProperty('dispatch');
  }
  expect(factory).toHaveBeenCalledTimes(2);
  expect(factory).toHaveBeenCalledWith();

  factory.mockReturnValue(fixture);
  expect(await handleCommsSlackStatusTool({})).toEqual({
    ...fixture, config: { ...fixture.config, path: 'agent-network.toml' },
  });
  expect(factory).toHaveBeenCalledTimes(3);
});
