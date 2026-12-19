import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GUIDANCE_TEXT_MAX_BYTES } from '../../../../core/fleet/session-guidance.js';
import { clearMutationToken, markCheckComplete, setMutationToken } from '../../../data/auth-store.js';
import { clearAllGuidanceDrafts, clearGuidanceDraft, readGuidanceDraft, saveGuidanceDraft } from './session-guidance-draft.js';

const PREFIX = 'phantom.guidance.draft.v1:';

beforeEach(() => { clearAllGuidanceDrafts(); sessionStorage.clear(); });
afterEach(() => { vi.restoreAllMocks(); clearAllGuidanceDrafts(); clearMutationToken(); });

it('keeps drafts isolated by job and hydrates stored text on reload', () => {
  saveGuidanceDraft('first', '  first draft  ');
  saveGuidanceDraft('second', 'second draft');
  expect(readGuidanceDraft('first')).toBe('  first draft  ');
  expect(sessionStorage.getItem(PREFIX + 'first')).toBe('  first draft  ');
  expect(readGuidanceDraft('second')).toBe('second draft');
  expect(readGuidanceDraft('missing')).toBeNull();
  clearGuidanceDraft('first');
  expect(readGuidanceDraft('first')).toBeNull();
  expect(sessionStorage.getItem(PREFIX + 'first')).toBeNull();
  expect(readGuidanceDraft('second')).toBe('second draft');
  sessionStorage.setItem(PREFIX + 'third', 'from reload');
  expect(readGuidanceDraft('third')).toBe('from reload');
});

it('caps saved and restored text and removes blank drafts', () => {
  const long = 'x'.repeat(GUIDANCE_TEXT_MAX_BYTES + 1);
  saveGuidanceDraft('first', long);
  expect(readGuidanceDraft('first')).toHaveLength(GUIDANCE_TEXT_MAX_BYTES);
  expect(sessionStorage.getItem(PREFIX + 'first')).toHaveLength(GUIDANCE_TEXT_MAX_BYTES);
  sessionStorage.setItem(PREFIX + 'second', long);
  expect(readGuidanceDraft('second')).toHaveLength(GUIDANCE_TEXT_MAX_BYTES);
  saveGuidanceDraft('first', ' \n\t ');
  expect(readGuidanceDraft('first')).toBeNull();
  expect(sessionStorage.getItem(PREFIX + 'first')).toBeNull();
  saveGuidanceDraft('second', `${' '.repeat(GUIDANCE_TEXT_MAX_BYTES)}tail`);
  expect(readGuidanceDraft('second')).toBeNull();
});

it('falls back to memory and prevents stale drafts resurfacing after a failed removal', () => {
  saveGuidanceDraft('first', 'stale');
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('denied'); });
  saveGuidanceDraft('first', 'memory only');
  saveGuidanceDraft('second', 'independent draft');
  expect(readGuidanceDraft('first')).toBe('memory only');
  clearGuidanceDraft('first');
  expect(readGuidanceDraft('first')).toBeNull();
  vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => { throw new Error('blocked'); });
  expect(readGuidanceDraft('second')).toBe('independent draft');
  expect(readGuidanceDraft('missing')).toBeNull();
  clearAllGuidanceDrafts();
  vi.restoreAllMocks();
  expect(readGuidanceDraft('first')).toBeNull();
  expect(readGuidanceDraft('second')).toBeNull();
});

it('clears all guidance drafts including storage-only entries and preserves other keys', () => {
  saveGuidanceDraft('first', 'first draft');
  sessionStorage.setItem(PREFIX + 'second', 'storage only');
  sessionStorage.setItem('phantom.interject.draft.v1', 'unrelated');
  clearAllGuidanceDrafts();
  expect(readGuidanceDraft('first')).toBeNull();
  expect(readGuidanceDraft('second')).toBeNull();
  expect(sessionStorage.getItem(PREFIX + 'first')).toBeNull();
  expect(sessionStorage.getItem(PREFIX + 'second')).toBeNull();
  expect(sessionStorage.getItem('phantom.interject.draft.v1')).toBe('unrelated');
});

it.each(['', 'x'.repeat(201)])('ignores invalid job ids', (job) => {
  sessionStorage.setItem(PREFIX + job, 'existing');
  saveGuidanceDraft(job, 'ignored');
  clearGuidanceDraft(job);
  expect(readGuidanceDraft(job)).toBeNull();
  expect(sessionStorage.getItem(PREFIX + job)).toBe('existing');
});

it('clears drafts when the mutation hold ends or authentication is lost', () => {
  setMutationToken('a'.repeat(64));
  saveGuidanceDraft('first', 'held draft');
  sessionStorage.setItem(PREFIX + 'second', 'stored draft');
  clearMutationToken();
  expect(readGuidanceDraft('first')).toBeNull();
  expect(sessionStorage.getItem(PREFIX + 'second')).toBeNull();
  markCheckComplete(true);
  saveGuidanceDraft('first', 'signed in draft');
  markCheckComplete(false);
  expect(readGuidanceDraft('first')).toBeNull();
});
