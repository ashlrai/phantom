/**
 * `phm pages` CLI contract (src/cli/pages.ts): verbs, exit codes, the
 * --json envelopes and the publish→list round trip a user sees. The store
 * itself (slug grammar, rendering, bounded reads) is pinned by
 * test/cos-pages.test.ts; this file pins the command surface on top of it.
 *
 * HOME/ASHLR_HOME are relocated per test; nothing touches the real home.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cmdPages } from '../src/cli/pages.js';

let home: string;
let prevHome: string | undefined;
let prevAshlrHome: string | undefined;
let out: string;
let err: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cli-pages-'));
  prevHome = process.env.HOME;
  prevAshlrHome = process.env.ASHLR_HOME;
  process.env.HOME = home;
  process.env.ASHLR_HOME = join(home, '.ashlr');
  out = '';
  err = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => { out += String(chunk); return true; });
  vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { out += `${parts.join(' ')}\n`; });
  vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { err += `${parts.join(' ')}\n`; });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevAshlrHome === undefined) delete process.env.ASHLR_HOME;
  else process.env.ASHLR_HOME = prevAshlrHome;
  rmSync(home, { recursive: true, force: true });
});

function source(name: string, body: string): string {
  const path = join(home, name);
  writeFileSync(path, body);
  return path;
}

async function json(...args: string[]): Promise<{ code: number; body: Record<string, unknown> }> {
  out = '';
  const code = await cmdPages(args);
  return { code, body: JSON.parse(out) as Record<string, unknown> };
}

describe('phm pages publish', () => {
  it('publishes a Markdown report and answers with the dashboard routes', async () => {
    const file = source('weekly.md', '# Weekly report\n\nAll green this week.\n');
    const { code, body } = await json('publish', file, '--json');
    expect(code).toBe(0);
    expect(body).toMatchObject({
      schemaVersion: 1,
      published: true,
      slug: 'weekly',
      title: 'Weekly report',
      route: '/pages/weekly',
      apiPath: '/api/pages/weekly',
      consolePath: '/next/#/pages/weekly',
    });
    expect(body.file).toBe(join(home, '.ashlr', 'pages', 'weekly.json'));
    expect(typeof body.publishedAt).toBe('string');
    expect(body.bytes).toBeGreaterThan(0);
  });

  it('honours --slug and --title, normalising the slug', async () => {
    const file = source('r.md', '# Ignored heading\n\nbody\n');
    const { code, body } = await json('publish', file, '--slug', 'Q4 Review!', '--title', 'Quarter four', '--json');
    expect(code).toBe(0);
    expect(body).toMatchObject({ slug: 'q4-review', title: 'Quarter four', route: '/pages/q4-review' });
  });

  it('refuses a value flag followed by another option instead of using the option as the value', async () => {
    // Regression: `--slug --json` used to publish /pages/json in text mode.
    const file = source('r.md', '# Report\n');
    const { code, body } = await json('publish', file, '--slug', '--json');
    expect(code).toBe(2);
    expect(body).toMatchObject({ schemaVersion: 1, error: { code: 'invalid-usage' } });
    expect((await json('list', '--json')).body).toMatchObject({ count: 0, pages: [] });

    const titled = await json('publish', file, '--title', '--json');
    expect(titled.code).toBe(2);
    expect(titled.body).toMatchObject({ error: { code: 'invalid-usage' } });
  });

  it('answers invalid-usage (exit 2) for a missing file, two files, a repeated flag or an unknown flag', async () => {
    const a = source('a.md', '# A\n');
    const b = source('b.md', '# B\n');
    for (const args of [
      ['publish', '--json'],
      ['publish', a, b, '--json'],
      ['publish', a, '--title', 'x', '--title', 'y', '--json'],
      ['publish', a, '--json', '--json'],
      ['publish', a, '--bogus', '--json'],
    ]) {
      const { code, body } = await json(...args);
      expect(code, args.join(' ')).toBe(2);
      expect(body).toEqual({
        schemaVersion: 1,
        error: { code: 'invalid-usage' },
        usage: expect.stringContaining('phm pages publish') as unknown,
      });
    }
  });

  it('reports store refusals as published:false with the reason code, exit 2 for bad input', async () => {
    const missing = await json('publish', join(home, 'nope.md'), '--json');
    expect(missing.code).toBe(2);
    expect(missing.body).toMatchObject({ schemaVersion: 1, published: false, error: { code: 'source-not-found' } });

    const notObject = await json('publish', source('a.json', '[]'), '--json');
    expect(notObject.code).toBe(2);
    expect(notObject.body).toMatchObject({ published: false, error: { code: 'invalid-json' } });
  });

  it('prints the stored path and console route in text mode, errors to stderr', async () => {
    const file = source('notes.md', '# Notes\n');
    expect(await cmdPages(['publish', file])).toBe(0);
    expect(out).toContain('Published Notes at /pages/notes');
    expect(out).toContain('/next/#/pages/notes');

    out = '';
    expect(await cmdPages(['publish', join(home, 'gone.md')])).toBe(2);
    expect(out).toBe('');
    expect(err).toContain('error: ');
  });
});

describe('phm pages list', () => {
  it('starts empty and lists every published page, a re-publish replacing its slug', async () => {
    expect((await json('list', '--json')).body).toEqual({ schemaVersion: 1, count: 0, pages: [] });

    await json('publish', source('one.md', '# One\n'), '--json');
    await json('publish', source('two.md', '# Two\n'), '--json');
    await json('publish', source('one-v2.md', '# One again\n'), '--slug', 'one', '--json');

    const { code, body } = await json('list', '--json');
    expect(code).toBe(0);
    expect(body.count).toBe(2);
    const pages = body.pages as Array<{ slug: string; title: string }>;
    expect(pages.map(p => p.slug).sort()).toEqual(['one', 'two']);
    expect(pages.find(p => p.slug === 'one')?.title).toBe('One again');
  });

  it('prints a hint when empty and a count line otherwise', async () => {
    expect(await cmdPages(['list'])).toBe(0);
    expect(out).toContain('No pages published yet');

    await json('publish', source('x.md', '# X\n'), '--json');
    out = '';
    expect(await cmdPages(['list'])).toBe(0);
    expect(out).toContain('/pages/x');
    expect(out).toContain('1 page');
  });

  it('refuses arguments it does not take', async () => {
    const { code, body } = await json('list', 'extra', '--json');
    expect(code).toBe(2);
    expect(body).toMatchObject({ error: { code: 'invalid-usage' } });
  });
});

describe('phm pages dispatch', () => {
  it('prints help: exit 0 when asked, exit 2 when the verb is missing', async () => {
    expect(await cmdPages(['help'])).toBe(0);
    expect(out).toContain('Usage: phm pages publish');
    expect(await cmdPages(['publish', '--help'])).toBe(0);
    out = '';
    expect(await cmdPages([])).toBe(2);
    expect(out).toContain('Usage: phm pages publish');
  });

  it('answers an unknown verb with the invalid-usage envelope', async () => {
    const { code, body } = await json('bogus', '--json');
    expect(code).toBe(2);
    expect(body).toMatchObject({ schemaVersion: 1, error: { code: 'invalid-usage' } });
  });
});
