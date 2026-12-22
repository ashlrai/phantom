import { describe, expect, it } from 'vitest';
import { validCommitSha, validJobId, validJobRef } from '../src/core/fleet/job-path-history.js';

describe('job path history input validators', () => {
  it('accepts RQ job ids made of alphanumeric segments', () => {
    for (const id of ['RQ-ABC', 'RQ-LF-TESTGAP-PHANTOM-1221230152', 'RQ-a_b-c', 'RQ-1']) {
      expect(validJobId(id), id).toBe(true);
    }
  });

  it('rejects ids that are not RQ-prefixed, have empty segments, or carry shell/path characters', () => {
    for (const id of ['', 'rq-abc', 'ABC', 'RQ-', 'RQ--A', 'RQ-A-', 'RQ-A B', 'RQ-A;ls', 'RQ-A/../B', 'RQ-A\n', '-RQ-A']) {
      expect(validJobId(id), JSON.stringify(id)).toBe(false);
    }
  });

  it('accepts HEAD and ordinary branch refs', () => {
    for (const ref of ['HEAD', 'master', 'codex-bridge/RQ-LF-X', 'release/v1.2.3', '_x']) {
      expect(validJobRef(ref), ref).toBe(true);
    }
  });

  it('rejects refs that could be read as options or escape ref syntax', () => {
    for (const ref of ['', '-rf', '--output=x', '.hidden', 'a..b', 'a//b', 'a@{1}', 'a/', 'a.', 'a/.b', 'a/b.lock', 'a b', 'a\n']) {
      expect(validJobRef(ref), JSON.stringify(ref)).toBe(false);
    }
  });

  it('accepts only full lowercase sha1 or sha256 hex commit ids', () => {
    expect(validCommitSha('a'.repeat(40))).toBe(true);
    expect(validCommitSha('0123456789abcdef'.repeat(4))).toBe(true);
    for (const sha of ['', 'a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), 'g'.repeat(40), 'HEAD', `${'a'.repeat(40)}\n`]) {
      expect(validCommitSha(sha), JSON.stringify(sha)).toBe(false);
    }
  });
});
