import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { RefreshIndicator } from './RefreshIndicator.js';

afterEach(cleanup);

describe('RefreshIndicator', () => {
  it('announces a quiet refresh politely to assistive tech, with the default label', () => {
    render(<RefreshIndicator />);
    const status = screen.getByRole('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(status.textContent).toBe('Refreshing');
  });

  it('uses a caller label and hides the spinner glyph from assistive tech', () => {
    const { container } = render(<RefreshIndicator label="Updating usage" />);
    expect(screen.getByRole('status').textContent).toBe('Updating usage');
    const spinner = container.querySelector('[aria-hidden="true"]');
    expect(spinner).not.toBeNull();
    expect(spinner?.textContent).toBe('');
  });
});
