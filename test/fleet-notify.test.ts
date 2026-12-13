/**
 * `ashlr fleet notify-rules` and `ashlr fleet notify-route` — the fleet-CLI
 * spellings of `phm notify rules` and `phm notify route <update.json>`, the
 * owner update-routing reads (`readCommsNotifyRules`/`readCommsNotifyRoute`,
 * the same projections the isolated fleet server's `fleet_notify_rules`/
 * `fleet_notify_route` and the native `ashlr_comms_notify_rules`/
 * `ashlr_comms_notify_route` tools serve through the one shared adapter).
 * Both spellings run the one core projection, so the surfaces can never
 * disagree: same `phantom.notify.rules.v1`/`phantom.notify.plan.v1` object
 * plus MCP metadata under --json, same human lines by default through the
 * shared `notifyRulesLines`/`notifyUpdatePlanLines` renderers `phm notify`
 * also uses, same bounded update-file read and the same supplied
 * availability scenario. The gap this closes: an agent composing an owner
 * update on `ashlr fleet` had to shell out to `phm notify` or reach for an
 * MCP server to learn which channel the update routes to.
 *
 * Hermetic: injected reads and crafted update fixtures under temp dirs —
 * never the real home, agent-network.toml, comms.toml or notify-rules.json.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleet } from '../src/cli/fleet-entry.js';
import { cmdFleetNotifyRules, type FleetNotifyRulesDeps } from '../src/cli/fleet-notify-rules.js';
import { cmdFleetNotifyRoute, type FleetNotifyRouteDeps } from '../src/cli/fleet-notify-route.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { emptyOwnerSettings } from '../src/core/comms/owner-channel.js';
import {
  type CommsNotifyRouteArgs, type CommsNotifyRouteResult, type CommsNotifyRulesResult,
} from '../src/core/comms/notify-mcp.js';
import {
  notifyRulesLines, notifyUpdatePlanLines, planUpdateDelivery, readNotifyRules,
} from '../src/core/comms/notify-rules.js';
import type { NotifyDeliveryPlan, NotifyRulesView, NotifyUpdate } from '../src/core/comms/notify-rules-schema.js';

const roots: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

/** A temp dir holding `comms/notify-rules.json` with the given rules override. */
function rulesDir(rules: Record<string, string>): string {
  const dir = tempDir('fleet-notify-rules-');
  mkdirSync(join(dir, 'comms'), { recursive: true });
  writeFileSync(join(dir, 'comms', 'notify-rules.json'), `${JSON.stringify({ version: 1, rules }, null, 2)}\n`);
  return dir;
}

/** An update.json file under a temp dir; `raw` writes the string verbatim. */
function updateFile(name: string, value: unknown): string {
  const path = join(tempDir('fleet-notify-update-'), name);
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
  return path;
}

const META = { schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none', generatedAt: '2026-12-12T00:00:00.000Z' } as const;

/** A real rules view under `configDir` wrapped in the MCP envelope metadata. */
function rulesResult(configDir?: string): CommsNotifyRulesResult {
  return { ...META, ...readNotifyRules(configDir === undefined ? {} : { configDir }) };
}

/** A real delivery plan under `configDir` wrapped in the MCP envelope metadata. */
function routeResult(
  update: NotifyUpdate,
  availability: CommsNotifyRouteArgs['availability'] = {},
  configDir?: string,
): CommsNotifyRouteResult {
  const dir = configDir ?? tempDir('fleet-notify-plan-');
  const plan: NotifyDeliveryPlan = planUpdateDelivery(update, {
    rules: readNotifyRules({ configDir: dir }),
    settings: emptyOwnerSettings(),
    availability,
  });
  return { ...META, ...plan };
}

interface Captured { code: number; out: string[]; err: string[] }

/** Narrow a rules result to its ok view — fixtures here are always the ok member. */
function rulesViewOf(result: CommsNotifyRulesResult): NotifyRulesView {
  if ('status' in result) throw new Error('fixture must be the ok rules view');
  return result;
}

/** Narrow a route result to its ok plan — the unavailable member's status is the literal 'unavailable'. */
function planOf(result: CommsNotifyRouteResult): NotifyDeliveryPlan {
  if (result.status === 'unavailable') throw new Error('fixture must be the ok delivery plan');
  return result;
}

async function rulesRun(args: string[], deps: FleetNotifyRulesDeps = {}): Promise<Captured> {
  const out: string[] = [], err: string[] = [];
  const code = await cmdFleetNotifyRules(args, {
    ...deps,
    output: (t: string) => out.push(t),
    error: (t: string) => err.push(t),
  });
  return { code, out, err };
}

async function routeRun(args: string[], deps: FleetNotifyRouteDeps = {}): Promise<Captured> {
  const out: string[] = [], err: string[] = [];
  const code = await cmdFleetNotifyRoute(args, {
    ...deps,
    output: (t: string) => out.push(t),
    error: (t: string) => err.push(t),
  });
  return { code, out, err };
}

afterEach(() => {
  vi.restoreAllMocks();
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});

describe('fleet notify-rules', () => {
  it('is registered under the fleet naming convention and resolves through the dispatcher', async () => {
    expect(resolveFleetSubcommand('notify-rules')).toEqual({
      module: './fleet-notify-rules.js', exportName: 'cmdFleetNotifyRules' });
    expect('notify-rules' in FLEET_SUBCOMMAND_LOADERS).toBe(true);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await cmdFleet(['notify-rules', '--help']);
    expect(code).toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Usage: ashlr fleet notify-rules'));
    log.mockRestore();
  });

  it('prints fleet usage for --help/-h anywhere and exits 0 without running the read', async () => {
    const spy = vi.fn(() => rulesResult());
    for (const args of [['--help'], ['-h'], ['--json', '--help']]) {
      const { code, out, err } = await rulesRun(args, { read: spy });
      expect(code).toBe(0);
      expect(out).toHaveLength(1);
      expect(out[0]).toContain('Usage: ashlr fleet notify-rules');
      expect(err).toHaveLength(0);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects every other token as usage — exit 2, usage on stderr', async () => {
    const spy = vi.fn(() => rulesResult());
    for (const args of [
      ['--bogus'], ['extra'], ['rules'], ['set'], ['--root', '/tmp'], ['--json', 'x'],
    ]) {
      const { code, out, err } = await rulesRun(args, { read: spy });
      expect(code, JSON.stringify(args)).toBe(2);
      expect(err.join('\n')).toContain('Usage: ashlr fleet notify-rules');
      expect(spy).not.toHaveBeenCalled();
      if (args.includes('--json')) {
        expect(out).toHaveLength(1);
        expect(JSON.parse(out[0]!).error.code).toBe('usage');
      } else {
        expect(out).toHaveLength(0);
      }
    }
    // Duplicate --json is also a usage error — and --json appears after the
    // offending token here, so the typed envelope still lands on stdout.
    const dup = await rulesRun(['--json', '--json'], { read: spy });
    expect(dup.code).toBe(2);
    expect(JSON.parse(dup.out[0]!).error.code).toBe('usage');
    expect(spy).not.toHaveBeenCalled();
  });

  it('answers a --json usage error with the typed command envelope on stdout', async () => {
    const { code, out, err } = await rulesRun(['--bogus', '--json']);
    expect(code).toBe(2);
    expect(err.join('\n')).toContain('Usage: ashlr fleet notify-rules');
    expect(out).toHaveLength(1);
    const body = JSON.parse(out[0]!);
    expect(body).toMatchObject({
      schemaVersion: 1, command: 'notify-rules', readOnly: true,
      error: { code: 'usage', fix: 'Run: phm fleet notify-rules --help' },
    });
    expect(typeof body.error.message).toBe('string');
    expect(body.error.message).toContain('Usage: ashlr fleet notify-rules');
  });

  it('prints the shared rules lines by default and the readCommsNotifyRules result under --json', async () => {
    const dir = rulesDir({ decision: 'email' });
    const result = rulesResult(dir);
    const human = await rulesRun([], { read: () => result });
    expect(human.code).toBe(0);
    expect(human.err).toHaveLength(0);
    // Byte-identical to the shared renderer `phm notify rules` prints.
    expect(human.out).toEqual(notifyRulesLines(rulesViewOf(result)));
    expect(human.out.join('\n')).toContain('Decisions and approvals → Email.');
    expect(human.out.join('\n')).toContain('(your rule)');
    const json = await rulesRun(['--json'], { read: () => result });
    expect(json.code).toBe(0);
    expect(json.out).toHaveLength(1);
    expect(JSON.parse(json.out[0]!)).toEqual(result);
    expect(JSON.parse(json.out[0]!)).toMatchObject({
      schema: 'phantom.notify.rules.v1', source: 'file',
      rules: expect.arrayContaining([
        expect.objectContaining({ type: 'decision', channel: 'email', isDefault: false }),
      ]),
    });
  });

  it('answers unavailable with exit 1 — never an invented ruleset', async () => {
    const unavailable: CommsNotifyRulesResult = { ...META, status: 'unavailable', reason: 'notify-rules-unreadable' };
    const human = await rulesRun([], { read: () => unavailable });
    expect(human.code).toBe(1);
    expect(human.out).toEqual(['unavailable: notify-rules-unreadable']);
    const json = await rulesRun(['--json'], { read: () => unavailable });
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out[0]!)).toMatchObject({ status: 'unavailable', reason: 'notify-rules-unreadable' });
  });
});

describe('fleet notify-route', () => {
  it('is registered under the fleet naming convention and resolves through the dispatcher', async () => {
    expect(resolveFleetSubcommand('notify-route')).toEqual({
      module: './fleet-notify-route.js', exportName: 'cmdFleetNotifyRoute' });
    expect('notify-route' in FLEET_SUBCOMMAND_LOADERS).toBe(true);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await cmdFleet(['notify-route', '--help']);
    expect(code).toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Usage: ashlr fleet notify-route'));
    log.mockRestore();
  });

  it('prints fleet usage for --help/-h anywhere and exits 0 without running the read', async () => {
    const spy = vi.fn(() => routeResult({ type: 'decision' }));
    const update = updateFile('u.json', { type: 'decision' });
    const { code, out, err } = await routeRun([update, '--json', '--help'], { plan: spy });
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('Usage: ashlr fleet notify-route');
    expect(err).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects bad argv as usage — exit 2, envelope under --json', async () => {
    const spy = vi.fn(() => routeResult({ type: 'decision' }));
    const update = updateFile('u.json', { type: 'decision' });
    for (const args of [
      [],                                                        // no update path
      [update, update],                                          // two paths
      ['--bogus', update],                                       // unknown flag
      [update, '--json', '--json'],                              // duplicate --json
      [update, '--available'],                                   // dangling flag
      [update, '--available', 'slack'],                          // channel outside NOTIFY_CHANNELS
      [update, '--available', 'imessage', '--unavailable', 'imessage'], // contradictory dup
      [update, '--available', 'imessage', '--available', 'imessage'],   // same-flag dup
      ['--frame', 'cli', update],                                // flag the verb does not read
    ]) {
      const { code, out, err } = await routeRun(args, { plan: spy });
      expect(code, JSON.stringify(args)).toBe(2);
      expect(err.join('\n')).toContain('Usage: ashlr fleet notify-route');
      expect(spy).not.toHaveBeenCalled();
      if (args.includes('--json')) {
        expect(out).toHaveLength(1);
        expect(JSON.parse(out[0]!).error.code).toBe('usage');
      } else {
        expect(out).toHaveLength(0);
      }
    }
    // --json after the offending token still lands the typed envelope.
    const dup = await routeRun([update, '--bogus', '--json'], { plan: spy });
    expect(dup.code).toBe(2);
    expect(JSON.parse(dup.out[0]!).error.code).toBe('usage');
    expect(spy).not.toHaveBeenCalled();
  });

  it('refuses missing, oversized, unparsable and non-object update files before the read', async () => {
    const spy = vi.fn(() => routeResult({ type: 'decision' }));
    const missing = join(tempDir('fleet-notify-missing-'), 'nope.json');
    for (const path of [
      missing,
      updateFile('bad.json', '{not json'),
      updateFile('array.json', [1, 2]),
      updateFile('big.json', { text: 'x'.repeat(70 * 1024) }),
    ]) {
      const { code, err } = await routeRun([path, '--json'], { plan: spy });
      expect(code, path).toBe(2);
      expect(err.join('\n')).toMatch(/Could not read a JSON update|larger than 64 KB|must be a JSON object/);
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it('refuses an update outside the plan.v1 input fields — the MCP argument rule', async () => {
    const spy = vi.fn(() => routeResult({ type: 'decision' }));
    for (const update of [
      { bogus: 1 },
      { type: 42 },
      { to: { channel: 'imessage' } },
      { to: { channel: 'imessage', id: 'x', extra: 1 } },
    ]) {
      const path = updateFile('u.json', update);
      const { code, err } = await routeRun([path, '--json'], { plan: spy });
      expect(code, JSON.stringify(update).slice(0, 80)).toBe(2);
      expect(err.join('\n')).toContain('phantom.notify.plan.v1 input object');
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it('plans the file update through the shared read and prints the shared lines', async () => {
    const dir = tempDir('fleet-notify-plan-');
    const update: NotifyUpdate = { id: 'u-1', type: 'decision', text: 'Ship the fix?' };
    const path = updateFile('update.json', update);
    const seen: CommsNotifyRouteArgs[] = [];
    const plan = vi.fn(async (input: CommsNotifyRouteArgs) => {
      seen.push(input);
      return routeResult(input.update, input.availability, dir);
    });
    const human = await routeRun([path, '--available', 'imessage'], { plan });
    expect(human.code).toBe(0);
    expect(plan).toHaveBeenCalledTimes(1);
    // The parsed argv becomes exactly the MCP argument shape.
    expect(seen).toEqual([{ update, availability: { imessage: 'available' } }]);
    const expected = routeResult(update, { imessage: 'available' }, dir);
    // Byte-identical to the shared renderer `phm notify route <file>` prints.
    expect(human.out).toEqual(notifyUpdatePlanLines(planOf(expected)));
    expect(human.out[0]).toContain('decision →');
    expect(human.out[0]).toContain('Nothing sent.');
    const json = await routeRun([path, '--unavailable', 'desktop', '--json'], { plan });
    expect(json.code).toBe(0);
    expect(seen[1]).toEqual({ update, availability: { desktop: 'unavailable' } });
    expect(JSON.parse(json.out[0]!)).toEqual(routeResult(update, { desktop: 'unavailable' }, dir));
    expect(JSON.parse(json.out[0]!)).toMatchObject({ schema: 'phantom.notify.plan.v1', sent: false, type: 'decision' });
  });

  it('answers unavailable with exit 1 — never an invented plan', async () => {
    const path = updateFile('u.json', { type: 'fyi' });
    const unavailable: CommsNotifyRouteResult = { ...META, status: 'unavailable', reason: 'notify-route-unreadable' };
    const plan = vi.fn(() => unavailable);
    const human = await routeRun([path], { plan });
    expect(human.code).toBe(1);
    expect(human.out).toEqual(['unavailable: notify-route-unreadable']);
    const json = await routeRun([path, '--json'], { plan });
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out[0]!)).toMatchObject({ status: 'unavailable', reason: 'notify-route-unreadable' });
  });
});

describe('fleet notify-* parity with `phm notify`', () => {
  it('prints the same rules lines and route lines through the shared renderers', async () => {
    const dir = rulesDir({ shipped: 'desktop' });
    // phm notify rules/route print notifyRulesLines/notifyUpdatePlanLines
    // over the same core reads — the fleet verbs render identically.
    const view = readNotifyRules({ configDir: dir });
    const fleetRules = rulesResult(dir);
    expect(notifyRulesLines(rulesViewOf(fleetRules))).toEqual(notifyRulesLines(view));
    expect(fleetRules).toMatchObject({ schema: 'phantom.notify.rules.v1', source: 'file' });

    const update: NotifyUpdate = { type: 'merged', text: 'PR landed' };
    const plan = planUpdateDelivery(update, {
      rules: view, settings: emptyOwnerSettings(), availability: {},
    });
    const fleetPlan = routeResult(update, {}, dir);
    expect(notifyUpdatePlanLines(planOf(fleetPlan))).toEqual(notifyUpdatePlanLines(plan));
    expect(fleetPlan).toMatchObject({ schema: 'phantom.notify.plan.v1', sent: false, rulesSource: 'file' });
  });
});
