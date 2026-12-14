import { describe, expect, it, vi } from 'vitest';
import { BUS_CLIS } from '../src/core/agents/bus-identity.js';
import { busCliAdapterLines, listBusCliAdapters } from '../src/core/agents/bus-cli-adapters.js';
import { cmdFleetBusAdapters } from '../src/cli/fleet-bus-adapters.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';

const log = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const err = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);
const lastOut = (spy: ReturnType<typeof log>) => String(spy.mock.calls.at(-1)?.[0]);

describe('fleet bus-adapters', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('bus-adapters')).toEqual({ module: './fleet-bus-adapters.js', exportName: 'cmdFleetBusAdapters' });
  });

  it('prints the adapter roster verbatim under --json', async () => {
    const out = log(); err();
    expect(await cmdFleetBusAdapters(['--json'])).toBe(0);
    expect(lastOut(out)).toBe(JSON.stringify({ adapters: listBusCliAdapters() }));
    const parsed = JSON.parse(lastOut(out));
    expect(parsed.adapters.map((a: { cli: string }) => a.cli)).toEqual([...BUS_CLIS]);
    for (const adapter of parsed.adapters) {
      expect(adapter.displayName).toBeTruthy();
      expect(adapter.providers.length).toBeGreaterThan(0);
      expect(Array.isArray(adapter.envMarkers)).toBe(true);
    }
  });

  it('prints the shared adapter lines without --json', async () => {
    const out = log(); err();
    expect(await cmdFleetBusAdapters([])).toBe(0);
    expect(lastOut(out)).toBe(busCliAdapterLines(listBusCliAdapters()).join('\n'));
    expect(lastOut(out)).toContain('providers=');
    expect(lastOut(out)).toContain('engine=');
  });

  it('agrees with the agents bus adapters spelling on both renderings', async () => {
    const agentsJson: string[] = [], agentsText: string[] = [];
    const agentsErr: string[] = [];
    expect(await runAgentsBusUnified(['adapters', '--json'], (s) => agentsJson.push(s), (s) => agentsErr.push(s))).toBe(0);
    expect(await runAgentsBusUnified(['adapters'], (s) => agentsText.push(s), (s) => agentsErr.push(s))).toBe(0);
    const out = log(); err();
    expect(await cmdFleetBusAdapters(['--json'])).toBe(0);
    expect(lastOut(out)).toBe(agentsJson.join('\n'));
    out.mockClear();
    expect(await cmdFleetBusAdapters([])).toBe(0);
    expect(lastOut(out)).toBe(agentsText.join('\n'));
  });

  it('answers --help and -h with usage at exit 0 and refuses every other argument', async () => {
    for (const flag of ['--help', '-h']) {
      const out = log(); const error = err();
      expect(await cmdFleetBusAdapters([flag])).toBe(0);
      expect(lastOut(out)).toContain('Usage: ashlr fleet bus-adapters');
      expect(error).not.toHaveBeenCalled();
      vi.restoreAllMocks();
    }
    for (const args of [['--json', '--json'], ['--root', '/tmp/x'], ['--frame', 'claude'], ['bogus'], ['--json', 'extra'], ['adapters']]) {
      const out = log(); const error = err();
      expect(await cmdFleetBusAdapters(args)).toBe(2);
      expect(out).not.toHaveBeenCalled();
      expect(String(error.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet bus-adapters');
      vi.restoreAllMocks();
    }
  });
});
