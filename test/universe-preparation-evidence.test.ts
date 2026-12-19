import { afterEach, describe, expect, it, vi } from 'vitest';
import { parsePreparationEvidenceOptions, preparationEvidenceFailure } from '../src/cli/universe-preparation-evidence.js';

const DIGEST = 'a'.repeat(64);
const calibrate = (...extra: string[]) => ['u1', '--root', '/tmp/evidence', '--capture', 'c1', '--capture', 'c2', '--capture', 'c3',
  '--expected-source-digest', DIGEST, ...extra];
const compare = (...extra: string[]) => ['u1', '--root', '/tmp/evidence', '--capture', 'c1', '--calibration', '/tmp/cal.json', ...extra];

describe('parsePreparationEvidenceOptions', () => {
  it('parses a calibrate invocation: three captures and an expected source digest', () => {
    expect(parsePreparationEvidenceOptions(calibrate('--json'), 'calibrate')).toEqual({
      universeId: 'u1', root: '/tmp/evidence', captures: ['c1', 'c2', 'c3'], sourceDigest: DIGEST, calibration: undefined, json: true,
    });
  });
  it('parses a compare invocation: one capture and a calibration path', () => {
    expect(parsePreparationEvidenceOptions(compare(), 'compare')).toEqual({
      universeId: 'u1', root: '/tmp/evidence', captures: ['c1'], sourceDigest: undefined, calibration: '/tmp/cal.json', json: false,
    });
  });
  it('refuses flags that belong to the other mode', () => {
    expect(() => parsePreparationEvidenceOptions(compare(), 'calibrate')).toThrow();
    expect(() => parsePreparationEvidenceOptions(calibrate(), 'compare')).toThrow();
  });
  it('requires the exact capture count, root and mode flag', () => {
    expect(() => parsePreparationEvidenceOptions(['u1', '--root', '/r', '--capture', 'a', '--calibration', '/c'], 'calibrate')).toThrow();
    expect(() => parsePreparationEvidenceOptions(compare('--capture', 'c2'), 'compare')).toThrow();
    expect(() => parsePreparationEvidenceOptions(['u1', '--capture', 'c1', '--calibration', '/c'], 'compare')).toThrow();
    expect(() => parsePreparationEvidenceOptions(['u1', '--root', '/r', '--capture', 'c1'], 'compare')).toThrow();
    expect(() => parsePreparationEvidenceOptions([], 'compare')).toThrow();
  });
  it('rejects bad universe and capture ids, and duplicate captures', () => {
    for (const bad of ['', 'U1', '-u', 'a b', 'a/b', 'x'.repeat(65)]) {
      expect(() => parsePreparationEvidenceOptions([bad, ...compare().slice(1)], 'compare'), bad).toThrow();
    }
    expect(() => parsePreparationEvidenceOptions(compare('--capture', 'c1'), 'compare')).toThrow();
    expect(() => parsePreparationEvidenceOptions(calibrate().map(a => a === 'c2' ? 'c1' : a), 'calibrate')).toThrow();
    expect(parsePreparationEvidenceOptions(['x'.repeat(64), ...compare().slice(1)], 'compare').universeId).toHaveLength(64);
  });
  it('rejects relative, non-canonical and control-character paths', () => {
    for (const root of ['relative/dir', './x', '/tmp/a/../b', '/tmp/a\nb', '']) {
      const args = compare();
      args[2] = root;
      expect(() => parsePreparationEvidenceOptions(args, 'compare'), JSON.stringify(root)).toThrow();
    }
  });
  it('rejects malformed digests', () => {
    for (const digest of ['', 'A'.repeat(64), 'a'.repeat(63), 'g'.repeat(64)]) {
      expect(() => parsePreparationEvidenceOptions(calibrate().map(a => a === DIGEST ? digest : a), 'calibrate'), digest).toThrow();
    }
  });
  it('rejects repeated singleton flags, unknown flags and a flag missing its value', () => {
    expect(() => parsePreparationEvidenceOptions(compare('--root', '/tmp/other'), 'compare')).toThrow();
    expect(() => parsePreparationEvidenceOptions(compare('--json', '--json'), 'compare')).toThrow();
    expect(() => parsePreparationEvidenceOptions(compare('--unknown'), 'compare')).toThrow();
    expect(() => parsePreparationEvidenceOptions(['u1', '--root'], 'compare')).toThrow();
  });
  it('bounds argument count and size before looking at content', () => {
    expect(() => parsePreparationEvidenceOptions(compare(...Array(8).fill('--json')), 'compare')).toThrow();
    expect(() => parsePreparationEvidenceOptions(compare('--json').map(a => a === '/tmp/cal.json' ? '/' + 'x'.repeat(5000) : a), 'compare')).toThrow();
  });
});

describe('preparationEvidenceFailure', () => {
  afterEach(() => vi.restoreAllMocks());

  it('prints a diagnostic-only JSON line on stdout and exits 2 for invalid arguments', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(preparationEvidenceFailure(true, 'calibrate', 'INVALID_ARGUMENTS')).toBe(2);
    expect(JSON.parse(log.mock.calls[0]![0] as string)).toEqual({ scope: 'diagnostic-only', error: 'INVALID_ARGUMENTS' });
  });
  it('exits 1 for unavailable evidence, and leaks no detail in either mode', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(preparationEvidenceFailure(true, 'compare', 'EVIDENCE_UNAVAILABLE')).toBe(1);
    expect(JSON.parse(log.mock.calls[0]![0] as string)).toEqual({ scope: 'diagnostic-only', error: 'EVIDENCE_UNAVAILABLE' });
    expect(preparationEvidenceFailure(false, 'compare', 'EVIDENCE_UNAVAILABLE')).toBe(1);
    expect(err.mock.calls[0]![0]).toBe('universe compare: evidence unavailable, incompatible or malformed');
    expect(preparationEvidenceFailure(false, 'calibrate', 'INVALID_ARGUMENTS')).toBe(2);
    expect(err.mock.calls[1]![0]).toBe('universe calibrate: invalid arguments; use --help');
    expect(log).toHaveBeenCalledTimes(1);
  });
});
