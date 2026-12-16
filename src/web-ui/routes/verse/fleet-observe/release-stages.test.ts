import { describe, expect, it } from 'vitest';
import type { ReleaseStage } from '../../../../core/observe/types.js';
import { summarizeReleaseStages } from './release-stages.js';

const stage = (id: string, state: ReleaseStage['state'], detail: string | null = null): ReleaseStage => ({ id, label: `L-${id}`, state, detail });

describe('summarizeReleaseStages', () => {
  it('uses the graph reason, or a fallback, when there are no stages', () => {
    expect(summarizeReleaseStages([], 'graph offline')).toEqual({ text: 'graph offline', tone: 'unknown', blockedId: null });
    expect(summarizeReleaseStages([], null).text).toBe('Release stages could not be read.');
  });
  it('reports all ok', () => {
    expect(summarizeReleaseStages([stage('a', 'ok'), stage('b', 'ok')], null)).toEqual({ text: 'All 2 stages ok', tone: 'ok', blockedId: null });
  });
  it('names the blocked stage with its detail', () => {
    expect(summarizeReleaseStages([stage('a', 'ok'), stage('b', 'blocked', 'feed unreachable')], null))
      .toEqual({ text: 'Blocked at L-b: feed unreachable', tone: 'blocked', blockedId: 'b' });
  });
  it('omits the colon when the blocked stage has no detail', () => {
    expect(summarizeReleaseStages([stage('b', 'blocked')], null).text).toBe('Blocked at L-b');
  });
  it('lets the first blocked stage win and counts the rest', () => {
    const out = summarizeReleaseStages([stage('a', 'blocked', 'x'), stage('b', 'blocked', 'y')], null);
    expect(out.text).toBe('Blocked at L-a: x (+1 more blocked)');
    expect(out.blockedId).toBe('a');
  });
  it('counts ok and unknown stages', () => {
    expect(summarizeReleaseStages([stage('a', 'ok'), stage('b', 'unknown'), stage('c', 'ok')], null))
      .toEqual({ text: '2 of 3 stages ok · 1 unknown', tone: 'unknown', blockedId: null });
  });
});
