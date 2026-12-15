import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { totalmem } from 'node:os';
import { basename, join } from 'node:path';
import type { NodeAppStatus } from './app-status.js';
import { KNOWN_APPS, parseLsLastActivation } from '../../apps-known.js';
import { ashlrHome } from '../../cloud/store.js';
import { acquireLocalStoreLock, releaseLocalStoreLock } from '../../fleet/local-store-lock.js';
import { canonicalPath, privateDirectory } from '../../universe/artifacts.js';
import { writePrivateFileAtomically } from '../../util/private-file-write.js';
import { readStableRegularFile } from '../../util/stable-file-read.js';

const EXTRA_APPS = [
  ['claude-duet', ['Claude Duet.app']], ['slack', ['Slack.app']], ['chrome', ['Google Chrome.app']],
  ['lm-studio', ['LM Studio.app']], ['ollama', ['Ollama.app']], ['docker', ['Docker.app']], ['grok', ['Grok.app', 'Grok Bot.app']],
] as const;
const bundles = new Map<string, readonly string[]>([...KNOWN_APPS.map(app => [app.id, app.bundles] as const), ...EXTRA_APPS]);

export const nodeAppIdleMs = (ram = totalmem()): number => (ram < 16 * 1024 ** 3 ? 3 : 10) * 60_000;
interface AppProcess { pid: number; startedAt: number; path: string; frontmost?: boolean }
interface OwnedApp extends AppProcess { lastUse: number; users: Record<string, number> }
export type AppOwnership = Record<string, OwnedApp>;
export interface NodeAppDriver {
  list(): AppProcess[];
  launch(id: string): AppProcess | null;
  lastFocused(app: AppProcess): number | null | undefined;
  quit(app: AppProcess): boolean;
}

function sameProcess(left: AppProcess | undefined, right: AppProcess): boolean {
  return left?.pid === right.pid && left.startedAt === right.startedAt && left.path === right.path;
}
function appMatches(id: string, app: AppProcess): boolean { return bundles.get(id)?.includes(basename(app.path)) === true; }

export function createNodeAppLifecycle(deps: {
  driver: NodeAppDriver;
  transaction: <T>(fn: (state: AppOwnership) => T) => T;
  now?: () => number;
  idleMs?: number;
  processAlive?: (pid: number) => boolean;
}) {
  const now = deps.now ?? Date.now;
  const idleMs = deps.idleMs ?? nodeAppIdleMs();
  return {
    acquire(id: string, mayLaunch: () => boolean): (() => void) | null {
      // These two desktop apps stay under their existing owner controls.
      if (!bundles.has(id) || id === 'phantom' || id === 'chrome') throw new Error('App is outside lifecycle control');
      const lease = randomUUID();
      const tracked = deps.transaction(state => {
        // An already available external server needs no AppKit access. The
        // transaction still waits for any concurrent launch to record ownership.
        const coldAllowed = state[id] ? undefined : mayLaunch();
        if (coldAllowed === false) return false;
        const running = deps.driver.list().filter(app => appMatches(id, app));
        let owned = running.find(app => sameProcess(state[id], app)) ? state[id] : undefined;
        if (!owned && !running.length && (coldAllowed ?? mayLaunch())) {
          const started = deps.driver.launch(id);
          if (started && appMatches(id, started)) owned = state[id] = { ...started, lastUse: now(), users: {} };
        }
        if (!owned) return false;
        owned.users[lease] = process.pid;
        return true;
      });
      if (!tracked) return null;
      return () => {
        deps.transaction(state => {
          const owned = state[id];
          if (owned && Object.hasOwn(owned.users, lease)) {
            delete owned.users[lease];
            owned.lastUse = now();
          }
        });
      };
    },
    sweep(): void {
      deps.transaction(state => {
        if (!Object.keys(state).length) return;
        const running = deps.driver.list();
        for (const [id, owned] of Object.entries(state)) {
          const current = running.find(app => sameProcess(owned, app));
          if (!current) { delete state[id]; continue; }
          for (const [lease, pid] of Object.entries(owned.users)) {
            if (!(deps.processAlive ?? processAlive)(pid)) { delete owned.users[lease]; owned.lastUse = now(); }
          }
          if (current.frontmost || Object.keys(owned.users).length || now() - owned.lastUse < idleMs) continue;
          const focus = deps.driver.lastFocused(owned);
          // LaunchServices reports activation to whole seconds.
          if (focus === undefined || focus !== null && now() - focus < idleMs + 1_000) continue;
          if (deps.driver.quit(owned)) delete state[id];
        }
      });
    },
    status(state: AppOwnership): NodeAppStatus[] {
      const running = deps.driver.list();
      return [...bundles.keys()].flatMap(id => {
        const apps = running.filter(app => appMatches(id, app));
        if (!apps.length) return [];
        const owned = state[id];
        const launchedByPhantom = apps.some(app => sameProcess(owned, app));
        const focus = launchedByPhantom && owned ? deps.driver.lastFocused(owned) : undefined;
        const inUse = apps.some(app => app.frontmost) || launchedByPhantom && owned && Object.keys(owned.users).length > 0;
        let idleSeconds = inUse ? 0 : null;
        if (!inUse && focus !== undefined && owned) {
          idleSeconds = Math.max(0, Math.floor((now() - Math.max(owned.lastUse, focus ?? 0)) / 1000));
        }
        return [{ id, launchedByPhantom, idleSeconds }];
      });
    },
  };
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

// NSRunningApplication.terminate requests a normal quit. The same AppKit call
// verifies the launch identity and checks the current frontmost app immediately before it.
const APPKIT = `
ObjC.import('AppKit');
function identity(app) {
  if (!app || app.isNil() || app.bundleURL.isNil() || app.launchDate.isNil()) return null;
  return { pid: app.processIdentifier, startedAt: app.launchDate.timeIntervalSince1970,
    path: ObjC.unwrap(app.bundleURL.path), frontmost: !!app.isActive };
}
function run(argv) {
  const ws = $.NSWorkspace.sharedWorkspace;
  const apps = ws.runningApplications;
  const rows = [];
  for (let i = 0; i < apps.count; i++) {
    const row = identity(apps.objectAtIndex(i));
    if (row) rows.push(row);
  }
  const [verb, path, pid, startedAt] = argv;
  if (verb === 'list') return JSON.stringify(rows);
  if (verb === 'launch') {
    if (rows.some(row => row.path.split('/').pop() === path.split('/').pop())) return 'null';
    // WithoutAddingToRecents | WithoutActivation | NewInstance | AndHide.
    // NewInstance ensures LaunchServices cannot return a racing, user-launched instance.
    const app = ws.launchApplicationAtURLOptionsConfigurationError($.NSURL.fileURLWithPath(path),
      0x00180300, $.NSDictionary.dictionary, null);
    return JSON.stringify(identity(app));
  }
  const front = identity(ws.frontmostApplication);
  if (!front || front.pid === Number(pid)) return 'false';
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(pid));
  const current = identity(app);
  return JSON.stringify(!!current && current.path === path && current.startedAt === Number(startedAt) && !app.isActive && !!app.terminate);
}`;

function command(file: string, args: string[]): string {
  const result = spawnSync(file, args, { encoding: 'utf8', timeout: 5_000, maxBuffer: 512 * 1024,
    env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' } });
  if (result.status !== 0 || result.error) throw new Error('Mac app state unavailable');
  return result.stdout.trim();
}
const appKit = (...args: string[]): unknown => JSON.parse(command('/usr/bin/osascript', ['-l', 'JavaScript', '-e', APPKIT, ...args]));
const macDriver: NodeAppDriver = {
  list: () => appKit('list') as AppProcess[],
  launch(id) {
    for (const name of bundles.get(id) ?? []) {
      const path = join('/Applications', name);
      try { if (!lstatSync(path).isDirectory()) continue; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
      return appKit('launch', path) as AppProcess | null;
    }
    return null;
  },
  lastFocused(app) {
    try {
      const asn = command('/usr/bin/lsappinfo', ['find', `pid=${app.pid}`]);
      if (!/^ASN:[0-9a-fx-]+:?$/i.test(asn)) return undefined;
      const result = parseLsLastActivation(command('/usr/bin/lsappinfo', ['info', '-only', 'lastActivationTime', asn]));
      return result.state === 'at' ? result.ms : result.state === 'never' ? null : undefined;
    } catch { return undefined; }
  },
  quit: app => appKit('quit', app.path, String(app.pid), String(app.startedAt)) === true,
};

const stateDirectory = () => join(canonicalPath(ashlrHome()), 'node-apps');
const STORE_LIMIT = 256 * 1024;
function readState(root: string): AppOwnership {
  const file = join(root, 'ownership.json');
  try { lstatSync(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.create(null) as AppOwnership; throw error; }
  const read = readStableRegularFile(file, { anchorPath: root, maxFileBytes: STORE_LIMIT, remainingBytes: STORE_LIMIT });
  if (!read.ok) throw new Error('App ownership unavailable');
  let value: AppOwnership;
  try { value = JSON.parse(read.text) as AppOwnership; }
  catch { throw new Error('App ownership unavailable'); }
  if (!value || Array.isArray(value) || typeof value !== 'object' || Object.entries(value).some(([id, app]) =>
    !bundles.has(id) || id === 'phantom' || id === 'chrome' || !app || typeof app.path !== 'string' ||
    !appMatches(id, app) || app.path !== join('/Applications', basename(app.path)) ||
    !Number.isSafeInteger(app.pid) || app.pid < 1 || !Number.isFinite(app.startedAt) ||
    !Number.isFinite(app.lastUse) || !app.users || Array.isArray(app.users) || typeof app.users !== 'object' ||
    Object.values(app.users).some(pid => !Number.isSafeInteger(pid) || pid < 1))) throw new Error('App ownership unavailable');
  return Object.assign(Object.create(null) as AppOwnership, value);
}

const lifecycle = createNodeAppLifecycle({ driver: macDriver, transaction: fn => {
  const root = privateDirectory(stateDirectory());
  const lock = acquireLocalStoreLock(join(root, 'ownership.lock'), 1_000, { anchorPath: root, exactPrivateStorage: true });
  if (!lock) throw new Error('App lifecycle is busy');
  try {
    const state = readState(root);
    const before = JSON.stringify(state);
    const result = fn(state);
    const after = JSON.stringify(state);
    if (before !== after) writePrivateFileAtomically(join(root, `${randomUUID()}.tmp`), join(root, 'ownership.json'), after,
      { anchorPath: root, label: 'Node app ownership' });
    return result;
  } finally { releaseLocalStoreLock(lock); }
} });

export function acquireNodeApp(id: string, mayLaunch: () => boolean): (() => void) | null {
  return process.platform === 'darwin' ? lifecycle.acquire(id, mayLaunch) : null;
}
let nextSweep = 0;
export function sweepNodeApps(): void {
  if (process.platform !== 'darwin' || Date.now() < nextSweep) return;
  nextSweep = Date.now() + 30_000;
  try {
    lstatSync(join(stateDirectory(), 'ownership.json'));
    lifecycle.sweep();
  } catch { /* A missing or unreadable observation cannot justify a quit. */ }
}
export function readNodeApps(): NodeAppStatus[] | undefined {
  if (process.platform !== 'darwin') return undefined;
  try { return lifecycle.status(readState(stateDirectory())); }
  catch { return undefined; }
}
