/**
 * Gemini CLI target: writable through the shared JSON registry path.
 * Hermetic temp files, no vendor CLI.
 * Config format source: google-gemini/gemini-cli docs/tools/mcp-server.md
 * (`mcpServers` object in ~/.gemini/settings.json).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  ALL_EDITOR_TARGETS,
  detectEditors,
  inspectEditorWiring,
  wireEditor,
} from '../src/core/integrations/editors.js';
import { cmdWire } from '../src/cli/wire.js';

const roots: string[] = [];
function root(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashlr-wire-gemini-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('gemini status', () => {
  it('documents Gemini as a wire target in wire help', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdWire(['--help'])).toBe(0);
    const help = log.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(help).toContain('wire [claude|codex|cursor|gemini|all]');
    expect(help).toContain('wire status [claude|codex|cursor|gemini|all]');
    expect(help).not.toContain('status-only gemini');
  });

  it('is listed in all targets', () => {
    expect(ALL_EDITOR_TARGETS).toContain('gemini');
  });

  it('reports wired with the expected entry and ignores unrelated settings', () => {
    const dir = root();
    const file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({
      theme: 'x',
      mcpServers: { 'ashlr-hub': { command: 'ashlr', args: ['mcp'] }, other: { command: 'y' } },
    }));
    expect(inspectEditorWiring('gemini', { configPath: file, home: dir, pathEnv: '' }))
      .toMatchObject({ target: 'gemini', configFound: true, wired: true, matchesExpected: true });
  });

  it('reports not wired and differing entries', () => {
    const dir = root();
    const file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { other: { command: 'y' } } }));
    expect(inspectEditorWiring('gemini', { configPath: file, home: dir, pathEnv: '' }))
      .toMatchObject({ configFound: true, wired: false });
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { 'ashlr-hub': { command: 'z', args: [] } } }));
    expect(inspectEditorWiring('gemini', { configPath: file, home: dir, pathEnv: '' }))
      .toMatchObject({ wired: true, matchesExpected: false });
  });

  it('defaults to a missing config without creating anything', () => {
    const dir = root();
    const status = inspectEditorWiring('gemini', { home: dir, pathEnv: '' });
    expect(status.configPath.endsWith(path.join('.gemini', 'settings.json'))).toBe(true);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('detects ~/.gemini for both status and the writing path', () => {
    const dir = root();
    fs.mkdirSync(path.join(dir, '.gemini'));
    expect(detectEditors({ home: dir, pathEnv: '' })).toContain('gemini');
    expect(detectEditors({ home: dir, pathEnv: '', includeStatusOnly: true })).toContain('gemini');
    expect(inspectEditorWiring('gemini', { home: dir, pathEnv: '' }).detected).toBe(true);
  });
});

describe('gemini write', () => {
  it('merges the gateway entry and preserves unrelated settings and servers', async () => {
    const dir = root();
    const file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({
      theme: 'dark',
      mcpServers: { other: { command: 'y', args: ['--flag'] } },
    }));
    const res = await wireEditor('gemini', { configPath: file });
    expect(res.ok).toBe(true);
    const written = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      theme?: string;
      mcpServers: Record<string, { command: string; args?: string[] }>;
    };
    expect(written.theme).toBe('dark');
    expect(written.mcpServers['other']).toEqual({ command: 'y', args: ['--flag'] });
    expect(written.mcpServers['ashlr-hub']).toEqual({ command: 'ashlr', args: ['mcp'] });
    // Backup-first: the pre-write bytes are preserved next to the config.
    const bak = `${file}.bak`;
    expect(fs.existsSync(bak)).toBe(true);
    expect(JSON.parse(fs.readFileSync(bak, 'utf8'))).toEqual({
      theme: 'dark',
      mcpServers: { other: { command: 'y', args: ['--flag'] } },
    });
    expect(inspectEditorWiring('gemini', { configPath: file, home: dir, pathEnv: '' }))
      .toMatchObject({ wired: true, matchesExpected: true });
  });

  it('is idempotent and creates the config when absent', async () => {
    const dir = root();
    const file = path.join(dir, 'settings.json');
    const first = await wireEditor('gemini', { configPath: file });
    expect(first.ok).toBe(true);
    const bytes = fs.readFileSync(file, 'utf8');
    const second = await wireEditor('gemini', { configPath: file });
    expect(second.ok).toBe(true);
    expect(second.detail).toMatch(/already wired/);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
  });

  it('refuses to overwrite a different ashlr-hub entry or invalid JSON', async () => {
    const dir = root();
    const conflict = path.join(dir, 'conflict.json');
    fs.writeFileSync(conflict, JSON.stringify({
      mcpServers: { 'ashlr-hub': { command: 'other', args: [] } },
    }));
    const refused = await wireEditor('gemini', { configPath: conflict });
    expect(refused.ok).toBe(false);
    expect(refused.detail).toMatch(/different gemini configuration/);
    expect(JSON.parse(fs.readFileSync(conflict, 'utf8'))).toEqual({
      mcpServers: { 'ashlr-hub': { command: 'other', args: [] } },
    });

    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '{not json');
    const invalid = await wireEditor('gemini', { configPath: bad });
    expect(invalid.ok).toBe(false);
    expect(invalid.detail).toMatch(/refusing to write/);
    expect(fs.readFileSync(bad, 'utf8')).toBe('{not json');
  });

  it('wire gemini exits 0 and wire status gemini --json reports the write', async () => {
    const dir = root();
    const file = path.join(dir, 'settings.json');
    let out = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((c: string | Uint8Array) => { out += String(c); return true; });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdWire(['gemini', '--config', file, '--json'])).toBe(0);
    const wired = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      mcpServers: Record<string, { command: string; args?: string[] }>;
    };
    expect(wired.mcpServers['ashlr-hub']).toEqual({ command: 'ashlr', args: ['mcp'] });

    out = '';
    expect(await cmdWire(['status', 'gemini', '--config', file, '--json'])).toBe(0);
    const parsed = JSON.parse(out) as { clients: Array<Record<string, unknown>> };
    expect(parsed.clients[0]).toMatchObject({ target: 'gemini', wired: true, matchesExpected: true });
  });
});
