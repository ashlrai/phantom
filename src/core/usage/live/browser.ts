/**
 * Dedicated usage browser. One persistent profile under ~/.ashlr-runs/usage-browser/,
 * used only to open the provider usage pages and read their visible text.
 *
 * Boundaries, enforced by the narrow interface below: the driver can navigate,
 * report the current URL and return the rendered body text. It has no cookie,
 * storage-state, token, keychain or file access, and the profile path may not be
 * a Codex home. Sign-in is done by the operator in this browser, the normal way.
 */
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { isCodexHomePath } from '../resource-usage-types.js';
import { readVisibleUsage } from '../../pools/session-readers.js';
import type { SessionDriver } from '../../pools/types.js';
import { bindingWindow, needsSignin, type UsageSite, type VisibleWindow } from './sites.js';

export interface BrowserPage {
  goto(url: string, timeoutMs: number): Promise<void>;
  url(): string;
  /** Rendered text of the page body, as a person would see it. */
  visibleText(timeoutMs?: number): Promise<string>;
  close(): Promise<void>;
}
export interface BrowserSession { newPage(): Promise<BrowserPage>; close(): Promise<void> }
export type BrowserLauncher = (profileDir: string, options: { headless: boolean }) => Promise<BrowserSession>;

export function usageBrowserDir(home = homedir()): string { return join(home, '.ashlr-runs', 'usage-browser'); }

/** Return `value` only when it is an absolute path, otherwise undefined. */
export function absolutePathOrUndefined(value: string | undefined): string | undefined {
  return typeof value === 'string' && isAbsolute(value) ? value : undefined;
}

/** The profile must be the usage browser dir (or a child), never a Codex home or other app profile. */
export function profileDirAllowed(dir: string, home = homedir()): boolean {
  if (!isAbsolute(dir) || /[\0\r\n]/.test(dir)) return false;
  const norm = resolve(dir);
  if (isCodexHomePath(norm)) return false;
  const root = usageBrowserDir(home);
  return norm === root || norm.startsWith(`${root}/`);
}

export type UsageBrowserSessionResult =
  | { ok: true; session: BrowserSession }
  | { ok: false; reason: 'profile-refused' | 'unavailable' };

/** Validate, initialize, and launch the dedicated usage browser profile for CLI runners. */
export async function openUsageBrowserSession(options: {
  home: string;
  headed: boolean;
  launch?: BrowserLauncher;
}): Promise<UsageBrowserSessionResult> {
  const dir = usageBrowserDir(options.home);
  if (!profileDirAllowed(dir, options.home)) return { ok: false, reason: 'profile-refused' };
  try {
    const parent = join(options.home, '.ashlr-runs');
    await mkdir(parent, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    const parentStat = await lstat(parent);
    if (!parentStat.isDirectory() || (process.getuid && parentStat.uid !== process.getuid()) ||
        (process.platform !== 'win32' && (parentStat.mode & 0o022) !== 0)) {
      return { ok: false, reason: 'profile-refused' };
    }
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const stat = await lstat(dir);
    if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid()) ||
        (process.platform !== 'win32' && (stat.mode & 0o022) !== 0) ||
        await realpath(dir) !== join(await realpath(options.home), '.ashlr-runs', 'usage-browser')) {
      return { ok: false, reason: 'profile-refused' };
    }
    const session = await (options.launch ?? playwrightLauncher)(dir, { headless: !options.headed });
    return { ok: true, session };
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
}

export type SiteReading =
  | { status: 'ok'; site: UsageSite['id']; used: number; limit: number; unit: 'percent' | 'acu'; resetAt: string | null; observedAt: string }
  | { status: 'needs-signin'; site: UsageSite['id']; label: string; url: string }
  | { status: 'unreadable'; site: UsageSite['id']; reason: 'navigation-failed' | 'no-visible-numbers' };

/** Adapt the dedicated browser or a hidden desktop backend to the connector boundary. */
export function sessionDriver(session: BrowserSession, timeoutMs = 12_000): SessionDriver {
  return {
    async visibleText(url) {
      let page: BrowserPage | undefined;
      try {
        const target = new URL(url);
        if (target.protocol !== 'https:' || target.username || target.password) return { status: 'error' };
        page = await session.newPage();
        await page.goto(url, timeoutMs);
        const onUsagePage = () => {
          const landed = new URL(page!.url());
          return landed.origin === target.origin && !needsSignin({ hosts: [target.hostname] }, landed.href, '', []);
        };
        if (!onUsagePage()) return { status: 'needs-signin' };
        const text = await page.visibleText(Math.min(5_000, timeoutMs));
        if (!onUsagePage()) return { status: 'needs-signin' };
        return text.length <= 200_000 ? { status: 'ok', text } : { status: 'error' };
      } catch {
        return { status: 'error' };
      } finally {
        try { await page?.close(); } catch { /* best effort */ }
      }
    },
  };
}

/** Compatibility projection for the existing usage sensor and resource-live sources. */
export async function readSite(site: UsageSite, session: BrowserSession, nowMs: number, timeoutMs = 30_000): Promise<SiteReading> {
  const result = await readVisibleUsage(sessionDriver(session, timeoutMs),
    { kind: 'session', url: site.url, pattern: site.unit === 'acu' ? 'acu-pair' : 'percent-used' }, nowMs);
  if (result.status === 'needs-signin') {
    return { status: 'needs-signin', site: site.id, label: site.label, url: site.url };
  }
  const win = result.status === 'ok' ? bindingWindow(result.windows.filter((w): w is VisibleWindow => w.limit !== null)) : null;
  if (!win) {
    return {
      status: 'unreadable', site: site.id,
      reason: result.status === 'error' ? 'navigation-failed' : 'no-visible-numbers',
    };
  }
  return { status: 'ok', site: site.id, used: win.used, limit: win.limit, unit: site.unit,
    resetAt: win.resetAt, observedAt: new Date(nowMs).toISOString() };
}

/** Optional Playwright driver. Playwright is not a Phantom dependency; absent means no browser pass. */
export const playwrightLauncher: BrowserLauncher = async (profileDir, options) => {
  if (!profileDirAllowed(profileDir)) throw new Error('Usage browser profile path refused');
  const name = 'playwright';
  const pw = await import(name) as { chromium: { launchPersistentContext(dir: string, o: object): Promise<{
    newPage(): Promise<{ goto(u: string, o: object): Promise<unknown>; url(): string; innerText(s: string, o: object): Promise<string>; close(): Promise<void> }>;
    close(): Promise<void> }> } };
  const context = await pw.chromium.launchPersistentContext(profileDir, { headless: options.headless, timeout: 8_000,
    chromiumSandbox: true, acceptDownloads: false });
  return {
    async newPage() {
      const page = await context.newPage();
      return {
        goto: async (url, timeoutMs) => { await page.goto(url, { waitUntil: 'networkidle', timeout: timeoutMs }); },
        url: () => page.url(),
        visibleText: (timeout = 5_000) => page.innerText('body', { timeout }),
        close: () => page.close(),
      };
    },
    close: () => context.close(),
  };
};
