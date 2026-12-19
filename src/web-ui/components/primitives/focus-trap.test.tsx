/**
 * useFocusTrap — the modal focus contract every overlay shares (Dialog,
 * Sheet, the palettes and drawers): focus moves in on open, Tab and
 * Shift+Tab stay inside, Escape closes, focus goes back on close.
 *
 * jsdom does no layout, so `offsetParent` is always null there and every
 * element would count as hidden. The suite gives connected elements a
 * non-null offsetParent unless they sit under `hidden`, which is the part of
 * the browser rule the trap relies on.
 */
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, type ReactNode } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { focusableWithin, useFocusTrap } from './focus-trap.js';

const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent');
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get(this: HTMLElement) {
      return this.isConnected && !this.closest('[hidden]') ? document.body : null;
    },
  });
});
afterAll(() => {
  if (original) Object.defineProperty(HTMLElement.prototype, 'offsetParent', original);
});

function Overlay({ open, onClose = () => {}, initial, children }: {
  open: boolean; onClose?: () => void; initial?: 'second'; children?: ReactNode;
}) {
  const container = useRef<HTMLDivElement>(null);
  const second = useRef<HTMLButtonElement>(null);
  useFocusTrap({ open, containerRef: container, onClose, initialFocusRef: initial === 'second' ? second : undefined });
  if (!open) return null;
  return (
    <div ref={container} role="dialog" aria-label="Overlay" tabIndex={-1}>
      {children ?? (
        <>
          <button type="button">First</button>
          <button ref={second} type="button">Second</button>
          <button type="button">Last</button>
        </>
      )}
    </div>
  );
}

function Page({ open, onClose, initial }: { open: boolean; onClose?: () => void; initial?: 'second' }) {
  return (
    <>
      <button type="button">Before</button>
      <Overlay open={open} onClose={onClose} initial={initial} />
      <button type="button">After</button>
    </>
  );
}

const button = (name: string) => screen.getByRole('button', { name });

describe('useFocusTrap', () => {
  it('focuses the container on open, or initialFocusRef when given', () => {
    const { unmount } = render(<Page open />);
    expect(screen.getByRole('dialog')).toHaveFocus();
    unmount();
    render(<Page open initial="second" />);
    expect(button('Second')).toHaveFocus();
  });

  it('wraps Tab from the last element to the first and Shift+Tab from the first to the last', async () => {
    const user = userEvent.setup();
    render(<Page open />);
    button('Last').focus();
    await user.tab();
    expect(button('First')).toHaveFocus();
    await user.tab({ shift: true });
    expect(button('Last')).toHaveFocus();
  });

  it('lets Tab move normally between inner elements', async () => {
    const user = userEvent.setup();
    render(<Page open />);
    button('First').focus();
    await user.tab();
    expect(button('Second')).toHaveFocus();
  });

  it('keeps focus inside when Tab or Shift+Tab is pressed while the container itself has focus', async () => {
    // Opening without initialFocusRef focuses the container (tabIndex -1).
    // Shift+Tab from there used to fall through to the browser and land on
    // the page behind the modal.
    const user = userEvent.setup();
    const { unmount } = render(<Page open />);
    await user.tab({ shift: true });
    expect(button('Last')).toHaveFocus();
    unmount();
    render(<Page open />);
    await user.tab();
    expect(button('First')).toHaveFocus();
  });

  it('pulls focus back inside when it has escaped the overlay', async () => {
    const user = userEvent.setup();
    render(<Page open />);
    button('After').focus();
    await user.tab();
    expect(button('First')).toHaveFocus();
  });

  it('closes on Escape and stops the key reaching outer handlers', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const outer = vi.fn();
    document.addEventListener('keydown', outer);
    try {
      render(<Page open onClose={onClose} />);
      await user.keyboard('{Escape}');
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(outer).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', outer);
    }
  });

  it('returns focus to the element that opened it when it closes', () => {
    const { rerender } = render(<Page open={false} />);
    button('Before').focus();
    rerender(<Page open />);
    expect(screen.getByRole('dialog')).toHaveFocus();
    rerender(<Page open={false} />);
    expect(button('Before')).toHaveFocus();
  });

  it('does nothing while closed: no focus move, Escape ignored', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Page open={false} onClose={onClose} />);
    button('Before').focus();
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    expect(button('Before')).toHaveFocus();
  });

  it('leaves Tab alone when the overlay holds nothing focusable', async () => {
    const user = userEvent.setup();
    render(<Overlay open><p>Read only</p></Overlay>);
    expect(screen.getByRole('dialog')).toHaveFocus();
    await user.tab();
    // Nothing to trap into; the key is not swallowed.
    expect(screen.getByRole('dialog')).not.toHaveFocus();
  });
});

describe('focusableWithin', () => {
  it('lists enabled, rendered controls in DOM order and skips disabled, tabindex -1 and hidden ones', () => {
    render(
      <div data-testid="root">
        <a href="#x">Link</a>
        <a>No href</a>
        <button type="button" disabled>Disabled</button>
        <input aria-label="Field" />
        <span tabIndex={-1}>Skipped</span>
        <span tabIndex={0}>Custom</span>
        <div hidden><button type="button">Hidden</button></div>
        <textarea aria-label="Notes" disabled />
        <select aria-label="Pick"><option>a</option></select>
      </div>,
    );
    const names = focusableWithin(screen.getByTestId('root')).map((el) => el.getAttribute('aria-label') ?? el.textContent);
    expect(names).toEqual(['Link', 'Field', 'Custom', 'Pick']);
  });
});
