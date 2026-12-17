import { describe, it, expect } from 'vitest';
import { narrowSlackBridge, type SlackBridgeView } from './slack-bridge-model.js';
import { slackJournalLine } from './slack-bridge-journal.js';

const raw = (journal: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => ({
  v: 1, at: '2026-01-02T03:04:05Z', configState: 'ok', slackSection: 'ok', ready: true, botTokenRefSet: true, appTokenRefSet: true,
  topics: ['a'], slackIdentities: 1, confirmedByMason: true, journal: { state: 'ok', ingested: 0, ignored: 0, lastAt: null, ...journal },
  transport: 'unknown', next: null, ...over,
});
const view = (journal: Record<string, unknown> = {}, over: Record<string, unknown> = {}): SlackBridgeView => narrowSlackBridge(raw(journal, over))!;

describe('slackJournalLine', () => {
  it('returns null when the main line already covers the state', () => {
    expect(slackJournalLine(view({ ignored: 3 }, { configState: 'unreadable' }))).toBeNull();
    expect(slackJournalLine(view({ ignored: 3 }, { configState: 'missing' }))).toBeNull();
    expect(slackJournalLine(view({ ignored: 3 }, { slackSection: 'absent' }))).toBeNull();
  });
  it('warns on a damaged journal', () => {
    const want = { tone: 'warn', text: 'Slack message log is damaged · counts may be incomplete' };
    expect(slackJournalLine(view({ state: 'degraded', ingested: 2 }))).toEqual(want);
    expect(slackJournalLine(view({ state: 'unreadable' }))).toEqual(want);
  });
  it('warns when everything was ignored, singular and plural', () => {
    expect(slackJournalLine(view({ ignored: 1 }))).toEqual({ tone: 'warn', text: 'All 1 Slack message was ignored · none reached the fleet' });
    expect(slackJournalLine(view({ ignored: 4 }))).toEqual({ tone: 'warn', text: 'All 4 Slack messages were ignored · none reached the fleet' });
  });
  it('shows muted counts', () => {
    expect(slackJournalLine(view({ ingested: 3, ignored: 1 }))).toEqual({ tone: 'muted', text: '3 taken in · 1 ignored' });
    expect(slackJournalLine(view({ ingested: 3 }))).toEqual({ tone: 'muted', text: '3 taken in' });
  });
  it('returns null when both counts are zero', () => {
    expect(slackJournalLine(view())).toBeNull();
  });
  it('appends skipped and partial suffixes', () => {
    expect(slackJournalLine(view({ ingested: 3, skipped: 2, projectionOmitted: true }))?.text).toBe('3 taken in · 2 damaged rows skipped · counts partial');
    expect(slackJournalLine(view({ ignored: 2, skipped: 1 }))?.text).toBe('All 2 Slack messages were ignored · none reached the fleet · 1 damaged row skipped');
    expect(slackJournalLine(view({ ignored: 2, projectionOmitted: true }))?.text).toContain(' · counts partial');
    expect(slackJournalLine(view({ ingested: 1, skipped: 0 }))?.text).toBe('1 taken in');
  });
  it('never claims the transport is connected or live', () => {
    const cases = [{}, { ignored: 1 }, { ignored: 5, skipped: 2, projectionOmitted: true }, { ingested: 2 }, { ingested: 2, ignored: 1, skipped: 1, projectionOmitted: true }, { state: 'degraded' }];
    for (const c of cases) expect(slackJournalLine(view(c))?.text ?? '').not.toMatch(/\bconnected\b|\blive\b/i);
  });
});

describe('narrowSlackBridge optional journal fields', () => {
  it('keeps valid values', () => {
    expect(view({ skipped: 0, projectionOmitted: true }).journal).toMatchObject({ skipped: 0, projectionOmitted: true });
  });
  it('drops invalid values without rejecting the view', () => {
    for (const bad of [{ skipped: -1 }, { skipped: 1.5 }, { projectionOmitted: 'yes' }, { projectionOmitted: false }]) {
      const v = narrowSlackBridge(raw(bad));
      expect(v).not.toBeNull();
      expect(v!.journal).not.toHaveProperty('skipped');
      expect(v!.journal).not.toHaveProperty('projectionOmitted');
    }
  });
});
