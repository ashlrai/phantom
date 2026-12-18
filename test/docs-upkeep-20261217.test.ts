import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..');
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

describe('docs upkeep 2026-12-17', () => {
  it('keeps routines guide examples on the canonical phm spelling', () => {
    const routines = read('docs/ROUTINES.md');
    expect(routines).toContain('`phm routines run <routine.json>`');
    expect(routines).toContain('`phm routines explain <id>`');
    expect(routines).toContain('`phm routines import routines.json`');
    expect(routines).toContain('`phm routines export`');
    expect(routines).toContain('`phm routines rebalance`');
    expect(routines).not.toContain('`phantom routines run <routine.json>`');
    expect(routines).not.toContain('`phantom routines explain <id>`');
    expect(routines).not.toContain('`phantom routines import routines.json`');
    expect(routines).not.toContain('`phantom routines export`');
    expect(routines).not.toContain('`phantom routines rebalance`');
  });

  it('surfaces current node, replay, and dictation entry points in the front-door docs', () => {
    const readme = read('README.md');
    const index = read('docs/README.md');
    const addComputer = 'https://github.com/ashlrai/phantom/blob/master/docs/add-a-computer.md';
    const fleetLoop = 'https://github.com/ashlrai/phantom/blob/master/docs/FLEET-LOOP.md';

    expect(readme).toContain('`phm fleet replay --json`');
    expect(readme).toContain('`phm node readiness --json`');

    expect(index).toContain('Use the console, including dictation and voice command mode');
    expect(index).toContain(addComputer);
    expect(index).toContain(fleetLoop);
  });
});
