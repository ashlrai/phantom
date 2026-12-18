/**
 * registerNativeToolPreparation: entry-point setup that handlers need runs
 * before the first handler, and only there. tools/list and refused calls must
 * not pay for it, which is what keeps it off MCP gateway startup.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Native = typeof import('../src/core/mcp-native.js');

describe('native tool preparation', { timeout: 60_000 }, () => {
  let native: Native;
  let order: string[];

  beforeEach(async () => {
    vi.resetModules();
    native = await import('../src/core/mcp-native.js');
    order = [];
    native.registerNativeTools([{
      name: 'test_preparation_probe',
      description: 'Records when its handler runs.',
      inputSchema: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'] },
      safety: 'read',
      handler: async args => { order.push(`handler:${String(args.label)}`); return { ok: true }; },
    }]);
  }, 120_000);

  it('does not run for tools/list, unknown tools or invalid arguments', async () => {
    native.registerNativeToolPreparation(async () => { order.push('prepare'); });
    expect(native.listNativeTools().some(tool => tool.name === 'test_preparation_probe')).toBe(true);
    expect(native.nativeToolDefs().length).toBeGreaterThan(0);
    expect((await native.callNativeTool('test_no_such_tool', {})).isError).toBe(true);
    expect((await native.callNativeTool('test_preparation_probe', {})).isError).toBe(true);
    expect(order).toEqual([]);
  });

  it('runs once, before the first handler, even when first calls overlap', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const prepare = async (): Promise<void> => { order.push('prepare:start'); await gate; order.push('prepare:done'); };
    native.registerNativeToolPreparation(prepare);
    native.registerNativeToolPreparation(prepare);

    const first = native.callNativeTool('test_preparation_probe', { label: 'a' });
    const second = native.callNativeTool('test_preparation_probe', { label: 'b' });
    await vi.waitFor(() => expect(order).toEqual(['prepare:start']));
    release();
    expect((await first).isError).toBeFalsy();
    expect((await second).isError).toBeFalsy();
    expect((await native.callNativeTool('test_preparation_probe', { label: 'c' })).isError).toBeFalsy();

    expect(order.slice(0, 2)).toEqual(['prepare:start', 'prepare:done']);
    expect(order.slice(2).sort()).toEqual(['handler:a', 'handler:b', 'handler:c']);
  });

  it('answers the call when a preparation fails, and does not retry it', async () => {
    let attempts = 0;
    native.registerNativeToolPreparation(async () => { attempts += 1; throw new Error('setup unavailable'); });
    for (const label of ['a', 'b']) {
      const result = await native.callNativeTool('test_preparation_probe', { label });
      expect(result.isError).toBeFalsy();
      expect(JSON.parse(result.content[0]!.text)).toEqual({ ok: true });
    }
    expect(attempts).toBe(1);
    expect(order).toEqual(['handler:a', 'handler:b']);
  });

  it('skips scoped preparations for unrelated tools and runs them once for matching tools', async () => {
    let attempts = 0;
    native.registerNativeTools([{
      name: 'test_preparation_other',
      description: 'Another tool that should not trigger scoped setup.',
      inputSchema: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'] },
      safety: 'read',
      handler: async args => { order.push(`other:${String(args.label)}`); return { ok: true }; },
    }]);
    native.registerNativeToolPreparation(
      async () => { attempts += 1; order.push('scoped'); },
      toolName => toolName === 'test_preparation_probe',
    );
    expect((await native.callNativeTool('test_preparation_other', { label: 'x' })).isError).toBeFalsy();
    expect(attempts).toBe(0);
    expect((await native.callNativeTool('test_preparation_probe', { label: 'y' })).isError).toBeFalsy();
    expect((await native.callNativeTool('test_preparation_probe', { label: 'z' })).isError).toBeFalsy();
    expect(attempts).toBe(1);
    expect(order).toEqual(['other:x', 'scoped', 'handler:y', 'handler:z']);
  });
});
