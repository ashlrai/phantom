import { afterEach, describe, expect, it, vi } from 'vitest';

import { cmdFleetWorkFeed } from '../src/cli/fleet-work-feed.js';
import { cmdFleetWorkMine } from '../src/cli/fleet-work-mine.js';
import { cmdFleetWorkStatuses } from '../src/cli/fleet-work-statuses.js';
import { cmdFleetWorkClaims } from '../src/cli/fleet-work-claims.js';
import { cmdFleetWorkBoard } from '../src/cli/fleet-work-board.js';
import { cmdFleetWorkState } from '../src/cli/fleet-work-state.js';
import { cmdFleetWorkTrace } from '../src/cli/fleet-work-trace.js';
import { cmdFleetBusStatus } from '../src/cli/fleet-bus-status.js';
import { cmdFleetBusClaims } from '../src/cli/fleet-bus-claims.js';
import { cmdFleetBusShow } from '../src/cli/fleet-bus-show.js';
import { cmdFleetBusDeadLetters } from '../src/cli/fleet-bus-dead-letters.js';
import { cmdFleetWakes } from '../src/cli/fleet-wakes.js';
import { cmdFleetChannelList } from '../src/cli/fleet-channel-list.js';
import { cmdFleetChannelPresence } from '../src/cli/fleet-channel-presence.js';
import { cmdFleetIdentities } from '../src/cli/fleet-identities.js';
import { cmdFleetPeerInbox } from '../src/cli/fleet-peer-inbox.js';
import { cmdFleetBotSeats } from '../src/cli/fleet-bot-seats.js';

/**
 * The read-only fleet bus/work/channel verbs answer a --json usage refusal
 * with the typed command envelope — {schemaVersion: 1, command, readOnly:
 * true, error:{code:'usage', message, fix}} on stdout — the same refusal
 * shape fleet channel-health, agent-roster and bots already print, while the
 * usage text stays on stderr and the exit code stays 2. --json is read off
 * raw argv, so it counts even when it sits after the token that fails.
 * Runtime read failures (unavailable stores, invalid evidence files) are
 * not usage errors and keep their own payloads; these cases all fail during
 * argv parsing, before any store read.
 */

function spies() {
  const out: string[] = [];
  const errors: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line?: unknown) => { out.push(String(line ?? '')); });
  vi.spyOn(console, 'error').mockImplementation((line?: unknown) => { errors.push(String(line ?? '')); });
  return { out, errors };
}

function lastJson(lines: string[]): Record<string, unknown> {
  return JSON.parse(lines.at(-1)!) as Record<string, unknown>;
}

afterEach(() => { vi.restoreAllMocks(); });

const READS: ReadonlyArray<{ name: string; run: (args: string[]) => Promise<number> }> = [
  { name: 'work-feed', run: cmdFleetWorkFeed },
  { name: 'work-mine', run: cmdFleetWorkMine },
  { name: 'work-statuses', run: cmdFleetWorkStatuses },
  { name: 'work-claims', run: cmdFleetWorkClaims },
  { name: 'work-board', run: cmdFleetWorkBoard },
  { name: 'work-state', run: cmdFleetWorkState },
  { name: 'work-trace', run: cmdFleetWorkTrace },
  { name: 'bus-status', run: cmdFleetBusStatus },
  { name: 'bus-claims', run: cmdFleetBusClaims },
  { name: 'bus-show', run: cmdFleetBusShow },
  { name: 'bus-dead-letters', run: cmdFleetBusDeadLetters },
  { name: 'wakes', run: cmdFleetWakes },
  { name: 'channel-list', run: cmdFleetChannelList },
  { name: 'channel-presence', run: cmdFleetChannelPresence },
  { name: 'identities', run: cmdFleetIdentities },
  { name: 'peer-inbox', run: cmdFleetPeerInbox },
  { name: 'bot-seats', run: cmdFleetBotSeats },
];

describe('fleet bus/work read --json usage envelopes', () => {
  for (const { name, run } of READS) {
    it(`phm fleet ${name} refuses with the command envelope`, async () => {
      const { out, errors } = spies();
      // The failing token precedes --json on purpose: the envelope decision
      // reads raw argv, not the parsed flag set.
      expect(await run(['--bogus', '--json'])).toBe(2);
      expect(lastJson(out)).toMatchObject({ schemaVersion: 1, command: name, readOnly: true,
        error: { code: 'usage', fix: `Run: phm fleet ${name} --help` } });
      const envelope = lastJson(out).error as Record<string, unknown>;
      expect(typeof envelope['message']).toBe('string');
      expect((envelope['message'] as string).startsWith('Usage: ashlr fleet')).toBe(true);
      expect(errors.join('\n')).toContain('Usage: ashlr fleet');
    });

    it(`phm fleet ${name} keeps stdout silent without --json`, async () => {
      const { out, errors } = spies();
      expect(await run(['--bogus'])).toBe(2);
      expect(out).toEqual([]);
      expect(errors.join('\n')).toContain('Usage: ashlr fleet');
    });
  }
});
