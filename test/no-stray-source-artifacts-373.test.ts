import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

function walk(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? walk(path) : entry.isFile() ? [path] : [];
  });
}

function trackedFiles(dirs: string[]): string[] {
  try {
    return execFileSync('git', ['ls-files', ...dirs], { cwd: process.cwd() })
      .toString()
      .split('\n')
      .filter(Boolean);
  } catch {
    return dirs.flatMap(dir => walk(join(process.cwd(), dir)));
  }
}

describe('source artifacts', () => {
  it('contains no tracked patch or editor backup files', () => {
    const files = trackedFiles(['src']);

    expect(files.length, 'source scan must include more than 100 files').toBeGreaterThan(100);
    const artifacts = files.filter((file) => /\.(patch|orig|rej|backup|bak)$/.test(file));
    expect(artifacts, `Stray source artifacts:\n${artifacts.join('\n')}`).toEqual([]);
  });

  it('contains no raw control bytes in source files', () => {
    // A literal NUL (or ESC, BEL, ETX…) inside a string makes git and
    // ripgrep treat the whole file as binary: diffs degrade to "Binary files
    // differ" and searches silently skip every symbol after the byte. Write
    // the byte as its \xHH escape instead — the runtime string is identical.
    const files = trackedFiles(['src', 'test'])
      .filter(file => /\.(?:[cm]?[jt]sx?)$/.test(file));

    expect(files.length, 'source scan must include more than 100 files').toBeGreaterThan(100);
    const offenders: string[] = [];
    for (const file of files) {
      const bytes = readFileSync(join(process.cwd(), file));
      for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i]!;
        if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
          const line = bytes.subarray(0, i).filter(x => x === 0x0a).length + 1;
          offenders.push(`${file}:${line} (0x${b.toString(16).padStart(2, '0')})`);
          break;
        }
      }
    }
    expect(offenders, `Raw control bytes in source:\n${offenders.join('\n')}`).toEqual([]);
  });
});
