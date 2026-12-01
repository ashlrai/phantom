/**
 * hooks/arrow-nav.ts — roving-focus arrow-key navigation for a row of
 * controls (range pickers, series tiles, lane chips).
 *
 * Put `onKeyDown={arrowNavKeyDown}` on the container and mark each stop with
 * `data-nav-item`. Left/Up and Right/Down step (wrapping), Home/End jump.
 * Every stop stays in the Tab order, so this ADDS a faster path rather than
 * replacing Tab — nothing becomes unreachable if the handler is absent.
 */
import type { KeyboardEvent } from 'react';

export const NAV_ITEM_SELECTOR = '[data-nav-item]';

export function arrowNavKeyDown(event: KeyboardEvent<HTMLElement>): void {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(NAV_ITEM_SELECTOR)).filter(
    (el) => !(el as HTMLButtonElement).disabled,
  );
  const current = items.indexOf(event.target as HTMLElement);
  if (current === -1 || items.length < 2) return;
  let next: number;
  switch (event.key) {
    case 'ArrowRight':
    case 'ArrowDown':
      next = (current + 1) % items.length;
      break;
    case 'ArrowLeft':
    case 'ArrowUp':
      next = (current - 1 + items.length) % items.length;
      break;
    case 'Home':
      next = 0;
      break;
    case 'End':
      next = items.length - 1;
      break;
    default:
      return;
  }
  event.preventDefault();
  items[next]!.focus();
}
