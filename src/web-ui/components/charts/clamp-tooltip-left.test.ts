/**
 * clampTooltipLeft — a centred tooltip stays inside the plot: never closer to
 * either edge than the margin, and centred when the plot is too narrow for it.
 */
import { describe, expect, it } from 'vitest';
import { clampTooltipLeft } from './ChartParts.js';

describe('clampTooltipLeft', () => {
  it('leaves a tooltip alone when it already clears both margins', () => {
    expect(clampTooltipLeft(150, 400)).toBe(150);
  });

  it('pushes a tooltip off the left edge to the margin', () => {
    expect(clampTooltipLeft(5, 400)).toBe(70);
    expect(clampTooltipLeft(-30, 400)).toBe(70);
  });

  it('pulls a tooltip off the right edge back to width minus margin', () => {
    expect(clampTooltipLeft(395, 400)).toBe(330);
    expect(clampTooltipLeft(900, 400)).toBe(330);
  });

  it('honours a custom margin', () => {
    expect(clampTooltipLeft(10, 400, 20)).toBe(20);
    expect(clampTooltipLeft(390, 400, 20)).toBe(380);
  });

  it('centres the tooltip when the plot is narrower than two margins', () => {
    expect(clampTooltipLeft(0, 100)).toBe(50);
    expect(clampTooltipLeft(100, 100)).toBe(50);
    expect(clampTooltipLeft(50, 100)).toBe(50);
  });
});
