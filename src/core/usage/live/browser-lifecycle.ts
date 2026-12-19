import { lstat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { nodeAppIdleMs } from '../../drive/nodes/app-lifecycle.js';
import { openUsageBrowserSession, profileDirAllowed, usageBrowserDir, type BrowserLauncher, type BrowserSession,
  type UsageBrowserSessionResult } from './browser.js';

/** A watch can wait for hours between reads. Its hidden browser exists only around actual page use. */
export async function openLifecycleUsageBrowser(options: {
  home: string; headed: boolean; launch?: BrowserLauncher; idleMs?: number; onUnavailable?: () => void;
}): Promise<UsageBrowserSessionResult> {
  const profile = usageBrowserDir(options.home);
  if (!profileDirAllowed(profile, options.home)) return { ok: false, reason: 'profile-refused' };
  const open = async (): Promise<UsageBrowserSessionResult> => {
    for (const path of [dirname(profile), profile]) {
      try { if (!(await lstat(path)).isDirectory()) return { ok: false, reason: 'profile-refused' }; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { ok: false, reason: 'unavailable' }; }
    }
    return openUsageBrowserSession(options);
  };
  if (options.headed) return open();
  let reportedUnavailable = false;
  let retryAfter = 0;
  const session = idleBrowserSession(async () => {
    if (Date.now() < retryAfter) throw new Error('Usage browser unavailable');
    const opened = await open();
    if (!opened.ok) {
      retryAfter = Date.now() + 30_000;
      if (!reportedUnavailable) options.onUnavailable?.();
      reportedUnavailable = true;
      throw new Error('Usage browser unavailable');
    }
    reportedUnavailable = false;
    return opened.session;
  }, options.idleMs ?? nodeAppIdleMs());
  return { ok: true, session };
}

function idleBrowserSession(launch: () => Promise<BrowserSession>, idleMs: number): BrowserSession {
  let session: Promise<BrowserSession> | undefined;
  let closing: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = 0;
  let closed = false;
  const closeBrowser = (): Promise<void> => {
    clearTimeout(timer);
    const current = session;
    session = undefined;
    if (current) closing = current.then(browser => browser.close()).catch(() => undefined);
    return closing ?? Promise.resolve();
  };
  const release = () => {
    if (--active === 0 && session && !closed) timer = setTimeout(() => { void closeBrowser(); }, idleMs).unref();
  };
  return {
    async newPage() {
      if (closed) throw new Error('Usage browser session closed');
      clearTimeout(timer);
      active++;
      try {
        session ??= (closing ?? Promise.resolve()).then(launch).catch(error => { session = undefined; throw error; });
        const page = await (await session).newPage();
        let released = false;
        return {
          goto: (url, timeoutMs) => page.goto(url, timeoutMs), url: () => page.url(), visibleText: page.visibleText.bind(page),
          async close() {
            if (released) return;
            released = true;
            try { await page.close(); } finally { release(); }
          },
        };
      } catch (error) { release(); throw error; }
    },
    async close() { closed = true; await closeBrowser(); },
  };
}

