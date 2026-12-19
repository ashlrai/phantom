/**
 * Actionable failures for backlog, best-of-n, invent, loop, plugins, recovery,
 * failures and eval swe-bench. Each message says what happened and names the
 * command that fixes it. Hermetic: HOME is a temp dir and nothing touches the
 * network or a real repository.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const saved = { HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'] };
let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phm-errmsg-misc-'));
  process.env['HOME'] = tmp;
  process.env['USERPROFILE'] = tmp;
  vi.resetModules();
});

afterEach(() => {
  for (const k of ['HOME', 'USERPROFILE'] as const) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function capture(run: () => Promise<number>): Promise<{ code: number; text: string }> {
  const chunks: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...v: unknown[]) => { chunks.push(v.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...v: unknown[]) => { chunks.push(v.map(String).join(' ')); });
  vi.spyOn(process.stderr, 'write').mockImplementation((c: string | Uint8Array) => { chunks.push(String(c)); return true; });
  vi.spyOn(process.stdout, 'write').mockImplementation((c: string | Uint8Array) => { chunks.push(String(c)); return true; });
  const code = await run();
  return { code, text: chunks.join('\n') };
}

describe('actionable errors', () => {
  it('backlog --repo without a path shows an example', async () => {
    const { cmdBacklog } = await import('../src/cli/backlog.js');
    const r = await capture(() => cmdBacklog(['--repo', '--json']));
    expect(r.code).toBe(2);
    expect(r.text).toContain('--repo requires a path argument');
    expect(r.text).toContain('`phm backlog --repo ');
  });

  it('best-of-n -n names a valid call', async () => {
    const { cmdBestOfN } = await import('../src/cli/best-of-n.js');
    const r = await capture(() => cmdBestOfN(['-n', '0', 'W1']));
    expect(r.code).toBe(2);
    expect(r.text).toContain('-n/--n requires a positive integer');
    expect(r.text).toContain('`phm best-of-n -n 3 <work-item-id>`');
  });

  it('best-of-n unknown work item points at the backlog', async () => {
    const { cmdBestOfN } = await import('../src/cli/best-of-n.js');
    const r = await capture(() => cmdBestOfN(['no-such-item']));
    expect(r.code).toBe(2);
    expect(r.text).toContain("work item 'no-such-item' not found");
    expect(r.text).toContain('`phm backlog`');
  });

  it('invent with a missing repo says how to pass one', async () => {
    const { cmdInvent } = await import('../src/cli/invent.js');
    const missing = path.join(tmp, 'nope', 'repo');
    const r = await capture(() => cmdInvent([missing]));
    expect(r.code).toBe(1);
    expect(r.text).toContain('repo not found');
    expect(r.text).toContain('`phm invent <path>`');
  });

  it('loop --goal without an id points at goal help', async () => {
    const { cmdLoop } = await import('../src/cli/loop.js');
    const r = await capture(() => cmdLoop(['--goal']));
    expect(r.code).toBe(2);
    expect(r.text).toContain('`phm goal --help`');
    expect(r.text).toContain('`phm loop --goal <id>`');
  });

  it('plugins info for an unknown plugin lists plugins and offers init', async () => {
    const { cmdPlugins } = await import('../src/cli/plugins.js');
    const r = await capture(() => cmdPlugins(['info', 'ghost']));
    expect(r.code).toBe(1);
    expect(r.text).toContain('plugin not found');
    expect(r.text).toContain('`phm plugins list --all`');
    expect(r.text).toContain('`phm plugins init ghost`');
  });

  it('recovery names where to find an effect id', async () => {
    const { cmdRecovery } = await import('../src/cli/recovery.js');
    const short = await capture(() => cmdRecovery(['inspect', 'abc']));
    expect(short.code).toBe(2);
    expect(short.text).toContain('`phm recovery list`');
    const unknown = await capture(() => cmdRecovery(['bogus']));
    expect(unknown.code).toBe(2);
    expect(unknown.text).toContain('list, inspect, attest or abandon');
    const absent = await capture(() => cmdRecovery(['inspect', 'a'.repeat(64)]));
    expect([1]).toContain(absent.code);
    expect(absent.text).toMatch(/`phm recovery list`|`phm doctor`/);
  });

  it('failures outside a Phantom checkout says where to run it', async () => {
    const { cmdFailures } = await import('../src/cli/failures.js');
    const r = await capture(() => cmdFailures(['scan'], { root: tmp }));
    expect(r.code).toBe(2);
    expect(r.text).toContain('not found; run from a Phantom checkout');
    expect(r.text).toContain('`cd` into your Phantom clone');
  });

  it('eval swe-bench missing dataset and baseline files name the flag to fix', async () => {
    const { cmdSweBench } = await import('../src/cli/eval-swe-bench.js');
    const noData = await capture(() => cmdSweBench(['--dataset', path.join(tmp, 'x.jsonl')]));
    expect(noData.code).toBe(1);
    expect(noData.text).toContain('dataset not found');
    expect(noData.text).toContain('`--dataset <path>`');
    const noBase = await capture(() => cmdSweBench(['--baseline', path.join(tmp, 'b.json')]));
    expect(noBase.code).toBe(1);
    expect(noBase.text).toContain('baseline not found');
    expect(noBase.text).toContain('`--baseline <path>`');
  });
});
