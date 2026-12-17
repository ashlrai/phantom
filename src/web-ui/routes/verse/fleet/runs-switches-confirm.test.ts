import { describe, expect, it } from 'vitest';
import { needsStopConfirm, stopConfirmText } from './runs-switches-confirm.js';

describe('needsStopConfirm', () => {
  it.each(['PAUSE', 'PUBLISH_HOLD'])('confirms stopping %s and allows resuming immediately', id => {
    expect(needsStopConfirm(id, false)).toBe(true);
    expect(needsStopConfirm(id, true)).toBe(false);
  });

  it.each(['QUEUE_DISABLE', 'ORCH_OFF', 'OPUS_LEADER_OFF', 'HOLD', 'UNKNOWN'])('does not confirm %s', id => {
    expect(needsStopConfirm(id, false)).toBe(false);
  });
});

describe('stopConfirmText', () => {
  it.each([
    ['PAUSE', 'Stop all new launches?', 'Stop launches'],
    ['PUBLISH_HOLD', 'Stop publishing PRs?', 'Stop publishing'],
  ])('names the effect of %s and omits blank effects', (id, question, action) => {
    expect(stopConfirmText(id, '  Existing runs continue.  ')).toEqual({ prompt: `${question} Existing runs continue.`, action });
    expect(stopConfirmText(id, '   ')).toEqual({ prompt: question, action });
  });
});
