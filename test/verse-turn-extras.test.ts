/**
 * turn-extras — the per-turn attachment paths the session engine layers onto
 * a seat launch. Adapters turn `turnAttachmentDirs` into `--add-dir` grants
 * and `turnAttachmentImages` into `--image` arguments, so these readers are
 * the filter between a launch record and an engine's argv: only absolute,
 * NUL-free strings get through, and a launch without extras reads as empty.
 */
import { describe, expect, it } from 'vitest';
import { turnAttachmentDirs, turnAttachmentImages } from '../src/core/verse/adapters/turn-extras.js';
import type { VerseSeatLaunch } from '../src/core/verse/session-engine.js';

const launch = (extras: Record<string, unknown>): VerseSeatLaunch => extras as unknown as VerseSeatLaunch;
const abs = process.platform === 'win32' ? 'C:\\att\\a1' : '/tmp/att/a1';
const img = process.platform === 'win32' ? 'C:\\att\\a1\\shot.png' : '/tmp/att/a1/shot.png';

describe('turn attachment extras', () => {
  it('reads both lists from a launch, in order', () => {
    const l = launch({ attachmentDirs: [abs], attachmentImages: [img, `${img}2`] });
    expect(turnAttachmentDirs(l)).toEqual([abs]);
    expect(turnAttachmentImages(l)).toEqual([img, `${img}2`]);
  });

  it('is empty for a launch with no extras (fixtures, pre-3.10 recoveries)', () => {
    expect(turnAttachmentDirs(launch({}))).toEqual([]);
    expect(turnAttachmentImages(launch({}))).toEqual([]);
  });

  it('is empty when the field is not an array', () => {
    for (const value of [abs, null, 7, { 0: abs }]) {
      expect(turnAttachmentDirs(launch({ attachmentDirs: value }))).toEqual([]);
      expect(turnAttachmentImages(launch({ attachmentImages: value }))).toEqual([]);
    }
  });

  it('drops relative paths, NUL-bearing paths and non-strings, keeping the rest', () => {
    const dirty = [abs, 'relative/dir', './x', '', `${abs}\0/etc`, 42, null, { path: abs }];
    expect(turnAttachmentDirs(launch({ attachmentDirs: dirty }))).toEqual([abs]);
    expect(turnAttachmentImages(launch({ attachmentImages: dirty }))).toEqual([abs]);
  });

  it('keeps the two lists independent', () => {
    const l = launch({ attachmentDirs: [abs] });
    expect(turnAttachmentImages(l)).toEqual([]);
  });
});
