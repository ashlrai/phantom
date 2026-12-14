import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runSumsManifestCheck, selectChangedFiles } from '../scripts/verify-changed.mjs';

const DIGEST = 'a'.repeat(64);

describe('selectChangedFiles sums manifest coverage', () => {
  it('selects existing SHA256SUMS basenames at any depth and skips everything else', () => {
    const selection = selectChangedFiles(
      ['SHA256SUMS', 'capabilities/generated/SHA256SUMS', 'staging/x/SHA256SUMS', 'docs/SHA256SUMS.txt', 'fooSHA256SUMS', 'sha256sums', 'SHA256SUM', 'gone/SHA256SUMS', 'package.json'],
      ['SHA256SUMS', 'capabilities/generated/SHA256SUMS', 'staging/x/SHA256SUMS', 'docs/SHA256SUMS.txt', 'fooSHA256SUMS', 'sha256sums', 'SHA256SUM', 'package.json'],
    );
    expect(selection.sumsFiles).toEqual(['SHA256SUMS', 'capabilities/generated/SHA256SUMS', 'staging/x/SHA256SUMS']);
  });
});

describe('runSumsManifestCheck', () => {
  it('accepts text-mode, binary-mode, uppercase-digest, escaped and annotated records', () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-sums-'));
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      writeFileSync(join(root, 'ok.SHA256SUMS'), `${DIGEST}  file.txt\n${'b'.repeat(64)} *bin.dat\n${'C'.repeat(64)}  upper.txt\n`);
      // The staging manifests annotate pins: comments, blank separators and
      // filenames carrying parenthetical notes are not record-shaped lines
      // but the records among them still must parse.
      writeFileSync(join(root, 'annotated.SHA256SUMS'), `# pins\n\n${DIGEST}  dir/file.sh (= note)\n## trailing comment\n`);
      writeFileSync(join(root, 'escaped.SHA256SUMS'), `\\${DIGEST}  back\\\\slash.txt\n`);
      expect(runSumsManifestCheck(root, ['ok.SHA256SUMS', 'annotated.SHA256SUMS', 'escaped.SHA256SUMS'])).toBe(true);
    } finally {
      logs.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects malformed record lines, naming the file and line', () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-sums-'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      writeFileSync(join(root, 'bad.SHA256SUMS'), [
        'not-a-record line',
        'abc123  short.txt',
        `${'a'.repeat(63)}  narrow.txt`,
        `${'a'.repeat(65)}  wide.txt`,
        `${DIGEST}x file.txt`,
        `${DIGEST} file.txt`,
        `${DIGEST}x${' '.repeat(2)}mode.txt`,
        `${DIGEST}  `,
        'deadbeef  word.txt',
        `${DIGEST}  good.txt`,
      ].join('\n'));
      writeFileSync(join(root, 'ok.SHA256SUMS'), `${DIGEST}  fine.txt\n`);
      expect(runSumsManifestCheck(root, ['bad.SHA256SUMS', 'ok.SHA256SUMS'])).toBe(false);
      const reported = errors.mock.calls.map((call) => String(call[0]));
      // Nine malformed lines: the first eight name their line, the ninth
      // folds into the "more malformed" tail the .jsonl check uses.
      expect(reported.filter((line) => /^FAIL sums manifest check: bad\.SHA256SUMS:\d+:/.test(line)).length).toBe(8);
      expect(reported.some((line) => line.includes('bad.SHA256SUMS: 1 more malformed line'))).toBe(true);
      expect(reported.every((line) => !line.includes('ok.SHA256SUMS'))).toBe(true);
    } finally {
      errors.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails a manifest that carries no checksum records', () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-sums-'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      writeFileSync(join(root, 'empty.SHA256SUMS'), '');
      writeFileSync(join(root, 'notes.SHA256SUMS'), '# only comments\n\n## and blanks\n');
      expect(runSumsManifestCheck(root, ['empty.SHA256SUMS', 'notes.SHA256SUMS'])).toBe(false);
      const reported = errors.mock.calls.map((call) => String(call[0]));
      expect(reported.filter((line) => line.includes('carries no checksum records')).length).toBe(2);
    } finally {
      errors.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('returns false when a file cannot be read and passes an empty list', () => {
    const read = () => {
      throw new Error('EACCES: permission denied');
    };
    expect(runSumsManifestCheck('/repo', ['locked/SHA256SUMS'], read as never)).toBe(false);
    expect(runSumsManifestCheck('/repo', [], read as never)).toBe(true);
  });
});
