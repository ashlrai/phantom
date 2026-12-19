import { StrictMode } from 'react';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearMutationToken, setMutationToken } from '../../../data/auth-store.js';
import { SessionGuidanceBox } from './SessionGuidanceBox.js';
import { clearAllGuidanceDrafts, readGuidanceDraft, saveGuidanceDraft } from './session-guidance-draft.js';
import { postSessionGuidance } from './session-guidance-queries.js';

vi.mock('./session-guidance-queries.js', () => ({ postSessionGuidance: vi.fn() }));

const JOB = 'RQ-GUIDANCE-DRAFT';
const box = <StrictMode><SessionGuidanceBox job={JOB} lane="claude" summary={null} /></StrictMode>;
const textarea = () => screen.getByRole('textbox', { name: `Guidance for ${JOB}` });

beforeEach(() => { clearAllGuidanceDrafts(); vi.mocked(postSessionGuidance).mockReset(); setMutationToken('a'.repeat(64)); });
afterEach(() => { clearAllGuidanceDrafts(); clearMutationToken(); });

it('restores unsent text after remount and hides the restored label on edit', async () => {
  const user = userEvent.setup();
  const { unmount } = render(box);
  await user.type(textarea(), 'Keep the existing helper');
  unmount();
  render(box);
  expect(textarea()).toHaveValue('Keep the existing helper');
  expect(screen.getByText('Draft restored')).toBeInTheDocument();
  await user.type(textarea(), '!');
  expect(screen.queryByText('Draft restored')).not.toBeInTheDocument();
  expect(readGuidanceDraft(JOB)).toBe('Keep the existing helper!');
});

it('clears the restored draft after a successful send', async () => {
  const user = userEvent.setup();
  saveGuidanceDraft(JOB, 'Ship this fix');
  vi.mocked(postSessionGuidance).mockResolvedValue({
    ok: true, job: JOB, id: 'g-1', at: 'x', strategy: 'resume-followup', state: 'queued', truncated: false,
  });
  const { unmount } = render(box);
  await user.click(screen.getByRole('button', { name: 'Send guidance' }));
  await screen.findByText('Queued');
  expect(postSessionGuidance).toHaveBeenCalledWith(JOB, 'Ship this fix');
  expect(readGuidanceDraft(JOB)).toBeNull();
  expect(textarea()).toHaveValue('');
  expect(screen.queryByText('Draft restored')).not.toBeInTheDocument();
  unmount();
  render(box);
  expect(textarea()).toHaveValue('');
});

it('keeps the draft after a failed send and restores it on remount', async () => {
  const user = userEvent.setup();
  vi.mocked(postSessionGuidance).mockRejectedValue(new Error('Send failed'));
  const { unmount } = render(box);
  await user.type(textarea(), 'Retry this guidance');
  await user.click(screen.getByRole('button', { name: 'Send guidance' }));
  await screen.findByText('Send failed');
  expect(readGuidanceDraft(JOB)).toBe('Retry this guidance');
  expect(textarea()).toHaveValue('Retry this guidance');
  unmount();
  render(box);
  expect(textarea()).toHaveValue('Retry this guidance');
  expect(screen.getByText('Draft restored')).toBeInTheDocument();
});

it('preserves edits made after remount while an earlier send is pending', async () => {
  const user = userEvent.setup();
  let finish!: () => void;
  vi.mocked(postSessionGuidance).mockImplementation(() => new Promise(resolve => {
    finish = () => resolve({ ok: true, job: JOB, id: 'g-1', at: 'x', strategy: 'resume-followup', state: 'queued', truncated: false });
  }));
  saveGuidanceDraft(JOB, 'First message');
  const { unmount } = render(box);
  await user.click(screen.getByRole('button', { name: 'Send guidance' }));
  unmount();
  render(box);
  await user.type(textarea(), ' updated');
  await act(async () => { finish(); });
  expect(readGuidanceDraft(JOB)).toBe('First message updated');
});
