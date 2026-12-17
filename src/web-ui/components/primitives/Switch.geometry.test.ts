/**
 * Switch.geometry.test.ts — the knob must fill the track's inner height with
 * the same inset on every side, in every state, and section stylesheets must
 * not be able to inflate the track.
 *
 * jsdom does no layout, so this reads the stylesheet: it resolves the
 * --switch-* custom properties and checks the arithmetic for off, on and
 * pressed, then checks the specificity guard that keeps a section's
 * `.x button { padding / min-height }` rule off the track. The regression this
 * guards: on Fleet › Compute & agents `.root button` (0,1,1) beat `.track`
 * (0,1,0), the track grew to the toolbar's control height and the 12px knob
 * floated inside an oversized pill.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(resolve(here, 'Switch.module.css'), 'utf8');
const tokens = readFileSync(resolve(here, '../../design/tokens.css'), 'utf8');

function prop(name: string): string {
  const match = new RegExp(`${name}:\\s*([^;]+);`).exec(css);
  if (!match) throw new Error(`missing ${name}`);
  return match[1]!.trim();
}

function px(value: string): number {
  if (value === 'var(--space-px)') {
    const token = /--space-px:\s*([0-9.]+)px;/.exec(tokens);
    return Number(token![1]);
  }
  const match = /^([0-9.]+)px$/.exec(value);
  if (!match) throw new Error(`expected a px literal, got ${value}`);
  return Number(match[1]);
}

const width = px(prop('--switch-w'));
const height = px(prop('--switch-h'));
const border = px(prop('--switch-border'));
const inset = px(prop('--switch-inset'));
const stretch = px(prop('--switch-stretch'));
const knob = height - 2 * border - 2 * inset;
const travel = width - height;
const innerW = width - 2 * border;
const innerH = height - 2 * border;

describe('Switch geometry', () => {
  it('derives the knob and its travel from the track, not from literals', () => {
    expect(prop('--switch-knob')).toBe(
      'calc(var(--switch-h) - 2 * var(--switch-border) - 2 * var(--switch-inset))',
    );
    expect(prop('--switch-travel')).toBe('calc(var(--switch-w) - var(--switch-h))');
    expect(css).toMatch(/\.knob \{[^}]*width: var\(--switch-knob\);[^}]*height: var\(--switch-knob\);/);
    expect(css).toMatch(/\.knob \{[^}]*top: var\(--switch-inset\);[^}]*left: var\(--switch-inset\);/);
  });

  it('keeps an even inset on all four sides when off and on', () => {
    expect(knob).toBeGreaterThan(innerH / 2);
    // Off: knob at (inset, inset).
    expect(innerH - inset - knob).toBe(inset);
    // On: translated by travel, the right gap equals the left inset.
    expect(innerW - (inset + travel + knob)).toBe(inset);
  });

  it('keeps the vertical inset and the leading edge when pressed', () => {
    // Off + pressed: grows rightwards from the left inset, stays inside.
    expect(inset + knob + stretch).toBeLessThan(innerW - inset);
    // On + pressed: translates back by the stretch so the right gap holds.
    expect(innerW - (inset + travel - stretch + knob + stretch)).toBe(inset);
    expect(css).toMatch(/:active:not\(:disabled\) \.knob \{\s*width: calc\(var\(--switch-knob\) \+ var\(--switch-stretch\)\);/);
  });

  it('resets every box property a section button rule could inflate', () => {
    const track = /\.track\[role='switch'\] \{([^}]*)\}/.exec(css)?.[1] ?? '';
    for (const decl of [
      'box-sizing: border-box',
      'height: var(--switch-h)',
      'min-height: 0',
      'padding: 0',
      'margin: 0',
      'width: var(--switch-w)',
    ]) {
      expect(track, decl).toContain(`${decl};`);
    }
  });

  it('scopes every track rule above a `.section button` rule (0,1,1)', () => {
    const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const selectors = [...bare.matchAll(/([^{}]+)\{/g)].map(m => m[1]!.trim()).filter(s => s.includes('.track'));
    expect(selectors.length).toBeGreaterThan(4);
    for (const selector of selectors) {
      for (const part of selector.split(',')) {
        if (!part.includes('.track')) continue;
        expect(part, 'track selectors carry [role=switch] so they reach (0,2,0)').toContain(".track[role='switch']");
      }
    }
  });

  it('Fleet compute buttons do not style switches', () => {
    const compute = readFileSync(resolve(here, '../../routes/verse/company/compute.module.css'), 'utf8');
    const boxRules = [...compute.matchAll(/^([^{}\n]*button[^{}\n]*)\{([^}]*)\}/gm)]
      .filter(m => /padding|min-height|height:|border:/.test(m[2]!));
    expect(boxRules.length).toBeGreaterThan(0);
    for (const rule of boxRules) {
      expect(rule[1], 'box rules on section buttons skip role=switch').toContain(":not([role='switch'])");
    }
  });
});
