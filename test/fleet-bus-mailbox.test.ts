/**
 * `ashlr fleet bus-mailbox` — the fleet spelling of `phm bus`, the legacy
 * durable per-recipient mailbox (`$ASHLR_HOME/bus-mailbox`). Both spellings
 * run the one `runBusMailboxCli` parse-and-dispatch over the same
 * `BusMailbox` core, so the surfaces can never disagree: same send/inbox/
 * ack grammar, same inbox filters, same JSON envelopes, same exit codes
 * (0 success, 1 operational error, 2 usage).
 *
 * Invariants:
 *   - registered under the fleet naming convention
 *   - --help/-h prints `Usage: ashlr fleet bus-mailbox` and exits 0 without
 *     touching the store
 *   - send → inbox → ack round-trips through the fleet spelling
 *   - inbox filters and --matched behave identically to `phm bus`
 *   - JSON output is byte-identical to the comms spelling's for the same reads
 *   - usage errors exit 2 under the `fleet bus-mailbox:` stderr prefix
 *   - the store resolves under the process home — a child `fleet
 *     bus-mailbox send` lands where `createBusMailbox(ASHLR_HOME)` reads
 *   - no --root/path/cwd retarget: a stray flag is a usage error
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cmdBus } from '../src/cli/bus.js';
import { cmdFleetBusMailbox } from '../src/cli/fleet-bus-mailbox.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { createBusMailbox, type BusMailbox } from '../src/core/fleet/bus-mailbox.js';

const repo = fileURLToPath(new URL('..', import.meta.url));
let home: string;
let time: number;
let bus: BusMailbox;
let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fleet-bus-mailbox-test-'));
  time = 1000;
  bus = createBusMailbox(home, () => time);
  stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
  stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); rmSync(home, { recursive: true, force: true }); });

async function invoke(args: string[], load: () => BusMailbox = () => bus) {
  stdout.mockClear(); stderr.mockClear();
  const code = await cmdFleetBusMailbox(args, { load });
  const lines = stdout.mock.calls.map((call: unknown[]) => String(call[0]));
  return { code, lines, error: stderr.mock.calls.map((call: unknown[]) => String(call[0])).join('\n') };
}
async function json(args: string[], load: () => BusMailbox = () => bus) {
  const result = await invoke([...args, '--json'], load);
  expect(result.lines).toHaveLength(1);
  expect(result.error).toBe('');
  return { ...result, value: JSON.parse(result.lines[0]!) };
}
/** Run the `phm bus` spelling capturing its own stdout — the parity oracle. */
async function phmBus(args: string[]): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(String(a[0])); });
  const code = await cmdBus(args, () => bus);
  spy.mockRestore();
  return { code, lines };
}
function child(args: string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', 'fleet', 'bus-mailbox', ...args], {
    cwd: repo, encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, HOME: home, USERPROFILE: home, ASHLR_HOME: join(home, '.ashlr'), NO_COLOR: '1' },
  });
}

describe('fleet bus-mailbox', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('bus-mailbox')).toEqual({
      module: './fleet-bus-mailbox.js', exportName: 'cmdFleetBusMailbox' });
  });

  it('prints fleet usage for --help/-h anywhere and exits 0 without touching the store', async () => {
    const untouched = (): BusMailbox => { throw new Error('store must not load for help'); };
    for (const args of [['--help'], ['-h'], ['inbox', '--help'], ['send', '-h']]) {
      stdout.mockClear();
      expect(await cmdFleetBusMailbox(args, { load: untouched })).toBe(0);
      expect(String(stdout.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet bus-mailbox');
    }
  });

  it('sends, lists and acknowledges mail through the fleet spelling', async () => {
    const sent = await json(['send', '--from', 'codex-cmp', '--to', 'fleet', '--body', '{"hello":"world"}', '--id', 'm-1']);
    expect(sent.code).toBe(0);
    expect(sent.value).toEqual({ ok: true, id: 'm-1', replayed: false });
    const page = await json(['inbox', '--to', 'fleet']);
    expect(page.value.ok).toBe(true);
    expect(page.value.messages).toHaveLength(1);
    expect(page.value.messages[0]).toMatchObject({ id: 'm-1', from: 'codex-cmp', to: 'fleet', body: { hello: 'world' } });
    // Reading never acknowledges.
    expect((await json(['inbox', '--to', 'fleet'])).value.messages).toHaveLength(1);
    const acked = await json(['ack', 'm-1', '--to', 'fleet']);
    expect(acked.value).toEqual({ ok: true, id: 'm-1', acknowledged: true, replayed: false });
    expect((await json(['inbox', '--to', 'fleet'])).value.messages).toHaveLength(0);
  });

  it('keeps send dedup and inbox reads byte-identical to the phm bus spelling', async () => {
    const fleetSent = await json(['send', '--from', 'codex-cmp', '--to', 'fleet', '--body', '{"n":1}', '--id', 'par-1']);
    expect(fleetSent.value).toEqual({ ok: true, id: 'par-1', replayed: false });
    const again = await json(['send', '--from', 'codex-cmp', '--to', 'fleet', '--body', '{"n":1}', '--id', 'par-1']);
    expect(again.value).toEqual({ ok: true, id: 'par-1', replayed: true });
    const fleetPage = await json(['inbox', '--to', 'fleet', '--matched']);
    const phmPage = await phmBus(['inbox', '--to', 'fleet', '--matched', '--json']);
    expect(fleetPage.lines[0]).toBe(phmPage.lines[0]);
    expect(fleetPage.value.matched).toBe(1);
  });

  it('keeps the whole inbox filter grammar — --from narrows the page', async () => {
    await json(['send', '--from', 'alpha', '--to', 'fleet', '--body', '{"k":"a"}', '--id', 'f-1']);
    await json(['send', '--from', 'beta', '--to', 'fleet', '--body', '{"k":"b"}', '--id', 'f-2']);
    const page = await json(['inbox', '--to', 'fleet', '--from', 'alpha', '--matched']);
    expect(page.value.messages.map((m: { id: string }) => m.id)).toEqual(['f-1']);
    expect(page.value.matched).toBe(1);
  });

  it('refuses a caller root — the store resolves under the process home only', async () => {
    const result = await invoke(['inbox', '--to', 'fleet', '--root', '/tmp/elsewhere']);
    expect(result.code).toBe(2);
    expect(result.error).toContain('fleet bus-mailbox:');
    expect(result.error).toContain('Unknown bus option');
  });

  it('reports usage errors at exit 2 under the fleet prefix, JSON errors as the shared envelope', async () => {
    const bad = await invoke(['bogus']);
    expect(bad.code).toBe(2);
    expect(bad.error).toContain('fleet bus-mailbox: Expected send, inbox or ack.');
    const badJson = await json(['bogus']);
    expect(badJson.code).toBe(2);
    expect(badJson.value).toMatchObject({ ok: false, error: { code: 'usage' } });
  });

  it('prints the same usage body as phm bus modulo the command name', async () => {
    const fleetHelp = await invoke(['--help']);
    const phmLines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { phmLines.push(String(a[0])); });
    await cmdBus(['--help'], () => bus);
    spy.mockRestore();
    const fleetUsage = String(fleetHelp.lines[0]);
    const phmUsage = phmLines[0]!;
    expect(fleetUsage.replace('ashlr fleet bus-mailbox', 'phm bus')).toBe(phmUsage);
  });

  it('round-trips through the real fleet dispatch and the process-home store', () => {
    const sent = child(['send', '--from', 'fleet-agent', '--to', 'codex-cmp', '--body', '{"via":"fleet"}', '--id', 'child-1', '--json']);
    expect(sent.status).toBe(0);
    expect(JSON.parse(sent.stdout)).toMatchObject({ ok: true, id: 'child-1' });
    const page = child(['inbox', '--to', 'codex-cmp', '--json']);
    expect(page.status).toBe(0);
    const body = JSON.parse(page.stdout);
    expect(body.messages.map((m: { id: string }) => m.id)).toContain('child-1');
    const acked = child(['ack', 'child-1', '--to', 'codex-cmp', '--json']);
    expect(acked.status).toBe(0);
    expect(JSON.parse(acked.stdout)).toMatchObject({ ok: true, id: 'child-1', acknowledged: true });
    const after = child(['inbox', '--to', 'codex-cmp', '--json']);
    expect(JSON.parse(after.stdout).messages.map((m: { id: string }) => m.id)).not.toContain('child-1');
  });
});
