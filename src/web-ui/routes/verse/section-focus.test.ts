import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  REQUEST_TTL_MS,
  getAgentsFocus,
  getAutomationsFocus,
  getLeaderFocus,
  getPlaybookFocus,
  getWikiFocus,
  isAgentsFocusLive,
  requestAgentsFocus,
  requestAutomationsFocus,
  requestLeaderFocus,
  requestPlaybookFocus,
  requestWikiFocus,
  resetAgentsFocus,
  resetAutomationsFocus,
  resetLeaderFocus,
  resetPlaybookFocus,
  resetWikiFocus,
  subscribeAgentsFocus,
  takeAgentsFocus,
} from './section-focus.js';
import { getVerseUiState, resetVerseUi } from './verse-ui-store.js';

afterEach(() => {
  resetAgentsFocus();
  resetAutomationsFocus();
  resetLeaderFocus();
  resetPlaybookFocus();
  resetWikiFocus();
  resetVerseUi();
});

describe('section-focus consolidated store', () => {
  it('stores requests with monotonic seq, switches section, and respects TTL', () => {
    const listener = vi.fn();
    const unsub = subscribeAgentsFocus(listener);
    requestAgentsFocus('new', 'card-1');
    const first = getAgentsFocus();
    expect(first).toMatchObject({ kind: 'new', cardId: 'card-1' });
    expect(getVerseUiState().section).toBe('agents');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(isAgentsFocusLive(first!, first!.at + REQUEST_TTL_MS)).toBe(true);
    expect(isAgentsFocusLive(first!, first!.at + REQUEST_TTL_MS + 1)).toBe(false);

    // Mismatched seq does not clear a newer request.
    requestAgentsFocus('board');
    const second = getAgentsFocus();
    expect(second!.seq).toBe(first!.seq + 1);
    expect(second).not.toHaveProperty('cardId');
    takeAgentsFocus(first!.seq);
    expect(getAgentsFocus()).toBe(second);

    takeAgentsFocus(second!.seq);
    expect(getAgentsFocus()).toBeNull();
    unsub();
    requestAgentsFocus('new-multi');
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('keeps each section focus store isolated while routing to its section', () => {
    requestAutomationsFocus('new');
    expect(getVerseUiState().section).toBe('automations');
    expect(getAutomationsFocus()).toMatchObject({ kind: 'new' });

    requestLeaderFocus({ kind: 'directive' });
    expect(getVerseUiState().section).toBe('mind');
    expect(getLeaderFocus()).toMatchObject({ kind: 'directive' });

    requestPlaybookFocus({ kind: 'workflows' });
    expect(getVerseUiState().section).toBe('playbooks');
    expect(getPlaybookFocus()).toMatchObject({ kind: 'workflows' });

    requestWikiFocus({ kind: 'ask', projectPath: null });
    expect(getVerseUiState().section).toBe('wiki');
    expect(getWikiFocus()).toMatchObject({ kind: 'ask', projectPath: null });
    expect(getAutomationsFocus()).toMatchObject({ kind: 'new' });
  });
});
