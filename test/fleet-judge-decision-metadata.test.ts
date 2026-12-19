import { describe, expect, it } from 'vitest';
import {
  isJudgeDecisionReasonCode,
  isJudgeDecisionVerdict,
  judgeDecisionReasonCode,
  normalizeJudgeDecisionVerdict,
} from '../src/core/fleet/judge-decision-metadata.js';

describe('judge decision metadata', () => {
  it('maps each verdict to its reason code', () => {
    expect(judgeDecisionReasonCode('ship', true)).toBe('judge-ship-would-merge');
    expect(judgeDecisionReasonCode('ship', false)).toBe('judge-ship-review-required');
    expect(judgeDecisionReasonCode('review', true)).toBe('judge-review');
    expect(judgeDecisionReasonCode('noise', false)).toBe('judge-noise');
    expect(judgeDecisionReasonCode('harmful', true)).toBe('judge-harmful');
  });

  it('treats unknown verdicts as unrecognized, never as ship', () => {
    for (const v of ['SHIP', 'merge', '', undefined, null, 7, 'unrecognized']) {
      expect(judgeDecisionReasonCode(v, true)).toBe('judge-verdict-unrecognized');
    }
  });

  it('a synthetic failure outranks the verdict so it is never recorded as a real judgment', () => {
    expect(judgeDecisionReasonCode('ship', true, 'parse')).toBe('judge-parse-failure');
    expect(judgeDecisionReasonCode('review', false, 'network')).toBe('judge-network-failure');
  });

  it('normalizes verdicts and collapses garbage to unrecognized', () => {
    expect(normalizeJudgeDecisionVerdict('harmful')).toBe('harmful');
    expect(normalizeJudgeDecisionVerdict('Ship')).toBe('unrecognized');
    expect(normalizeJudgeDecisionVerdict(undefined)).toBe('unrecognized');
    expect(normalizeJudgeDecisionVerdict('unrecognized')).toBe('unrecognized');
  });

  it('type guards accept only exact members', () => {
    expect(isJudgeDecisionVerdict('noise')).toBe(true);
    expect(isJudgeDecisionVerdict('unrecognized')).toBe(true);
    expect(isJudgeDecisionVerdict('toString')).toBe(false);
    expect(isJudgeDecisionReasonCode('judge-parse-failure')).toBe(true);
    expect(isJudgeDecisionReasonCode('judge-ship')).toBe(false);
    expect(isJudgeDecisionReasonCode(null)).toBe(false);
  });

  it('every reason code the mapper can emit passes the guard', () => {
    const emitted = [
      judgeDecisionReasonCode('ship', true), judgeDecisionReasonCode('ship', false),
      judgeDecisionReasonCode('review', false), judgeDecisionReasonCode('noise', false),
      judgeDecisionReasonCode('harmful', false), judgeDecisionReasonCode('x', false),
      judgeDecisionReasonCode('ship', true, 'parse'), judgeDecisionReasonCode('ship', true, 'network'),
    ];
    for (const code of emitted) expect(isJudgeDecisionReasonCode(code)).toBe(true);
  });
});
