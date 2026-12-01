import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { cmdDesktop, parseDesktopInstallArgs } from '../src/cli/desktop.js';
import { cmdDesktopOperator } from '../src/cli/desktop-operator.js';
import { desktopSessions } from '../src/core/desktop/desktop-sessions.js';
import { desktopOperatorTools } from '../src/core/desktop/operator-mcp.js';
import { deliverScreenshot, writeScreenshotFile } from '../src/core/desktop/operator-screenshot.js';
import {
  runDesktopOperator,
  scrubOperatorJson,
  type DesktopSurface,
  type DesktopWindow,
  type OperatorDeps,
  type RunningDesktopApp,
} from '../src/core/desktop/operator.js';
import {
  ACCESSIBILITY_PANE,
  ACCESSIBILITY_SETTINGS_URL,
  COMPUTER_DENIED_SETTINGS_TITLES,
  DESKTOP_OPERATOR_BUILD,
  DESKTOP_WRITE_BUNDLE_IDS,
  OPERATOR_ROSTER,
  SCREEN_RECORDING_PANE,
  SCREEN_RECORDING_SETTINGS_URL,
  operatorDenyReason,
} from '../src/core/desktop/operator-policy.js';
import { parseHelperPayload, resolveDesktopOperatorBinary } from '../src/core/desktop/operator-surface.js';
import { validateBusEnvelope } from '../src/core/fleet/bus-envelope.js';
import { listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { COMPUTER_TERMINAL_IDE_BUNDLES } from '../src/core/verse/computer-types.js';

const cursor: RunningDesktopApp = { name: 'Cursor', bundleId: 'com.todesktop.230313mzl4w4u92', pid: 11 };
const phantom: RunningDesktopApp = { name: 'Phantom', bundleId: 'ai.ashlr.desktop', pid: 12 };
const terminal: RunningDesktopApp = { name: 'Terminal', bundleId: 'com.apple.Terminal', pid: 13 };
const keychain: RunningDesktopApp = { name: 'Keychain Access', bundleId: 'com.apple.keychainaccess', pid: 14 };
const messages: RunningDesktopApp = { name: 'Messages', bundleId: 'com.apple.MobileSMS', pid: 15 };
const passwords: RunningDesktopApp = { name: '1Password', bundleId: 'com.1password.1password', pid: 16 };

const cursorWindow: DesktopWindow = {
  app: 'Cursor', bundleId: cursor.bundleId, title: 'Fix the roster', windowId: 4, focused: true, pid: cursor.pid,
};
const messagesWindow: DesktopWindow = {
  app: 'Messages', bundleId: messages.bundleId, title: 'Mason', windowId: 9, focused: false, pid: messages.pid,
};

function mockSurface(input: {
  apps?: RunningDesktopApp[];
  windows?: DesktopWindow[];
  grants?: { accessibility: boolean; screenRecording: boolean };
  order?: string[];
  text?: string;
} = {}): DesktopSurface {
  const order = input.order ?? [];
  const grants = input.grants ?? { accessibility: true, screenRecording: true };
  const apps = input.apps ?? [cursor, phantom, terminal, keychain, messages, passwords];
  const windows = input.windows ?? [cursorWindow, messagesWindow];
  return {
    async permissions() {
      order.push('permissions');
      return grants;
    },
    async listApps() {
      order.push('list');
      return { ok: true, value: apps };
    },
    async windows() {
      order.push('windows');
      return { ok: true, value: windows };
    },
    async focus() {
      order.push('focus');
      return { ok: true, value: { focused: true } };
    },
    async read() {
      order.push('read');
      return { ok: true, value: { source: 'ax', text: input.text ?? 'hello from Cursor', truncated: false, nodes: 3 } };
    },
    async scroll() {
      order.push('scroll');
      return { ok: true, value: { scrolled: true } };
    },
    async type() {
      order.push('type');
      return { ok: true, value: { typed: 4 } };
    },
    async click() {
      order.push('click');
      return { ok: true, value: { clicked: true } };
    },
    async screenshot() {
      order.push('screenshot');
      return { ok: true, value: { mime: 'image/png', base64: 'abc', width: 10, height: 8, ocrText: 'seen' } };
    },
  };
}

function deps(surface: DesktopSurface, extra: OperatorDeps = {}): OperatorDeps {
  return {
    platform: 'darwin',
    surface,
    killed: () => false,
    commsPaused: () => false,
    postIntent: () => { throw new Error('bus should stay idle for this call'); },
    id: () => 'desktop-op-test',
    ...extra,
  };
}

describe('desktop operator policy reuses computer-use rules', () => {
  it('keeps the permission URLs and settings titles aligned with the existing desktop path', () => {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const rust = readFileSync(join(root, 'desktop/src-tauri/src/computer.rs'), 'utf8');
    const swift = readFileSync(join(root, 'tools/desktop-operator/main.swift'), 'utf8');
    expect(rust).toContain(`"${ACCESSIBILITY_SETTINGS_URL}"`);
    expect(rust).toContain(`"${SCREEN_RECORDING_SETTINGS_URL}"`);
    expect(swift).toContain(`"${ACCESSIBILITY_PANE}"`);
    expect(swift).toContain(`"${SCREEN_RECORDING_PANE}"`);
    for (const title of COMPUTER_DENIED_SETTINGS_TITLES) expect(swift).toContain(`"${title}"`);
    expect(COMPUTER_TERMINAL_IDE_BUNDLES).toContain('com.todesktop.230313mzl4w4u92');
    expect(OPERATOR_ROSTER.map((app) => app.id)).toEqual(['phantom', 'devin', 'codex', 'claude', 'grok', 'cursor']);
    const writable = /let writableBundles = \[([\s\S]*?)\]/.exec(swift)?.[1] ?? '';
    const ids = [...writable.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect(ids).toEqual([...DESKTOP_WRITE_BUNDLE_IDS]);
    expect(ids).toContain('ai.ashlr.desktop');
  });

  it('never reads a fullscreen app through its title-bar strip', () => {
    // A native-fullscreen Phantom owns 1920x30 companion windows that come
    // first in z-order. Taking the first window captured a 1280x21 sliver and
    // reported a healthy app as hollow. The helper's own `self-test` op runs
    // the selection; this pins that every caller goes through it.
    const root = fileURLToPath(new URL('..', import.meta.url));
    const swift = readFileSync(join(root, 'tools/desktop-operator/main.swift'), 'utf8');
    const requireWindow = /func requireWindow\([\s\S]*?\n}\n/.exec(swift)?.[0] ?? '';
    expect(requireWindow).toContain('contentWindow(');
    expect(requireWindow).toContain('onScreenOnly: false');
    expect(requireWindow).not.toMatch(/rows\.first\b(?!\()/);
    expect(swift).toMatch(/case "windows":[\s\S]*?!isChromeStrip\(\$0\)/);
    // Role names alone are not text: an unpublished webview tree must reach OCR.
    expect(swift).toMatch(/case "read":[\s\S]*?if tree\.content == 0 \{/);
    // The macOS 15 SDK refuses the window-capture call without an older target.
    expect(DESKTOP_OPERATOR_BUILD).toContain('-target arm64-apple-macos13.0');
  });

  it('allows Cursor typing by exact bundle id, and Phantom by its exact bundle id, and keeps mail, chat, browsers and terminals read-only', () => {
    expect(operatorDenyReason({ name: 'Cursor', bundleId: 'com.todesktop.230313mzl4w4u92', verb: 'type' })).toBeNull();
    expect(operatorDenyReason({ name: 'Codex', bundleId: 'com.openai.codex', verb: 'click' })).toBeNull();
    expect(operatorDenyReason({ name: 'Codex', bundleId: 'com.openai.codex.helper', verb: 'type' })).toEqual(expect.any(String));
    expect(operatorDenyReason({ name: 'Phantom', bundleId: 'ai.ashlr.desktop', verb: 'read' })).toBeNull();
    expect(operatorDenyReason({ name: 'Phantom', bundleId: 'ai.ashlr.desktop', verb: 'screenshot' })).toBeNull();
    expect(operatorDenyReason({ name: 'Ashlr', bundleId: null, verb: 'read' })).toBeNull();
    for (const verb of ['type', 'click', 'focus', 'scroll'] as const) {
      expect(operatorDenyReason({ name: 'Phantom', bundleId: 'ai.ashlr.desktop', verb })).toBeNull();
      expect(operatorDenyReason({ name: 'Ashlr', bundleId: null, verb })).toEqual(expect.any(String));
      expect(operatorDenyReason({ name: 'Mail', bundleId: 'com.apple.mail', verb })).toEqual(expect.any(String));
      expect(operatorDenyReason({ name: 'Slack', bundleId: 'com.tinyspeck.slackmacgap', verb })).toEqual(expect.any(String));
      expect(operatorDenyReason({ name: 'Notes', bundleId: 'com.apple.Notes', verb })).toEqual(expect.any(String));
      expect(operatorDenyReason({ name: 'Safari', bundleId: 'com.apple.Safari', verb })).toEqual(expect.any(String));
      expect(operatorDenyReason({ name: 'Terminal', bundleId: 'com.apple.Terminal', verb })).toEqual(expect.any(String));
      expect(operatorDenyReason({ name: 'Cursor', bundleId: null, verb })).toEqual(expect.any(String));
    }
    expect(operatorDenyReason({ name: 'Terminal', bundleId: 'com.apple.Terminal', verb: 'read' })).toBeNull();
    expect(operatorDenyReason({ name: 'Mail', bundleId: 'com.apple.mail', verb: 'read' })).toBeNull();
    expect(operatorDenyReason({ name: 'Safari', bundleId: 'com.apple.Safari', verb: 'read' })).toBeNull();
    expect(operatorDenyReason({ name: 'Keychain Access', bundleId: 'com.apple.keychainaccess', verb: 'read' })).toEqual(expect.any(String));
    expect(operatorDenyReason({ name: 'Messages', bundleId: 'com.apple.MobileSMS', verb: 'read' })).toEqual(expect.any(String));
    expect(operatorDenyReason({ name: '1Password', bundleId: 'com.1password.1password', verb: 'read' })).toEqual(expect.any(String));
    expect(operatorDenyReason({ name: 'System Settings', bundleId: 'com.apple.systempreferences', windowTitle: 'Privacy & Security', verb: 'read' })).toEqual(expect.any(String));
  });
});

describe('runDesktopOperator', () => {
  it('lists apps and reads a window without posting a bus intent', async () => {
    const order: string[] = [];
    const surface = mockSurface({ order, text: 'hello from Cursor' });
    const listed = await runDesktopOperator({ verb: 'list-apps' }, deps(surface));
    const read = await runDesktopOperator({ verb: 'read', app: 'Cursor' }, deps(surface));
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      const apps = listed.data['apps'] as Array<{ name: string; operable: boolean }>;
      expect(apps.find((app) => app.name === 'Cursor')?.operable).toBe(true);
      expect(apps.find((app) => app.name === 'Keychain Access')?.operable).toBe(false);
    }
    expect(read).toMatchObject({ ok: true, verb: 'read', data: { text: 'hello from Cursor', source: 'ax', untrusted: true } });
    expect(order).toEqual(['permissions', 'list', 'permissions', 'list', 'read']);
  });

  it('distinguishes app policy from a global input hold without acting on apps', async () => {
    for (const [kill, paused, inputHold] of [
      [false, false, null],
      [false, true, 'comms_paused'],
      [true, true, 'killed'],
    ] as const) {
      const order: string[] = [];
      const surface = mockSurface({ order, apps: [
        cursor, phantom, terminal, keychain, { ...cursor, name: 'Cursor preview', bundleId: null },
      ] });
      const result = await runDesktopOperator({ verb: 'list-apps' },
        deps(surface, { killed: () => kill, commsPaused: () => paused }));
      expect(result).toMatchObject({ ok: true, data: { inputHold } });
      if (!result.ok) throw new Error('Expected desktop list');
      expect(result.data['apps']).toMatchObject([
        { name: 'Cursor', operable: true, appPolicy: { readAllowed: true, inputVerbs: ['focus', 'scroll', 'type', 'click'] } },
        { name: 'Phantom', operable: true, appPolicy: { readAllowed: true, inputVerbs: ['focus', 'scroll', 'type', 'click'] } },
        { name: 'Terminal', operable: true, appPolicy: { readAllowed: true, inputVerbs: [] } },
        { name: 'Keychain Access', operable: false, appPolicy: { readAllowed: false, inputVerbs: [] } },
        { name: 'Cursor preview', operable: false, appPolicy: { readAllowed: false, inputVerbs: [] } },
      ]);
      expect(order).toEqual(['permissions', 'list']);
    }
  });

  it('returns permission_required with the Accessibility pane and does not list apps', async () => {
    const order: string[] = [];
    const surface = mockSurface({ order, grants: { accessibility: false, screenRecording: true } });
    const result = await runDesktopOperator({ verb: 'list-apps' }, deps(surface));
    expect(result).toMatchObject({
      ok: false,
      code: 'permission_required',
      permission: 'accessibility',
      pane: ACCESSIBILITY_PANE,
      binary: 'desktop-operator',
    });
    expect(order).toEqual(['permissions']);
  });

  it('names the Screen Recording pane when a screenshot cannot be taken', async () => {
    const order: string[] = [];
    const surface = mockSurface({ order, grants: { accessibility: true, screenRecording: false } });
    const result = await runDesktopOperator({ verb: 'screenshot', app: 'Cursor' }, deps(surface));
    expect(result).toMatchObject({
      ok: false,
      code: 'permission_required',
      permission: 'screen_recording',
      pane: SCREEN_RECORDING_PANE,
      legacyPane: 'Screen Recording',
    });
    expect(order).toEqual(['permissions']);
  });

  it('posts a bus intent before type, and skips the write when the bus refuses', async () => {
    const order: string[] = [];
    const surface = mockSurface({ order });
    const posted: unknown[] = [];
    const secret = `sk-${'abcdefghijklmnopqrstuvwxyz'}`;
    const ok = await runDesktopOperator({ verb: 'type', app: 'Cursor', window: secret, text: secret }, deps(surface, {
      postIntent: (envelope) => {
        order.push('intent');
        posted.push(envelope);
        return { status: 'posted' };
      },
    }));
    expect(ok.ok).toBe(true);
    expect(order).toEqual(['permissions', 'list', 'intent', 'type']);
    const envelope = posted[0];
    expect(validateBusEnvelope(envelope).ok).toBe(true);
    const body = JSON.stringify(envelope);
    expect(body).not.toContain(secret);
    expect(body).toContain('desktop.intent');
    expect(body).toContain('[REDACTED]');

    const blocked: string[] = [];
    const second = mockSurface({ order: blocked });
    const refused = await runDesktopOperator({ verb: 'click', app: 'Cursor', x: 1, y: 2 }, deps(second, {
      postIntent: () => ({ status: 'unavailable' }),
    }));
    expect(refused).toMatchObject({ ok: false, code: 'intent_not_posted' });
    expect(blocked).toEqual(['permissions', 'list']);
  });

  it('stops writes when KILL is on or comms are paused, and still allows a read', async () => {
    const killedOrder: string[] = [];
    const killed = await runDesktopOperator({ verb: 'type', app: 'Cursor', text: 'hi' }, deps(mockSurface({ order: killedOrder }), {
      killed: () => true,
    }));
    expect(killed).toMatchObject({ ok: false, code: 'killed' });
    expect(killedOrder).toEqual([]);

    const pausedOrder: string[] = [];
    const paused = await runDesktopOperator({ verb: 'focus', app: 'Phantom' }, deps(mockSurface({ order: pausedOrder }), {
      commsPaused: () => true,
    }));
    expect(paused).toMatchObject({ ok: false, code: 'comms_paused' });
    expect(pausedOrder).toEqual([]);

    const read = await runDesktopOperator({ verb: 'read', app: 'Phantom' }, deps(mockSurface(), { killed: () => true }));
    expect(read.ok).toBe(true);
  });

  it('drives Phantom by its exact bundle id under the bus, KILL and comms-pause gates, and still reads it', async () => {
    const order: string[] = [];
    const surface = mockSurface({ order });
    const posted: unknown[] = [];
    const base = deps(surface, {
      postIntent: (envelope) => {
        posted.push(envelope);
        return { status: 'posted' };
      },
    });
    expect(await runDesktopOperator({ verb: 'click', app: 'Phantom', x: 10, y: 10 }, base)).toMatchObject({ ok: true });
    expect(posted).toHaveLength(1);
    expect(await runDesktopOperator({ verb: 'click', app: 'Phantom', x: 10, y: 10 }, { ...base, killed: () => true })).toMatchObject({ ok: false, code: 'killed' });
    expect(await runDesktopOperator({ verb: 'type', app: 'Phantom', text: 'x' }, { ...base, commsPaused: () => true })).toMatchObject({ ok: false, code: 'comms_paused' });
    expect(await runDesktopOperator({ verb: 'click', app: 'Phantom', x: 10, y: 10 }, { ...base, postIntent: () => ({ status: 'unavailable' }) })).toMatchObject({ ok: false, code: 'intent_not_posted' });
    // A display name alone never unlocks a write.
    const unnamed = deps(mockSurface({ apps: [{ name: 'Phantom', bundleId: null, pid: 40 }] }), { postIntent: () => ({ status: 'posted' }) });
    expect(await runDesktopOperator({ verb: 'click', app: 'Phantom', x: 1, y: 1 }, unnamed)).toMatchObject({ ok: false, code: 'denied' });
    expect(order.filter((step) => step === 'click')).toHaveLength(1);
    const read = await runDesktopOperator({ verb: 'read', app: 'Phantom' }, deps(surface));
    expect(read.ok).toBe(true);
  });

  it('refuses keychain, other terminals, Messages windows and chat.db targets', async () => {
    const order: string[] = [];
    const surface = mockSurface({ order });
    const base = deps(surface, { postIntent: () => ({ status: 'posted' }) });
    expect(await runDesktopOperator({ verb: 'type', app: 'Keychain Access', text: 'nope' }, base)).toMatchObject({ code: 'denied' });
    expect(await runDesktopOperator({ verb: 'type', app: 'Terminal', text: 'ls' }, base)).toMatchObject({ code: 'denied' });
    expect(await runDesktopOperator({ verb: 'type', app: '1Password', text: 'nope' }, base)).toMatchObject({ code: 'denied' });
    expect(order.filter((step) => step === 'type')).toEqual([]);
    const windows = await runDesktopOperator({ verb: 'windows' }, deps(surface));
    expect(windows.ok).toBe(true);
    if (windows.ok) {
      const titles = (windows.data['windows'] as DesktopWindow[]).map((window) => window.app);
      expect(titles).toContain('Cursor');
      expect(titles).not.toContain('Messages');
    }
    expect(await runDesktopOperator({ verb: 'read', app: 'Cursor', window: 'Library/Messages/chat.db' }, deps(surface))).toMatchObject({ code: 'forbidden_store' });
  });

  it('reports unsupported off macOS and a missing helper on macOS', async () => {
    const unsupported = await runDesktopOperator({ verb: 'doctor' }, { platform: 'linux' });
    expect(unsupported).toMatchObject({ ok: false, code: 'unsupported' });
    const missing = await runDesktopOperator({ verb: 'list-apps' }, {
      platform: 'darwin',
    });
    expect(missing).toMatchObject({ ok: false, code: 'helper_missing', binary: 'desktop-operator' });
    expect(JSON.stringify(missing)).toContain(ACCESSIBILITY_PANE);
  });
});

describe('desktopSessions roster hook', () => {
  it('returns visible sessions and prefers an official export for last activity', async () => {
    const surface = mockSurface();
    const result = await desktopSessions({
      ...deps(surface),
      sessionExports: async () => [{
        app: 'Devin',
        bundleId: 'ai.cognition.devin',
        windowTitle: 'Local chat',
        sessionTitle: 'Local chat',
        lastActivity: '2026-11-09T05:00:00Z',
      }],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.sessions.map((session) => session.app)).toEqual(['Devin', 'Cursor']);
      expect(result.sessions[0]).toMatchObject({ rosterApp: 'devin', lastActivity: '2026-11-09T05:00:00Z', sessionTitle: 'Local chat' });
      expect(result.sessions[1]).toMatchObject({ rosterApp: 'cursor', windowTitle: 'Fix the roster', lastActivity: null });
    }
  });
});

describe('phm desktop operator CLI', () => {
  it('keeps desktop install parsing and prints scrubbed JSON for a read', async () => {
    expect(parseDesktopInstallArgs(['install'])).toEqual({ apply: false });
    const logs: string[] = [];
    const secret = `sk-${'abcdefghijklmnopqrstuvwxyz'}`;
    const code = await cmdDesktop(['read', '--app', 'Cursor', '--json'], undefined, undefined, {
      ...deps(mockSurface({ text: `hello ${secret}` })),
      log: (line) => logs.push(line),
    });
    expect(code).toBe(0);
    const body = JSON.parse(logs[0] ?? '{}') as { data: { text: string } };
    expect(body.data.text).toContain('hello');
    expect(body.data.text).toContain('[REDACTED]');
    expect(body.data.text).not.toContain(secret);
    expect(scrubOperatorJson({ base64: 'a'.repeat(80), text: secret })).toMatchObject({ base64: 'a'.repeat(80) });
  });

  it('exits 1 with permission_required JSON and exits 0 for operator help', async () => {
    const logs: string[] = [];
    const code = await cmdDesktopOperator(['doctor', '--json'], {
      ...deps(mockSurface({ grants: { accessibility: false, screenRecording: false } })),
      log: (line) => logs.push(line),
    });
    expect(code).toBe(1);
    expect(JSON.parse(logs[0] ?? '{}')).toMatchObject({ code: 'permission_required', pane: ACCESSIBILITY_PANE });
    const help = await cmdDesktopOperator(['list-apps', '--help'], { log: () => undefined });
    expect(help).toBe(0);
    const usage = await cmdDesktopOperator(['click', '--app', 'Cursor'], { error: () => undefined });
    expect(usage).toBe(2);
  });
});

describe('desktop operator MCP tools', () => {
  it('registers the same verbs with read and append safety', () => {
    const names = desktopOperatorTools.map((tool) => tool.name);
    expect(names).toEqual([
      'desktop_list_apps', 'desktop_windows', 'desktop_read', 'desktop_screenshot', 'desktop_doctor',
      'desktop_focus', 'desktop_scroll', 'desktop_type', 'desktop_click',
    ]);
    for (const name of ['desktop_list_apps', 'desktop_read', 'desktop_doctor', 'desktop_screenshot']) {
      expect(nativeToolSafety(name)).toBe('read');
      expect(listNativeTools().some((tool) => tool.name === name)).toBe(true);
    }
    for (const name of ['desktop_focus', 'desktop_scroll', 'desktop_type', 'desktop_click']) {
      expect(nativeToolSafety(name)).toBe('append');
    }
  });

  it('advertises include_image on the screenshot tool, off by default', () => {
    const shot = desktopOperatorTools.find((tool) => tool.name === 'desktop_screenshot');
    expect(JSON.stringify(shot?.inputSchema)).toContain('include_image');
    expect(shot?.description).toContain('Local-only by default');
  });
});

describe('desktop screenshots are local-only by default', () => {
  const png = Buffer.from('png-bytes');
  const raw = () => ({
    ok: true as const,
    verb: 'screenshot' as const,
    data: { base64: png.toString('base64'), ocrText: 'seen', mime: 'image/png' },
  });

  it('returns only a path and metadata without the opt-in', () => {
    const delivered = deliverScreenshot(raw(), { write: () => '/private/shot.png' });
    expect(delivered.ok).toBe(true);
    if (delivered.ok) {
      expect(delivered.data['path']).toBe('/private/shot.png');
      expect(delivered.data['bytes']).toBe(png.length);
      expect(delivered.data['imageIncluded']).toBe(false);
      expect(delivered.data['base64']).toBeUndefined();
    }
    expect(JSON.stringify(delivered)).not.toContain(png.toString('base64'));
  });

  it('keeps the image only when the per-call opt-in is set', () => {
    const delivered = deliverScreenshot(raw(), { includeImage: true, write: () => '/private/shot.png' });
    expect(delivered.ok && delivered.data['base64']).toBe(png.toString('base64'));
    expect(delivered.ok && delivered.data['imageIncluded']).toBe(true);
  });

  it('fails closed without the image when local storage fails', () => {
    const delivered = deliverScreenshot(raw(), { includeImage: true, write: () => { throw new Error('disk full'); } });
    expect(delivered).toMatchObject({ ok: false, code: 'failed' });
    expect(JSON.stringify(delivered)).not.toContain(png.toString('base64'));
  });

  it('writes the file mode 0600 in a 0700 directory', () => {
    const path = writeScreenshotFile(png);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(path, '..')).mode & 0o777).toBe(0o700);
    expect(readFileSync(path).equals(png)).toBe(true);
  });

  it('CLI --json omits base64 by default, scrubs OCR, and posts nothing to the bus', async () => {
    const secret = ['sk', 'ant', 'api03', 'A'.repeat(40)].join('-');
    const surface = mockSurface();
    const shot = surface.screenshot.bind(surface);
    surface.screenshot = async (input) => {
      const result = await shot(input);
      return result.ok ? { ok: true, value: { ...result.value, base64: png.toString('base64'), ocrText: `seen ${secret}` } } : result;
    };
    const run = async (extra: string[]) => {
      const logs: string[] = [];
      const code = await cmdDesktopOperator(['screenshot', '--app', 'Cursor', '--json', ...extra], {
        ...deps(surface),
        log: (line) => logs.push(line),
        writeScreenshot: () => '/private/shot.png',
      });
      return { code, body: JSON.parse(logs[0] ?? '{}') as { data: Record<string, unknown> } };
    };
    const local = await run([]);
    expect(local.code).toBe(0);
    expect(local.body.data['path']).toBe('/private/shot.png');
    expect(local.body.data['base64']).toBeUndefined();
    expect(local.body.data['ocrText']).toContain('[REDACTED]');
    expect(JSON.stringify(local.body)).not.toContain(secret);
    const opted = await run(['--include-image']);
    expect(opted.body.data['base64']).toBe(png.toString('base64'));
    expect(JSON.stringify(opted.body)).not.toContain(secret);
  });

  it('rejects --include-image on other verbs and documents the default in help', async () => {
    const errors: string[] = [];
    expect(await cmdDesktopOperator(['read', '--app', 'Cursor', '--include-image'], { error: (line) => errors.push(line) })).toBe(2);
    const logs: string[] = [];
    await cmdDesktopOperator(['screenshot', '--help'], { log: (line) => logs.push(line) });
    expect(logs.join('\n')).toMatch(/local-only by default/);
    expect(logs.join('\n')).toContain('--include-image');
  });
});

describe('helper protocol', () => {
  it('parses permission_required', () => {
    expect(parseHelperPayload('{"ok":false,"code":"permission_required","permission":"accessibility"}')).toEqual({
      ok: false, code: 'permission_required', permission: 'accessibility',
    });
    expect(parseHelperPayload('nope')).toMatchObject({ ok: false, code: 'failed' });
  });

  it('uses only the installed regular, owner-controlled helper', () => {
    const home = mkdtempSync(join(tmpdir(), 'operator-pin-'));
    const binary = join(home, '.ashlr', 'bin', 'desktop-operator');
    const cwdBinary = join(home, 'tools', 'desktop-operator', 'desktop-operator');
    const previous = process.env['PHANTOM_DESKTOP_OPERATOR'];
    const previousCwd = process.cwd();
    try {
      mkdirSync(join(home, '.ashlr', 'bin'), { recursive: true });
      mkdirSync(join(home, 'tools', 'desktop-operator'), { recursive: true });
      writeFileSync(cwdBinary, 'untrusted');
      process.chdir(home);
      process.env['PHANTOM_DESKTOP_OPERATOR'] = cwdBinary;
      expect(resolveDesktopOperatorBinary(home)).toBeNull();
      symlinkSync(cwdBinary, binary);
      expect(resolveDesktopOperatorBinary(home)).toBeNull();
      rmSync(binary);
      writeFileSync(binary, 'installed', { mode: 0o755 });
      chmodSync(binary, 0o775);
      expect(resolveDesktopOperatorBinary(home)).toBeNull();
      chmodSync(binary, 0o757);
      expect(resolveDesktopOperatorBinary(home)).toBeNull();
      chmodSync(binary, 0o755);
      expect(resolveDesktopOperatorBinary(home)).toBe(binary);
      for (const directory of [join(home, '.ashlr'), join(home, '.ashlr', 'bin')]) {
        chmodSync(directory, 0o775);
        expect(resolveDesktopOperatorBinary(home)).toBeNull();
        chmodSync(directory, 0o777);
        expect(resolveDesktopOperatorBinary(home)).toBeNull();
        chmodSync(directory, 0o755);
      }
      expect(resolveDesktopOperatorBinary(home)).toBe(binary);
    } finally {
      process.chdir(previousCwd);
      if (previous === undefined) delete process.env['PHANTOM_DESKTOP_OPERATOR'];
      else process.env['PHANTOM_DESKTOP_OPERATOR'] = previous;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('desktop operator fails closed on an unknown pause state', () => {
  const originalHome = process.env.HOME;
  afterEach(() => {
    vi.restoreAllMocks();
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  });

  const write = { verb: 'type', app: 'Cursor', text: 'hi' } as const;

  it('refuses a write when a stop probe throws', async () => {
    const order: string[] = [];
    const result = await runDesktopOperator(write, deps(mockSurface({ order }), {
      commsPaused: () => { throw new Error('probe failed'); },
    }));
    expect(result).toMatchObject({ ok: false, code: 'comms_paused' });
    const killed = await runDesktopOperator(write, deps(mockSurface({ order }), {
      killed: () => { throw new Error('probe failed'); },
    }));
    expect(killed).toMatchObject({ ok: false, code: 'killed' });
    expect(order).toEqual([]);
  });

  it('refuses a write when the real pause.json is a symlink, using the default probe', async () => {
    const home = userInfo().homedir;
    const pause = join(home, '.ashlr', 'comms', 'pause.json');
    const target = join(home, 'desktop-op-pause-target');
    mkdirSync(join(home, '.ashlr', 'comms'), { recursive: true });
    try {
      writeFileSync(target, '{"paused":false}');
      symlinkSync(target, pause);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const order: string[] = [];
      const { commsPaused: _omit, ...rest } = deps(mockSurface({ order }));
      const result = await runDesktopOperator(write, rest);
      expect(result).toMatchObject({ ok: false, code: 'comms_paused' });
      expect(order).toEqual([]);
    } finally {
      rmSync(pause, { force: true });
      rmSync(target, { force: true });
    }
  });
});
