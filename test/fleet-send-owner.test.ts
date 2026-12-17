import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { cmdFleet } from '../src/cli/fleet-entry.js';
import { cmdFleetSendOwner } from '../src/cli/fleet-send-owner.js';
import { acceptOwnerInbound, type OwnerReplyInput, type OwnerThreadOptions, type OwnerThreadResult } from '../src/core/comms/owner-thread.js';
import { emptyOwnerSettings } from '../src/core/comms/owner-channel.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

const NOW = 1_700_000_000_000;

/** A temp runs dir + bus root; the desktop owner is configured, confirmed and on the team. */
function fixture(over: Partial<OwnerThreadOptions> = {}): { options: OwnerThreadOptions; runsDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'fleet-send-owner-')); roots.push(root);
  const runsDir = join(root, 'runs'); mkdirSync(runsDir, { recursive: true, mode: 0o700 });
  const busRoot = join(root, 'bus'); mkdirSync(busRoot, { recursive: true, mode: 0o700 });
  return {
    runsDir,
    options: {
      runsDir, busRoot, now: () => NOW,
      settings: {
        ...emptyOwnerSettings(),
        owners: { desktop: 'local-owner' },
        confirmed: true,
        team: [{ channel: 'bus', id: 'local-owner' }],
      },
      halted: false, paused: false,
      mailbox: { async accept() { return { status: 'accepted' as const }; } },
      ...over,
    },
  };
}

/** A desktop transport that confirms every deliver — the sent-path fixture. */
const sentTransport = {
  async pull() { return []; },
  async deliver() { return { status: 'sent' as const, reason: 'ok' }; },
};

function deps(options: OwnerThreadOptions) {
  const lines: string[] = []; const errors: string[] = [];
  return { options, lines, errors,
    output: (s: string) => lines.push(s), error: (s: string) => errors.push(s) };
}

const acceptOwner = (options: OwnerThreadOptions, key: string, text = 'owner ping') =>
  acceptOwnerInbound({ channel: 'desktop', senderId: 'local-owner', text, idempotencyKey: key, at: NOW }, options);

it('resolves through the fleet dispatcher and answers --help [fleet-send-owner]', async () => {
  const log = console.log; const lines: string[] = [];
  console.log = (s?: unknown) => lines.push(String(s));
  try {
    expect(await cmdFleet(['send-owner', '--help'])).toBe(0);
  } finally { console.log = log; }
  expect(lines.join('\n')).toContain('Usage: ashlr fleet send-owner');
  const { cmdFleetSendOwner: direct } = await import('../src/cli/fleet-send-owner.js');
  expect(typeof direct).toBe('function');
});

it('sends the owner reply through the shared core and prints the receipt', async () => {
  const { options } = fixture({ transports: { desktop: sentTransport } });
  await acceptOwner(options, 'key-in-0001');
  const d = deps(options);
  expect(await cmdFleetSendOwner(['--text', 'leader answer', '--reply-to', 'key-in-0001', '--json'], d)).toBe(0);
  const result = JSON.parse(d.lines.pop()!) as OwnerThreadResult;
  expect(result.status).toBe('sent');
  expect(result.deliveries).toEqual([{ channel: 'desktop', status: 'sent', reason: 'Delivered to the owner.' }]);
  // The recorded reply cites the inbound — the awaiting mark clears on the next thread read.
  expect(await cmdFleetSendOwner(['--text', 'leader answer', '--reply-to', 'key-in-0001', '--idempotency-key', 'reply-key-01'], d)).toBe(0);
});

it('answers duplicate on a repeated idempotency key and refuses with no owner message', async () => {
  const { options } = fixture({ transports: { desktop: sentTransport } });
  await acceptOwner(options, 'key-in-0001');
  const d = deps(options);
  expect(await cmdFleetSendOwner(['--text', 'same answer', '--reply-to', 'key-in-0001', '--idempotency-key', 'reply-key-01'], d)).toBe(0);
  d.lines.length = 0;
  expect(await cmdFleetSendOwner(['--text', 'same answer', '--reply-to', 'key-in-0001', '--idempotency-key', 'reply-key-01'], d)).toBe(0);
  expect(d.lines.pop()).toBe('duplicate');
  // A fresh thread with nothing to answer refuses honestly — exit 1, never a send.
  const empty = fixture({ transports: { desktop: sentTransport } });
  const e = deps(empty.options);
  expect(await cmdFleetSendOwner(['--text', 'anyone there?', '--json'], e)).toBe(1);
  expect(JSON.parse(e.lines.pop()!).status).toBe('refused');
});

it('stays halted when the core says halted and prints the text verdict', async () => {
  const { options } = fixture({ halted: true, transports: { desktop: sentTransport } });
  await acceptOwner(options, 'key-in-0001');
  const d = deps(options);
  expect(await cmdFleetSendOwner(['--text', 'leader answer'], d)).toBe(1);
  expect(d.lines.pop()).toBe('halted: Adapters are halted.');
});

it('forwards the parsed reply to the injected send seam verbatim', async () => {
  const { options } = fixture();
  const seen: Array<{ input: OwnerReplyInput; options: OwnerThreadOptions }> = [];
  const send = async (input: OwnerReplyInput, opts: OwnerThreadOptions): Promise<OwnerThreadResult> => {
    seen.push({ input, options: opts });
    return { status: 'sent', idempotencyKey: 'reply-key-01' };
  };
  const d = deps(options);
  expect(await cmdFleetSendOwner(['--text', 'hi', '--reply-to', 'key-in-0001', '--idempotency-key', 'reply-key-01'], { ...d, send })).toBe(0);
  expect(seen).toHaveLength(1);
  expect(seen[0]!.input).toEqual({ text: 'hi', replyTo: 'key-in-0001', idempotencyKey: 'reply-key-01' });
  expect(seen[0]!.options).toBe(options);
});

it('refuses invalid input and unknown options as usage errors', async () => {
  const { options } = fixture();
  const d = deps(options);
  for (const args of [
    [], ['--json'], ['--text'], ['--text', '--json'], ['--text', ''],
    ['--bogus'], ['--text', 'hi', '--bogus'], ['--reply-to', 'key-in-0001'],
    ['--root', '/tmp', '--text', 'hi'], ['--runs-dir', '/tmp', '--text', 'hi'],
  ]) {
    d.errors.length = 0;
    expect(await cmdFleetSendOwner(args, d), JSON.stringify(args)).toBe(2);
    expect(d.errors.some(line => line.includes('Usage: ashlr fleet send-owner'))).toBe(true);
  }
});
