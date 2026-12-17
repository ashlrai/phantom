/**
 * readPromptTexts — the prompt-body read behind dispatchd's `_size_hint`
 * prompt-file leg that `phm fleet unfed`, `lane-starve`, `launchable` and
 * `fleet autopilot` all share. These pin the public contract: which file
 * serves each envelope-less ready row, the empty/missing fallback to the
 * runs-root `<job>.prompt`, and that envelope-sized rows are never read.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readPromptTexts } from '../src/core/fleet/prompt-texts.js';

let root: string;
let prompts: string;

const row = (job: string, prompt: string, tier = 'work'): string =>
  [job, 'phantom', 'claude', tier, prompt].join('\t');

beforeEach(() => {
  // Canonical root: dispatchd compares realpath(prompt) to the LITERAL
  // queue/prompts prefix, so a symlinked tmpdir (macOS /var) would hide the
  // own-path leg these tests exercise.
  root = realpathSync(mkdtempSync(join(tmpdir(), 'phm-prompt-texts-')));
  prompts = join(root, 'queue', 'prompts');
  mkdirSync(prompts, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('readPromptTexts', () => {
  it('returns an empty map when there is no ready file', async () => {
    expect((await readPromptTexts(root, null, null)).size).toBe(0);
  });

  it('reads the canonical queue/prompts/<job>.md when the prompt cell points outside it', async () => {
    writeFileSync(join(prompts, 'RQ-A.md'), 'RQ-A (P1, size<=40): canonical body\n');
    const elsewhere = join(root, 'elsewhere.md');
    writeFileSync(elsewhere, 'not the body dispatchd reads');
    const texts = await readPromptTexts(root, row('RQ-A', elsewhere), null);
    expect(texts.get('RQ-A')).toBe('RQ-A (P1, size<=40): canonical body\n');
  });

  it("keeps the row's own prompt path when it resolves under queue/prompts", async () => {
    const custom = join(prompts, 'custom-name.md');
    writeFileSync(custom, 'custom body');
    writeFileSync(join(prompts, 'RQ-B.md'), 'canonical body');
    const texts = await readPromptTexts(root, row('RQ-B', custom), null);
    expect(texts.get('RQ-B')).toBe('custom body');
  });

  it('ignores an own path whose realpath leaves the literal prompts prefix (symlinked hop)', async () => {
    writeFileSync(join(prompts, 'RQ-C.md'), 'canonical body');
    const viaLink = join(prompts, 'linked.md');
    const texts = await readPromptTexts(root, row('RQ-C', viaLink), null, {
      read: async (path) => (path === viaLink ? 'symlinked body' : path === join(prompts, 'RQ-C.md') ? 'canonical body' : null),
      realpath: async () => join(root, 'outside', 'linked.md'),
    });
    expect(texts.get('RQ-C')).toBe('canonical body');
  });

  it('falls back to the runs-root <job>.prompt when the first read is missing or empty', async () => {
    writeFileSync(join(prompts, 'RQ-EMPTY.md'), '');
    writeFileSync(join(root, 'RQ-EMPTY.prompt'), 'fallback for empty');
    writeFileSync(join(root, 'RQ-MISSING.prompt'), 'fallback for missing');
    const ready = [row('RQ-EMPTY', '/nowhere/RQ-EMPTY.md'), row('RQ-MISSING', '/nowhere/RQ-MISSING.md')].join('\n');
    const texts = await readPromptTexts(root, ready, null);
    expect(texts.get('RQ-EMPTY')).toBe('fallback for empty');
    expect(texts.get('RQ-MISSING')).toBe('fallback for missing');
  });

  it('a not-yet-written own prompt under queue/prompts still wins the path check, then falls back', async () => {
    // Node's realpath rejects a missing file; the non-strict walk must still
    // see the prompts prefix (os.path.realpath semantics) so the canonical
    // <job>.md is NOT read in its place.
    writeFileSync(join(prompts, 'RQ-D.md'), 'canonical body that must not serve');
    writeFileSync(join(root, 'RQ-D.prompt'), 'runs-root fallback');
    const texts = await readPromptTexts(root, row('RQ-D', join(prompts, 'sub', 'not-yet.md')), null);
    expect(texts.get('RQ-D')).toBe('runs-root fallback');
  });

  it("answers '' (unbounded) when no file serves a body, and treats a directory as unreadable", async () => {
    mkdirSync(join(prompts, 'RQ-DIR.md'));
    const ready = [row('RQ-NONE', '/nowhere/x.md'), row('RQ-DIR', '/nowhere/y.md')].join('\n');
    const texts = await readPromptTexts(root, ready, null);
    expect(texts.get('RQ-NONE')).toBe('');
    expect(texts.get('RQ-DIR')).toBe('');
  });

  it('skips rows whose router-queue envelope already proves a size, and invalid rows', async () => {
    writeFileSync(join(prompts, 'RQ-ENV.md'), 'RQ-ENV (size<=10): body');
    writeFileSync(join(prompts, 'RQ-OPEN.md'), 'RQ-OPEN (size<=20): body');
    const routerQueue = '- READY RQ-ENV (P1, size<=10): envelope line\n';
    const ready = [
      row('RQ-ENV', '/nowhere/a.md'),
      row('RQ-OPEN', '/nowhere/b.md'),
      row('RQ-BADTIER', '/nowhere/c.md', 'enormous'),
      '# comment line',
      '',
    ].join('\n');
    const texts = await readPromptTexts(root, ready, routerQueue);
    expect([...texts.keys()]).toEqual(['RQ-OPEN']);
  });

  it('reads each job once even when it appears on several ready rows', async () => {
    const reads: string[] = [];
    const ready = [row('RQ-DUP', '/nowhere/1.md'), row('RQ-DUP', '/nowhere/2.md')].join('\n');
    const texts = await readPromptTexts(root, ready, null, {
      read: async (path) => { reads.push(path); return 'body'; },
    });
    expect(texts.get('RQ-DUP')).toBe('body');
    expect(reads).toEqual([join(prompts, 'RQ-DUP.md')]);
  });
});
