import { afterEach, describe, expect, it, vi } from 'vitest';

import { cmdChannelsSlack } from '../src/cli/channels-slack.js';
import * as slackStatus from '../src/core/agents/slack-status.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('channels slack status positional refusal (1218s29)', () => {
  it('refuses positional tokens, bare --, and tokens after -- before any local status read', async () => {
    const read = vi.spyOn(slackStatus, 'buildSlackBridgeStatus');
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      await expect(cmdChannelsSlack(['status', 'other-host', '--json'])).resolves.toBe(2);
      expect(JSON.parse(String(out.mock.calls.at(-1)?.[0] ?? ''))).toMatchObject({
        v: 1,
        readOnly: true,
        error: 'status accepts only --json and --frame <cli>',
      });

      await expect(cmdChannelsSlack(['status', '--json', 'other-host'])).resolves.toBe(2);
      expect(JSON.parse(String(out.mock.calls.at(-1)?.[0] ?? ''))).toMatchObject({
        v: 1,
        readOnly: true,
        error: 'status accepts only --json and --frame <cli>',
      });

      await expect(cmdChannelsSlack(['status', '--frame', 'claude', 'other-host', '--json'])).resolves.toBe(2);
      expect(JSON.parse(String(out.mock.calls.at(-1)?.[0] ?? ''))).toMatchObject({
        v: 1,
        readOnly: true,
        error: 'status accepts only --json and --frame <cli>',
      });

      await expect(cmdChannelsSlack(['status', '--', '--json'])).resolves.toBe(2);
      expect(JSON.parse(String(out.mock.calls.at(-1)?.[0] ?? ''))).toMatchObject({
        v: 1,
        readOnly: true,
        error: 'status accepts only --json and --frame <cli>',
      });

      await expect(cmdChannelsSlack(['status', '--', '--frame', 'claude', '--json'])).resolves.toBe(2);
      expect(JSON.parse(String(out.mock.calls.at(-1)?.[0] ?? ''))).toMatchObject({
        v: 1,
        readOnly: true,
        error: 'status accepts only --json and --frame <cli>',
      });

      expect(read).not.toHaveBeenCalled();
      expect(err.mock.calls.flat().join('\n')).toContain('usage: phm channels slack status');
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  it('still serves normal json and valid framed status', async () => {
    const status = {
      v: 1,
      configState: 'missing',
      ready: false,
      next: 'fake next step',
    };
    const lines = ['config: missing', 'ready: no'];
    const read = vi.spyOn(slackStatus, 'buildSlackBridgeStatus').mockReturnValue(status as never);
    const statusLines = vi.spyOn(slackStatus, 'slackBridgeStatusLines').mockReturnValue(lines);
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      await expect(cmdChannelsSlack(['status', '--json'])).resolves.toBe(0);
      expect(JSON.parse(String(out.mock.calls.at(-1)?.[0] ?? ''))).toMatchObject(status);

      await expect(cmdChannelsSlack(['status', '--frame', 'claude'])).resolves.toBe(0);
      const framed = String(out.mock.calls.at(-1)?.[0] ?? '');
      expect(framed).toContain('BEGIN UNTRUSTED SLACK BRIDGE STATUS');
      expect(framed).toContain('config: missing');
      expect(framed).toContain('ready: no');
      expect(framed).toContain('END UNTRUSTED SLACK BRIDGE STATUS');

      expect(read).toHaveBeenCalledTimes(2);
      expect(statusLines).toHaveBeenCalledTimes(2);
      expect(err).not.toHaveBeenCalled();
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });
});
