import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  clearInterjectDraft, initialDialogText, INTERJECT_DRAFT_KEY,
  INTERJECT_DRAFT_MAX_CHARS, readInterjectDraft, saveInterjectDraft,
} from './interject-draft.js';

beforeEach(() => { clearInterjectDraft(); sessionStorage.clear(); localStorage.clear(); });
afterEach(() => { vi.restoreAllMocks(); clearInterjectDraft(); });

it('stores untrimmed text in sessionStorage only, hydrates it, and clears on blank text', () => {
  saveInterjectDraft('  keep spaces  ');
  expect(readInterjectDraft()).toBe('  keep spaces  ');
  expect(sessionStorage.getItem(INTERJECT_DRAFT_KEY)).toBe('  keep spaces  ');
  expect(localStorage.getItem(INTERJECT_DRAFT_KEY)).toBeNull();
  saveInterjectDraft('   \n\t ');
  expect(readInterjectDraft()).toBeNull();
  expect(sessionStorage.getItem(INTERJECT_DRAFT_KEY)).toBeNull();
  sessionStorage.setItem(INTERJECT_DRAFT_KEY, 'from reload');
  expect(readInterjectDraft()).toBe('from reload');
});

it('caps stored drafts at 6000 chars and clears blank-after-cap text', () => {
  saveInterjectDraft('x'.repeat(INTERJECT_DRAFT_MAX_CHARS + 250));
  expect(readInterjectDraft()).toHaveLength(INTERJECT_DRAFT_MAX_CHARS);
  expect(sessionStorage.getItem(INTERJECT_DRAFT_KEY)).toHaveLength(INTERJECT_DRAFT_MAX_CHARS);
  saveInterjectDraft(`${' '.repeat(INTERJECT_DRAFT_MAX_CHARS)}tail`);
  expect(readInterjectDraft()).toBeNull();
});

it('falls back to module memory without throwing when sessionStorage throws', () => {
  saveInterjectDraft('stale');
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('denied'); });
  expect(() => saveInterjectDraft('memory only')).not.toThrow();
  expect(readInterjectDraft()).toBe('memory only');
  expect(() => saveInterjectDraft('   ')).not.toThrow();
  expect(readInterjectDraft()).toBeNull();
  vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => { throw new Error('blocked'); });
  expect(readInterjectDraft()).toBeNull();
});

it('prefers non-null prefill without touching the stored draft and handles every initialDialogText case', () => {
  saveInterjectDraft('kept draft');
  expect(initialDialogText('Re job: ', readInterjectDraft())).toEqual({ text: 'Re job: ', restored: false });
  expect(readInterjectDraft()).toBe('kept draft');
  expect(initialDialogText('', 'kept draft')).toEqual({ text: '', restored: false });
  expect(initialDialogText(null, '  kept draft  ')).toEqual({ text: '  kept draft  ', restored: true });
  expect(initialDialogText(null, null)).toEqual({ text: '', restored: false });
  expect(initialDialogText(null, '')).toEqual({ text: '', restored: false });
  expect(initialDialogText(null, '   ')).toEqual({ text: '', restored: false });
});
