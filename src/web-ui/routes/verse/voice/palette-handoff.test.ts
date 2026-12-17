import { beforeEach, describe, expect, it, vi } from 'vitest';

const openVerseOverlay = vi.fn();
vi.mock('../verse-ui-store.js', () => ({ openVerseOverlay }));

const { handOffToPalette, paletteQueryFor, PALETTE_QUERY_EVENT, takePaletteQuery } = await import('./palette-handoff.js');

describe('voice command mode instant commands', () => {
  beforeEach(() => { openVerseOverlay.mockClear(); takePaletteQuery(); });

  it('turns an exact fleet phrase into its catalog name', () => {
    expect(paletteQueryFor('Pause the fleet.')).toBe('fleet pause');
    expect(paletteQueryFor("What's blocked?")).toBe('approvals');
  });

  it('hands anything else over as spoken', () => {
    expect(paletteQueryFor('New chat.')).toBe('New chat');
    expect(paletteQueryFor('pause the fleet after this merge')).toBe('pause the fleet after this merge');
    expect(paletteQueryFor('  ...  ')).toBe('');
  });

  it('only fills the palette query; it never runs the command', () => {
    const seen: unknown[] = [];
    const listener = (event: Event) => seen.push((event as CustomEvent).detail);
    window.addEventListener(PALETTE_QUERY_EVENT, listener);
    try {
      handOffToPalette('stop the fleet');
    } finally {
      window.removeEventListener(PALETTE_QUERY_EVENT, listener);
    }
    expect(openVerseOverlay).toHaveBeenCalledWith('palette');
    expect(seen).toEqual(['fleet pause']);
    expect(takePaletteQuery()).toBe('fleet pause');
    handOffToPalette('   ');
    expect(openVerseOverlay).toHaveBeenCalledTimes(1);
  });
});
