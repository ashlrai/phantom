import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILD_INFO, pruneIncrementalDist } from '../scripts/ci-prune-incremental-dist.mjs';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'prune-incremental-'));
  roots.push(root);
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return root;
}

describe('ci-prune-incremental-dist', () => {
  it('keeps live compiler outputs of the recorded program and removes everything else', () => {
    const root = tree({
      'src/core/a.ts': 'export const a = 1;',
      'src/web-ui/model.ts': 'export const m = 1;',
      [BUILD_INFO]: JSON.stringify({ fileNames: ['../typescript/lib/lib.d.ts', '../../src/core/a.ts', '../../src/core/gone.ts', '../../src/web-ui/model.ts'] }),
      'dist/core/a.js': '', 'dist/core/a.js.map': '', 'dist/core/a.d.ts': '',
      'dist/core/gone.js': '', 'dist/core/gone.d.ts': '',
      'dist/web-ui/model.js': '',
      'dist/core/web/public/next/assets/app.js': '', 'dist/build-identity.json': '',
    });
    const { kept, removed } = pruneIncrementalDist(root);
    expect(kept).toBe(4);
    expect([...removed].sort()).toEqual(['dist/build-identity.json', 'dist/core/gone.d.ts', 'dist/core/gone.js', 'dist/core/web/public/next/assets/app.js']);
    expect(existsSync(join(root, 'dist/core/web'))).toBe(false);
    expect(existsSync(join(root, 'dist/web-ui/model.js'))).toBe(true);
  });

  it('clears dist and the build info when the build info is unusable, forcing a full build', () => {
    const root = tree({ [BUILD_INFO]: '{broken', 'dist/core/a.js': '' });
    expect(pruneIncrementalDist(root)).toEqual({ kept: 0, removed: null });
    expect(existsSync(join(root, 'dist'))).toBe(false);
    expect(existsSync(join(root, BUILD_INFO))).toBe(false);
  });
});
