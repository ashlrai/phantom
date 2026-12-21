import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { ProviderBadge } from './ProviderBadge.js';

afterEach(cleanup);

const badge = (c: HTMLElement) => c.querySelector('[data-provider-badge]') as HTMLElement;

describe('ProviderBadge', () => {
  it('shows the mark and provider name for a recognised model id', () => {
    const { container } = render(<ProviderBadge of="claude-opus-5-6" />);
    expect(badge(container).getAttribute('data-provider-badge')).toBe('Anthropic');
    expect(badge(container).textContent).toBe('Anthropic');
    expect(container.querySelector('svg')?.getAttribute('data-provider')).toBe('claude');
  });

  it('falls back to the lane when the model is not recognised', () => {
    const { container } = render(<ProviderBadge of="mystery-model" lane="codex-personal" />);
    expect(badge(container).getAttribute('data-provider-badge')).toBe('OpenAI');
  });

  it('prefers the model over the lane, but a local lane always reads Local', () => {
    const { container, rerender } = render(<ProviderBadge of="gemini-pro" lane="claude" />);
    expect(badge(container).getAttribute('data-provider-badge')).toBe('Google');
    rerender(<ProviderBadge of="claude-opus-5-6" lane="codex-local" />);
    expect(badge(container).getAttribute('data-provider-badge')).toBe('Local');
  });

  it('draws a neutral unknown badge instead of guessing a logo', () => {
    for (const of of [null, undefined, '', 'nobody-knows']) {
      const { container, unmount } = render(<ProviderBadge of={of} />);
      expect(badge(container).getAttribute('data-provider-badge')).toBe('unknown');
      expect(badge(container).textContent).toContain('unknown');
      expect(container.querySelector('svg')?.getAttribute('data-provider')).not.toBe('claude');
      unmount();
    }
  });

  it('drops the visible name with iconOnly and carries it as the mark title', () => {
    const { container, getByRole } = render(<ProviderBadge of="grok-4" iconOnly />);
    expect(badge(container).textContent).toBe('');
    expect(getByRole('img').getAttribute('aria-label')).toBe('xAI');
  });

  it('labels an iconOnly unknown provider as "Provider unknown"', () => {
    const { getByRole } = render(<ProviderBadge of={null} iconOnly />);
    expect(getByRole('img').getAttribute('aria-label')).toBe('Provider unknown');
  });

  it('passes className through to the wrapper', () => {
    const { container } = render(<ProviderBadge of="claude" className="chip" />);
    expect(badge(container).className).toBe('chip');
  });
});
