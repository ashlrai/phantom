import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { toOrchestrationView } from './orchestration-model.js';
import { OrchestrationBody } from './OrchestrationCard.js';

afterEach(cleanup);
const NOW = Date.parse('2026-11-15T12:00:00Z');
const reserved = { job: 'RQ-RESERVED', specialist: 'planner', assignedAt: '2026-11-15T11:00:00.000Z' };
const raw = () => ({ schemaVersion: 1, authority: 'none', source: 'ok', total: 2,
  truncated: false, counts: { reserved: 1, admitted: 0, complete: 1 }, unresolved: [reserved],
  receipts: [{ ...reserved, status: 'reserved' }, { job: 'RQ-COMPLETE', specialist: 'reviewer', status: 'complete', assignedAt: reserved.assignedAt }] });
const NOTICE = 'Orchestration journal could not be refreshed. Showing the last reading.';

it('says the last reading is shown when stale, and keeps the rows', () => {
  render(<OrchestrationBody view={toOrchestrationView(raw())!} nowMs={NOW} stale />);
  expect(screen.getByRole('status')).toHaveTextContent(NOTICE);
  expect(screen.getByText('RQ-COMPLETE')).toBeInTheDocument();
});

it('shows no stale notice when fresh', () => {
  render(<OrchestrationBody view={toOrchestrationView(raw())!} nowMs={NOW} />);
  expect(screen.queryByText(NOTICE)).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
});
