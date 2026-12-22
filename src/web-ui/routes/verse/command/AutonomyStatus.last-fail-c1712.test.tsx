import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { decisionsView, shadowStatus, wouldMergeDecision } from './ladder-fixtures.test-support.js';

const query = vi.hoisted(() => ({ result: { status: 'loading', data: undefined } as { status: string; data: unknown } }));

vi.mock('../../../data/hooks.js', () => ({
  useQuery: () => query.result,
  useRefetch: () => vi.fn(),
}));
vi.mock('../shell/section-visibility.js', () => ({ usePollWhileVisible: vi.fn() }));

import { AutonomyStatus } from './AutonomyStatus.js';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const FAILED = 'The latest decision could not be read.';
const READING = 'Reading the latest decision…';

function show() {
  render(<AutonomyStatus status={shadowStatus(NOW)} now={NOW} onReapprove={vi.fn()} blocked={null} />);
}

beforeEach(() => { query.result = { status: 'loading', data: undefined }; });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('says the read failed when the decisions read errors with no data', () => {
  query.result = { status: 'error', data: undefined };
  show();
  expect(screen.getByRole('status')).toHaveTextContent(FAILED);
  expect(screen.queryByText(/Reading the latest decision/)).toBeNull();
});

it('still says Reading while the first read loads', () => {
  show();
  expect(screen.getByRole('status')).toHaveTextContent(READING);
});

it('keeps an earlier decision when a later read errors', () => {
  const decisions = decisionsView(NOW, { decisions: [wouldMergeDecision(NOW)] });
  query.result = { status: 'error', data: { value: decisions, available: true, reason: null } };
  show();
  expect(screen.getByRole('status')).toHaveTextContent('Would merge');
  expect(screen.queryByText(FAILED)).toBeNull();
});
