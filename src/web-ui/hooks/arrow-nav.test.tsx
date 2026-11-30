import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { arrowNavKeyDown } from './arrow-nav.js';

function Row() {
  return (
    <div role="group" aria-label="row" onKeyDown={arrowNavKeyDown}>
      <button data-nav-item>a</button>
      <button data-nav-item disabled>b</button>
      <button data-nav-item>c</button>
      <button>skipped</button>
    </div>
  );
}

describe('arrowNavKeyDown', () => {
  it('steps, wraps, skips disabled stops and honours Home/End', async () => {
    const user = userEvent.setup();
    render(<Row />);
    screen.getByRole('button', { name: 'a' }).focus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('button', { name: 'c' })).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('button', { name: 'a' })).toHaveFocus();
    await user.keyboard('{ArrowLeft}');
    expect(screen.getByRole('button', { name: 'c' })).toHaveFocus();
    await user.keyboard('{Home}');
    expect(screen.getByRole('button', { name: 'a' })).toHaveFocus();
    await user.keyboard('{End}');
    expect(screen.getByRole('button', { name: 'c' })).toHaveFocus();
  });

  it('ignores keys from controls that are not nav stops', async () => {
    const user = userEvent.setup();
    render(<Row />);
    screen.getByRole('button', { name: 'skipped' }).focus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('button', { name: 'skipped' })).toHaveFocus();
  });
});
