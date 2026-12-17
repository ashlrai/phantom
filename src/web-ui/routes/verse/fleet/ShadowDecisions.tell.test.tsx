import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { evictAll } from '../../../data/cache.js';
import { clearMutationToken } from '../../../data/auth-store.js';
import { stubSurfaceFetch } from '../command/fetch-stub.test-support.js';
import { decisionsView, refusedDecision, wouldMergeDecision } from '../command/ladder-fixtures.test-support.js';
import { openInterjectDialog } from './interject-dialog-store.js';
import ShadowDecisions from './ShadowDecisions.js';

vi.mock('./interject-dialog-store.js', () => ({ openInterjectDialog: vi.fn() }));

beforeAll(async () => { await import('./ShadowDecisions.js'); }, 30_000);
beforeEach(() => { vi.clearAllMocks(); evictAll(); clearMutationToken(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('merge decision Tell the leaders', () => {
  it('shows one button, on the refused row only, and opens the dialog prefilled', async () => {
    const now = Date.now();
    const refused = { ...refusedDecision(now), repo: 'acme/demo', prNumber: 7 };
    stubSurfaceFetch({ now, routes: { '/api/verse/authority/ledger': decisionsView(now, { decisions: [wouldMergeDecision(now), refused] }) } });
    const user = userEvent.setup();
    render(<ShadowDecisions now={now} />);
    const button = await screen.findByRole('button', { name: 'Tell the leaders' }, { timeout: 3_000 });
    expect(screen.getAllByRole('button', { name: 'Tell the leaders' })).toHaveLength(1);
    await user.click(button);
    expect(openInterjectDialog).toHaveBeenCalledWith({ prefill: 'Re merge decision acme/demo #7 (refused): G2 refused: The diff touches a protected path. ' });
  });
});
