import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMutationToken, clearReadSession, forgetRememberedTokens, getAuthSnapshot, getMutationToken, hasMutationHold, markCheckComplete, renewReadSession } from '../data/auth-store.js';
import { ApiError, apiGet, apiPost } from '../data/client.js';
import { MutationTokenDialog } from '../components/auth/MutationTokenDialog.js';
import { evictAll } from '../data/cache.js';
import { MockEventSource, verseFetch } from '../routes/verse/fixtures.test-support.js';
import * as verseQueries from '../routes/verse/verse-queries.js';
import { resetVerseStore } from '../routes/verse/verse-store.js';
import { reloadVerseUiForTest, resetVerseUi, VERSE_UI_STORAGE_KEY } from '../routes/verse/verse-ui-store.js';
import { isScopedConsolePath, isVerseConsolePath } from './console-mode.js';
import { listenForSidecarRestart, SIDECAR_RESTARTED_EVENT } from './sidecar-restart.js';
import { preloadVerseFirstPaint, preloadVerseFonts, PhantomConsoleApp } from './VerseConsoleApp.js';

const READ = 'c'.repeat(64);
const MUT = 'd'.repeat(64);

// Execute the JavaScript selected by the real native existing-window branch.
// Rust owns JSON encoding (also covered by its compiled tests); the format
// expansion here uses only disposable fixture tokens and the actual source
// template, so dropping the native event reproduces the stuck gate.
const nativeMain = readFileSync(resolve('desktop/src-tauri/src/main.rs'), 'utf8');
const nativeShell = readFileSync(resolve('desktop/src-tauri/src/shell_contract.js'), 'utf8');
function nativeExistingWindowScript(tokens: { readToken: string; token?: string } | null): string | null {
  const start = nativeMain.indexOf('if let Some(existing) = handle2.get_webview_window(MAIN_WINDOW_LABEL)');
  const branch = nativeMain.slice(start, nativeMain.indexOf('let Some(builder)', start));
  if (branch.includes('existing.eval(&script)')) {
    return `var __ASHLR_SHELL_CONFIG = ${JSON.stringify({ origin: 'http://127.0.0.1:7777', tokens, desktop: null })};\n${nativeShell}`;
  }
  if (!branch.includes('existing.eval(token_script)') || !nativeMain.includes('let existing_tokens = startup.map(token_handoff_script);')) {
    throw new Error('Unknown native existing-window script path');
  }
  if (tokens === null) return null;
  const body = nativeMain.slice(nativeMain.indexOf('fn token_handoff_script('), nativeMain.indexOf('/// Give a restarted sidecar'));
  const literal = body.match(/format!\(\s*("(?:\\[\s\S]|[^"\\])*")/)?.[1];
  if (!literal) throw new Error('Missing native token script template');
  const template = JSON.parse(literal.replace(/\\\r?\n\s*/g, '')) as string;
  const fields: Record<string, string> = { origin: JSON.stringify('http://127.0.0.1:7777'), tokens: JSON.stringify({ ...tokens, token: tokens.token ?? null }), event: JSON.stringify(SIDECAR_RESTARTED_EVENT) };
  return template.replace(/\{\{|\}\}|\{(origin|tokens|event)\}/g, (match, field: string) => field ? fields[field]! : match === '{{' ? '{' : '}');
}
function runNativeExistingWindow(tokens: { readToken: string; token?: string } | null, origin = 'http://127.0.0.1:7777'): void {
  const script = nativeExistingWindowScript(tokens);
  if (script === null) return;
  const nativeWindow = new Proxy(window, {
    get(target, property) {
      if (property === 'location') return { origin };
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set: (target, property, value) => Reflect.set(target, property, value),
  });
  new Function('window', 'CustomEvent', script)(nativeWindow, CustomEvent);
}

/**
 * Authentication reaches the shell's fresh Home workspace, not the gate.
 * This fixture explicitly resets the module-level UI store as well as storage.
 * Fresh installs start on Home; adopting tokens does not force a work mode.
 */
async function expectShellOnHome(): Promise<void> {
  const rail = await screen.findByRole('navigation', { name: 'Phantom sections' });
  expect(screen.getByRole('main')).toHaveAttribute('data-section', 'live');
  expect(within(rail).getByRole('button', { name: /^Chat/ })).not.toHaveAttribute('aria-current');
  expect(within(rail).getByRole('button', { name: /^Command/ })).not.toHaveAttribute('aria-current');
  const modes = screen.getByRole('navigation', { name: 'How you work' });
  expect(within(modes).getByRole('button', { name: 'Work with me' })).toHaveAttribute('aria-pressed', 'false');
  expect(within(modes).getByRole('button', { name: 'Work for me' })).toHaveAttribute('aria-pressed', 'false');
}

// The signed-in shell mounts once its first-paint chunks are in (or after a
// bounded wait); load them plus the lazy Fleet/DecisionInbox routes exercised
// below so cold transforms never eat findBy's timeout or race jsdom teardown.
beforeAll(async () => {
  const [{ firstPaintSurface }, { SECTION_MODULES }] = await Promise.all([
    import('./verse-first-paint.js'),
    import('../routes/verse/shell/section-modules.js'),
  ]);
  await Promise.all([
    firstPaintSurface(30_000),
    SECTION_MODULES['./sections/FleetSection.tsx']!(),
    import('../routes/verse/inbox/DecisionInbox.js'),
  ]);
}, 30_000);

beforeEach(() => {
  window.history.replaceState(null, '', '/verse/');
  localStorage.clear();
  evictAll();
  resetVerseStore();
  resetVerseUi();
  clearMutationToken();
  clearReadSession();
  forgetRememberedTokens();
  MockEventSource.reset();
  vi.stubGlobal('EventSource', MockEventSource);
  // auth-store's phase is module-level: every test starts on the gate, so the
  // injected-token path is exercised through SessionGate's own adoption.
  markCheckComplete(false);
  delete window.__ASHLR_TOKENS__;
});
afterEach(() => {
  act(() => markCheckComplete(false));
  vi.unstubAllGlobals();
  delete window.__ASHLR_TOKENS__;
  window.history.replaceState(null, '', '/');
});

describe('PhantomConsoleApp', () => {
  it('opens the decision inbox by desktop deep link and returns to the workspace', async () => {
    window.history.replaceState(null, '', '/verse/#/inbox');
    const net = verseFetch();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === '/api/inbox' ? Response.json({ pending: 0, proposals: [] }) : (net.fetch as typeof fetch)(input, init)));
    markCheckComplete(true);
    render(<PhantomConsoleApp />);
    expect(await screen.findByRole('heading', { name: 'Decision inbox' })).toBeInTheDocument();
    expect(await screen.findByText(/No pending decisions/)).toBeInTheDocument();
    act(() => {
      window.history.replaceState(null, '', '/verse/');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await expectShellOnHome();
  });

  it('is a scoped console on /verse', () => {
    expect(isVerseConsolePath('/verse')).toBe(true);
    expect(isVerseConsolePath('/verse/')).toBe(true);
    expect(isVerseConsolePath('/')).toBe(false);
    expect(isScopedConsolePath('/verse/')).toBe(true);
  });

  it('shows the Phantom session gate when the probe is unauthenticated', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => new Response(null, { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    render(<PhantomConsoleApp />);
    expect(await screen.findByRole('heading', { name: 'Connect to Phantom' })).toBeInTheDocument();
    expect(screen.getByText('phm console', { selector: 'pre' })).toBeInTheDocument();
    expect(screen.getByText(/Phantom only ever talks to the Phantom server/)).toBeInTheDocument();
    // No read session, no injected tokens: nothing is fetched until a token is pasted.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(MockEventSource.instances).toHaveLength(0);
  });

  it('adopts window.__ASHLR_TOKENS__ at load: read session established, mutation hold set, no dialog', async () => {
    const { fetch, state } = verseFetch();
    vi.stubGlobal('fetch', fetch);
    window.__ASHLR_TOKENS__ = { readToken: READ, token: MUT };
    render(<PhantomConsoleApp />);
    await expectShellOnHome();
    expect(screen.queryByRole('heading', { name: 'Connect to Phantom' })).not.toBeInTheDocument();
    const sessionCall = state.calls.find((c) => c.path === '/api/session')!;
    expect(sessionCall.method).toBe('POST');
    expect(sessionCall.headers['x-ashlr-token']).toBe(READ);
    await waitFor(() => expect(hasMutationHold()).toBe(true));
    expect(window.__ASHLR_TOKENS__).toBeUndefined();
    expect(Object.values(localStorage)).not.toContain(MUT);
    expect(Object.values(sessionStorage)).not.toContain(READ);
    expect(Object.values(sessionStorage)).not.toContain(MUT);
    // No unlock prompt shown once the hold exists.
    expect(screen.queryByText(/Actions locked/)).not.toBeInTheDocument();
  });

  it('adopts host tokens without changing the last saved Fleet workspace', async () => {
    const { fetch, state } = verseFetch();
    vi.stubGlobal('fetch', fetch);
    localStorage.setItem(VERSE_UI_STORAGE_KEY, JSON.stringify({
      version: 3, section: 'fleet', lastLaunchDay: '2026-09-01',
    }));
    reloadVerseUiForTest();
    window.__ASHLR_TOKENS__ = { readToken: READ, token: MUT };
    render(<PhantomConsoleApp />);

    const rail = await screen.findByRole('navigation', { name: 'Phantom sections' });
    expect(within(rail).getByRole('button', { name: /^Fleet/ })).toHaveAttribute('aria-current', 'page');
    expect(within(rail).getByRole('button', { name: /^Command/ })).not.toHaveAttribute('aria-current');
    const modes = screen.getByRole('navigation', { name: 'How you work' });
    expect(within(modes).getByRole('button', { name: 'Work for me' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(modes).getByRole('button', { name: 'Work with me' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('heading', { name: 'Connect to Phantom' })).not.toBeInTheDocument();
    expect(state.calls.find((c) => c.path === '/api/session')).toMatchObject({
      method: 'POST', headers: { 'x-ashlr-token': READ },
    });
  });
});

describe('desktop session IPC', () => {
  let previousUrl: string;
  const dom = (globalThis as unknown as { jsdom: { reconfigure(options: { url: string }): void } }).jsdom;

  beforeEach(() => {
    previousUrl = window.location.href;
    dom.reconfigure({ url: 'http://127.0.0.1:7777/verse/' });
    forgetRememberedTokens();
  });
  afterEach(() => {
    dom.reconfigure({ url: previousUrl });
    forgetRememberedTokens();
  });

  it('uses live IPC on a new document, not the old initialization script, and re-fetches on read and mutation 401s', async () => {
    const rotatedRead = 'a'.repeat(64);
    const rotatedMutation = 'b'.repeat(64);
    window.__ASHLR_TOKENS__ = { readToken: rotatedRead };
    const invoke = vi.fn().mockResolvedValue({ readToken: READ, token: MUT });
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
    const net = verseFetch();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === '/api/rejected' ? new Response(null, { status: 401 }) : (net.fetch as typeof fetch)(input, init)));

    render(<PhantomConsoleApp />);
    await expectShellOnHome();
    expect(window.__ASHLR_TOKENS__).toBeUndefined();
    expect(invoke).toHaveBeenCalledWith('desktop_session_tokens');
    expect(getMutationToken()).toBe(MUT);

    for (const reject of [
      () => apiGet('/api/rejected'),
      () => apiPost('/api/rejected', {}, rotatedMutation),
    ]) {
      invoke.mockResolvedValue({ readToken: rotatedRead, token: rotatedMutation });
      await act(async () => {
        await expect(reject()).rejects.toBeInstanceOf(ApiError);
        await expect(renewReadSession()).resolves.toBe(true);
      });
      expect(getMutationToken()).toBe(rotatedMutation);
      expect(getAuthSnapshot().phase).toBe('authenticated');
    }
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(net.state.calls.filter((call) => call.path === '/api/session').map((call) => call.headers['x-ashlr-token']))
      .toEqual([READ, rotatedRead, rotatedRead]);
    expect(Object.values(localStorage)).not.toContain(rotatedMutation);
    expect(Object.values(sessionStorage)).not.toContain(rotatedRead);
  });

  it('shows no paste field while waiting for a late host handoff, then reconnects on the restart event', async () => {
    const invoke = vi.fn().mockResolvedValue(null);
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
    vi.stubGlobal('fetch', verseFetch().fetch);
    render(<PhantomConsoleApp />);
    expect(await screen.findByRole('button', { name: 'Reconnect' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Read token')).not.toBeInTheDocument();
    invoke.mockResolvedValue({ readToken: READ, token: MUT });
    act(() => window.dispatchEvent(new Event(SIDECAR_RESTARTED_EVENT)));
    await expectShellOnHome();
    expect(getMutationToken()).toBe(MUT);
  });

  it('does not ask for a mutation token after a lock and cannot unlock a read-only sidecar', async () => {
    const invoke = vi.fn().mockResolvedValue({ readToken: READ, token: null });
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
    vi.stubGlobal('fetch', verseFetch().fetch);
    const onClose = vi.fn();
    const onUnlocked = vi.fn();
    render(<MutationTokenDialog open onClose={onClose} onUnlocked={onUnlocked} />);
    expect(screen.queryByLabelText('Mutation token')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect and unlock' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('read-only');
    expect(onUnlocked).not.toHaveBeenCalled();
    invoke.mockResolvedValue({ readToken: READ, token: MUT });
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect and unlock' }));
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledOnce());
    expect(onClose).toHaveBeenCalledOnce();
    expect(getMutationToken()).toBe(MUT);
  });
});

describe('font preloads (no "preloaded but not used" on the connect screen)', () => {
  const fontPreloads = (doc: Document) =>
    [...doc.head.querySelectorAll<HTMLLinkElement>('link[rel="preload"]')];
  let doc: Document;
  beforeEach(() => { doc = document.implementation.createHTMLDocument('preload'); });

  it('signed out: preloads only the UI face, as a CORS font fetch the CSS request matches', () => {
    preloadVerseFirstPaint(doc, false);
    const links = fontPreloads(doc);
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute('href')).toMatch(/AshlrSans-latin/);
    expect(links[0]!.as).toBe('font');
    expect(links[0]!.crossOrigin).toBe('anonymous');
    expect(links[0]!.type).toBe('font/woff2');
  });

  it('host tokens injected: the chat will paint, so both faces go at once — and never twice', () => {
    preloadVerseFirstPaint(doc, true);
    preloadVerseFirstPaint(doc, true);
    const hrefs = fontPreloads(doc).map((l) => l.getAttribute('href') ?? '');
    expect(hrefs).toHaveLength(2);
    expect(hrefs.some((h) => /SpaceGrotesk-latin/.test(h))).toBe(true);
  });

  it('the display face follows once signed in, idempotently', () => {
    preloadVerseFirstPaint(doc, false);
    preloadVerseFonts(doc, true);
    preloadVerseFonts(doc, true);
    expect(fontPreloads(doc)).toHaveLength(2);
  });

  it('the app adds the display face when the session turns out to be signed in', async () => {
    const { fetch } = verseFetch();
    vi.stubGlobal('fetch', fetch);
    window.__ASHLR_TOKENS__ = { readToken: READ, token: MUT };
    render(<PhantomConsoleApp />);
    await expectShellOnHome();
    const hrefs = [...document.head.querySelectorAll('link[rel="preload"]')].map((l) => l.getAttribute('href') ?? '');
    expect(hrefs.some((h) => /SpaceGrotesk-latin/.test(h))).toBe(true);
  });
});

describe('listenForSidecarRestart (desktop sidecar restart → immediate re-adoption)', () => {
  const READ2 = 'e'.repeat(64);
  const MUT2 = 'f'.repeat(64);
  const READ3 = '1'.repeat(64);

  // Adoption remembers host tokens in memory for the page's life; forget the
  // previous test's so the gate case really starts on the gate.
  beforeEach(async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
    await clearReadSession();
    vi.unstubAllGlobals();
    vi.stubGlobal('EventSource', MockEventSource);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function sessionPosts(calls: Array<{ path: string; method: string; headers: Record<string, string> }>): string[] {
    return calls.filter((c) => c.path === '/api/session' && c.method === 'POST').map((c) => c.headers['x-ashlr-token']!);
  }

  it('exchanges the restarted sidecar\'s tokens the moment the shell fires the event', async () => {
    const { fetch, state } = verseFetch();
    vi.stubGlobal('fetch', fetch);
    const invalidate = vi.spyOn(verseQueries, 'invalidateVerseLists');
    const target = new EventTarget();
    const dispose = listenForSidecarRestart(target as unknown as Window);
    // The shell's token_handoff_script: set the tokens, then fire the event.
    window.__ASHLR_TOKENS__ = { readToken: READ2, token: MUT2 };
    target.dispatchEvent(new CustomEvent(SIDECAR_RESTARTED_EVENT));
    await waitFor(() => expect(sessionPosts(state.calls)).toEqual([READ2]));
    await waitFor(() => expect(getMutationToken()).toBe(MUT2));
    expect(getAuthSnapshot().phase).toBe('authenticated');
    expect(window.__ASHLR_TOKENS__).toBeUndefined();
    // The restarted server may have interrupted turns: the lists are re-read.
    await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(1));
    dispose();
  });

  it('a restart during an exchange runs once more with the newest tokens instead of racing', async () => {
    const { fetch: base, state } = verseFetch();
    let release: (() => void) | null = null;
    const gated = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith('/api/session') && release === null) {
        await new Promise<void>((resolve) => { release = resolve; });
      }
      return (base as unknown as typeof fetch)(input, init);
    });
    vi.stubGlobal('fetch', gated);
    const target = new EventTarget();
    const dispose = listenForSidecarRestart(target as unknown as Window);
    window.__ASHLR_TOKENS__ = { readToken: READ2, token: MUT2 };
    target.dispatchEvent(new CustomEvent(SIDECAR_RESTARTED_EVENT));
    await waitFor(() => expect(release).not.toBeNull());
    window.__ASHLR_TOKENS__ = { readToken: READ3 };
    target.dispatchEvent(new CustomEvent(SIDECAR_RESTARTED_EVENT));
    target.dispatchEvent(new CustomEvent(SIDECAR_RESTARTED_EVENT));
    release!();
    await waitFor(() => expect(sessionPosts(state.calls)).toEqual([READ2, READ3]));
    dispose();
  });

  it('stops listening once disposed', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const target = new EventTarget();
    listenForSidecarRestart(target as unknown as Window)();
    window.__ASHLR_TOKENS__ = { readToken: READ2 };
    target.dispatchEvent(new CustomEvent(SIDECAR_RESTARTED_EVENT));
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('adopts late first native tokens after the watchdog already opened a tokenless gate', async () => {
    const { fetch, state } = verseFetch();
    vi.stubGlobal('fetch', fetch);
    render(<PhantomConsoleApp />);
    expect(await screen.findByRole('heading', { name: 'Connect to Phantom' })).toBeInTheDocument();
    expect(sessionPosts(state.calls)).toEqual([]);
    act(() => runNativeExistingWindow({ readToken: READ2, token: MUT2 }));
    await expectShellOnHome();
    expect(sessionPosts(state.calls)).toEqual([READ2]);
    expect(getMutationToken()).toBe(MUT2);
    expect(window.__ASHLR_TOKENS__).toBeUndefined();
  });

  it('late native read-only tokens authenticate without granting a mutation hold', async () => {
    const { fetch, state } = verseFetch();
    vi.stubGlobal('fetch', fetch);
    render(<PhantomConsoleApp />);
    expect(await screen.findByRole('heading', { name: 'Connect to Phantom' })).toBeInTheDocument();
    act(() => runNativeExistingWindow({ readToken: READ2 }));
    await expectShellOnHome();
    expect(sessionPosts(state.calls)).toEqual([READ2]);
    expect(getMutationToken()).toBeNull();
  });

  it('late native handoff refuses a foreign origin without a session exchange', async () => {
    const { fetch, state } = verseFetch();
    vi.stubGlobal('fetch', fetch);
    render(<PhantomConsoleApp />);
    expect(await screen.findByRole('heading', { name: 'Connect to Phantom' })).toBeInTheDocument();
    act(() => runNativeExistingWindow({ readToken: READ2 }, 'https://example.invalid'));
    await act(async () => { await Promise.resolve(); });
    expect(sessionPosts(state.calls)).toEqual([]);
    expect(window.__ASHLR_TOKENS__).toBeUndefined();
    expect(getAuthSnapshot().phase).toBe('unauthenticated');
  });

  it('an existing external server without a startup record receives no tokens or authority', async () => {
    const { fetch, state } = verseFetch();
    vi.stubGlobal('fetch', fetch);
    render(<PhantomConsoleApp />);
    expect(await screen.findByRole('heading', { name: 'Connect to Phantom' })).toBeInTheDocument();
    expect(nativeExistingWindowScript(null)).toBeNull();
    act(() => runNativeExistingWindow(null));
    await act(async () => { await Promise.resolve(); });
    expect(sessionPosts(state.calls)).toEqual([]);
    expect(getMutationToken()).toBeNull();
    expect(getAuthSnapshot().phase).toBe('unauthenticated');
  });

  it('replaces the session gate when the event lands while it is showing', async () => {
    const { fetch } = verseFetch();
    vi.stubGlobal('fetch', fetch);
    act(() => markCheckComplete(false));
    render(<PhantomConsoleApp />);
    expect(await screen.findByRole('heading', { name: 'Connect to Phantom' })).toBeInTheDocument();
    window.__ASHLR_TOKENS__ = { readToken: READ2, token: MUT2 };
    act(() => { window.dispatchEvent(new CustomEvent(SIDECAR_RESTARTED_EVENT)); });
    await expectShellOnHome();
    expect(screen.queryByRole('heading', { name: 'Connect to Phantom' })).not.toBeInTheDocument();
  });
});

describe('legacy Verse component names', () => {
  it('keeps VerseConsoleApp resolving to PhantomConsoleApp for external importers', async () => {
    const mod = await import('./VerseConsoleApp.js');
    expect(mod.VerseConsoleApp).toBe(mod.PhantomConsoleApp);
  });
});
