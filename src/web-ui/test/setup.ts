import '@testing-library/jest-dom/vitest';
import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';

// vitest.config.web.ts doesn't set `test.globals: true`, so
// @testing-library/react's own auto-cleanup (which detects a global
// `afterEach`) never registers. Do it explicitly so each test starts with
// an empty document instead of accumulating every previous test's render
// output in the same file.
afterEach(() => {
  cleanup();
});

// jsdom has no ResizeObserver; several primitives (command palette list
// virtualization guard, sticky headers) probe for it defensively. Stub a
// no-op so those code paths exercise their real branches under test instead
// of silently short-circuiting on `typeof ResizeObserver === 'undefined'`.
if (typeof globalThis.ResizeObserver === 'undefined') {
  class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = ResizeObserverStub;
}

// jsdom doesn't implement scrollIntoView; the command palette and keyboard
// nav call it when moving selection.
if (typeof Element.prototype.scrollIntoView !== 'function') {
  Element.prototype.scrollIntoView = () => {};
}

// Node >=25 ships an experimental `localStorage`/`sessionStorage` global. With
// no usable --localstorage-file it is a defined object whose Storage methods
// are all absent — not undefined — so Vitest's jsdom environment skips
// populating the key and tests get the inert stub (`setItem is not a function`).
// Re-point both globals at the JSDOM instance's own storage whenever the
// current global cannot serve Storage calls — a no-op where Node's stub is
// absent or a working Storage is already installed.
const jsdomWindow = (globalThis as { jsdom?: { window?: Pick<Window, 'localStorage' | 'sessionStorage'> } }).jsdom?.window;
for (const key of ['localStorage', 'sessionStorage'] as const) {
  const current = globalThis[key] as Storage | undefined;
  const usable = typeof current?.getItem === 'function' && typeof current?.setItem === 'function' && typeof current?.clear === 'function';
  if (jsdomWindow && !usable && typeof jsdomWindow[key] !== 'undefined') {
    Object.defineProperty(globalThis, key, {
      get: () => jsdomWindow[key],
      configurable: true,
    });
  }
}
