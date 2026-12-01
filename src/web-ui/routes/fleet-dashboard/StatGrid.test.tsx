import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StatGrid } from './StatGrid.js';
import type { DashboardSnapshot } from '../../data/api-types.js';

const SNAPSHOT = {
  repos: { total: 12, dirty: 2, stale: 1 },
  tools: { installed: 8, total: 10 },
  activity: { sessions: 4, tokens: 12_345, estCostUsd: 1.23, commits: 6 },
  mcp: [{ name: 'a', ok: true, tools: 1 }, { name: 'b', ok: false, tools: 0 }],
  genome: { entries: 100, projects: 3 },
  inbox: { pending: 2 },
} as unknown as DashboardSnapshot;

describe('StatGrid', () => {
  it('is a labelled list whose tiles are named, focusable and arrow-navigable', async () => {
    const user = userEvent.setup();
    render(<StatGrid snapshot={SNAPSHOT} />);
    expect(screen.getByRole('list', { name: 'Fleet summary' })).toBeInTheDocument();
    const repos = screen.getByRole('listitem', { name: 'Repos: 12 2 dirty · 1 stale' });
    repos.focus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('listitem', { name: /^Tools:/ })).toHaveFocus();
  });

  it('marks only the tiles that need the operator', () => {
    render(<StatGrid snapshot={SNAPSHOT} />);
    expect(screen.getByRole('listitem', { name: /^Inbox:/ })).toHaveAttribute('data-tone', 'attention');
    expect(screen.getByRole('listitem', { name: /^MCP:/ })).toHaveAttribute('data-tone', 'critical');
    expect(screen.getByRole('listitem', { name: /^Repos:/ })).not.toHaveAttribute('data-tone');
  });
});
