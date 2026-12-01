import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { HarnessOutcomesTable, formatWall, outcomeCells } from './HarnessOutcomesTable.js';

describe('HarnessOutcomesTable', () => {
  it('renders nothing without rows', () => {
    const { container } = render(<HarnessOutcomesTable outcomes={{ windowDays: 30, rows: [] }} />);
    expect(container).toBeEmptyDOMElement();
    render(<HarnessOutcomesTable outcomes={undefined} />);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('shows unknowns as a dash, never zero', () => {
    render(<HarnessOutcomesTable outcomes={{ windowDays: 30, rows: [
      { versionId: null, dispatches: 4, merges: 2, mergeRate: 0.5, medianCostUsd: 1.5, medianWallMs: 90 * 60_000 },
      { versionId: 'h-2', dispatches: 1, merges: 0, mergeRate: 0, medianCostUsd: null, medianWallMs: null },
    ] }} />);
    const table = screen.getByRole('table', { name: 'Harness outcomes · 30d' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(within(rows[0]!).getByRole('rowheader')).toHaveTextContent('Compiled defaults');
    expect(within(rows[0]!).getAllByRole('cell').map((c) => c.textContent)).toEqual(['4', '2', '50%', '$1.5', '2 h']);
    expect(within(rows[1]!).getAllByRole('cell').map((c) => c.textContent)).toEqual(['1', '0', '0%', '—', '—']);
  });

  it('formats wall time and a null merge rate', () => {
    expect(formatWall(null)).toBe('—');
    expect(formatWall(10_000)).toBe('1 m');
    expect(formatWall(72 * 3_600_000)).toBe('3 d');
    expect(outcomeCells({ versionId: 'x', dispatches: 0, merges: 0, mergeRate: null, medianCostUsd: null, medianWallMs: null })[3]).toBe('—');
  });
});
