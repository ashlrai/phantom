import { describe, expect, it } from 'vitest';
import { keyHint } from './command-keys.js';

describe('keyHint: Mac-notation hints in the platform’s own form', () => {
  it('leaves a Mac hint unchanged on a Mac', () => {
    for (const text of ['⌘N', '⇧⌘N', '⌘↵', '⌘ Return', '⌘.']) expect(keyHint(text, 'mac')).toBe(text);
  });

  it('spells modifiers out as Ctrl / Alt / Shift elsewhere', () => {
    expect(keyHint('⌘N', 'other')).toBe('Ctrl+N');
    expect(keyHint('⇧⌘N', 'other')).toBe('Ctrl+Shift+N');
    expect(keyHint('⇧⌘Y', 'other')).toBe('Ctrl+Shift+Y');
    expect(keyHint('⌥⌘D', 'other')).toBe('Ctrl+Alt+D');
    expect(keyHint('⌘4', 'other')).toBe('Ctrl+4');
    expect(keyHint('⌘.', 'other')).toBe('Ctrl+.');
    expect(keyHint('⌘,', 'other')).toBe('Ctrl+,');
    expect(keyHint('⌘k', 'other')).toBe('Ctrl+K');
  });

  it('names Return/↵ Enter and keeps multi-character keys as written', () => {
    expect(keyHint('⌘↵', 'other')).toBe('Ctrl+Enter');
    expect(keyHint('⌘ Return', 'other')).toBe('Ctrl+Enter');
    expect(keyHint('⌘Enter', 'other')).toBe('Ctrl+Enter');
  });

  it('returns text with no leading modifier unchanged', () => {
    expect(keyHint('Esc', 'other')).toBe('Esc');
  });
});
