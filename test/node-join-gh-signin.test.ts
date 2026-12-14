/**
 * `phm node join` gh sign-in honesty: the bare join's sign-in probe always
 * runs the gh login check, but only an 'ok' verdict advertises the gh lane —
 * a 'missing', 'absent' or 'unknown' verdict used to vanish into "no gh
 * sign-ins detected", hiding that gh is installed but not logged in, or not
 * installed at all (the CLI the contributor flow itself needs for the PR
 * path). The reply now carries `ghSignIn` for that skipped verdict and names
 * `gh auth login` + rejoin as the fix — 'absent' names installing gh first —
 * in both --json and text output. gh is the auth lane, not a
 * provider, so the verdict reports once — under `ghSignIn` — and never also
 * under `providerSignIn`, where it used to print the same login fix a second
 * time on the same reply. `ghLogin` is the verdicts' action half for --json
 * consumers — the same `gh auth login` providerLogin gives provider lanes —
 * emitted only for the wide verdicts a login answers ('missing' and
 * 'unknown'; 'absent' needs the install first, 'ok' needs none, and a probe
 * that never ran claims no command), on the bare join's ghSignIn path and
 * the explicit --caps ghAuth path alike.
 */
import { describe, expect, it, vi } from 'vitest';
import type { NodesState, NodesStore } from '../src/core/drive/nodes/index.js';
import { emptyState } from '../src/core/drive/nodes/state.js';
import { cmdNodeFleet } from '../src/cli/node-fleet.js';

class MemoryStore implements NodesStore {
  state = emptyState();
  transaction<T>(fn: (state: NodesState) => T): T {
    const draft = structuredClone(this.state);
    const result = fn(draft);
    this.state = draft;
    return structuredClone(result);
  }
}

function capture() {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { lines.push(String(line)); });
  return lines;
}

describe('standalone join gh sign-in', () => {
  it('reports ghSignIn missing in --json and names the fix in text when gh is installed but not logged in', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // Bare join, no provider sign-ins, gh probe says 'missing' — gh ran and
      // reported no login, so it is installed but the lane stays unadvertised.
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => null, probeAuth: () => 'missing', providerStates: () => [], installedClis: () => [] });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ command: 'join', ghSignIn: 'missing', ghLogin: 'gh auth login', autoCaps: [] });
      expect(out['caps']).not.toContain('gh');
      expect(out).not.toHaveProperty('ghAuth');
      // gh is not a provider: the skipped verdict reports under ghSignIn
      // only, never duplicated into the provider sign-in map.
      expect(out).not.toHaveProperty('providerSignIn');

      lines.length = 0;
      const text = await cmdNodeFleet('join', ['--node', 'desktop', '--owner', 'acme'],
        { store, phmVersion: () => null, probeAuth: () => 'missing', providerStates: () => [], installedClis: () => [] });
      expect(text).toBe(0);
      expect(lines.at(-1)!).toContain('gh is installed but reports no login');
      expect(lines.at(-1)!).toContain('gh auth login');
      expect(lines.at(-1)!).toContain('join again');
      // One fact, one line: the same `gh auth login` fix must not print twice.
      expect(lines.at(-1)!.match(/gh auth login/g)).toHaveLength(1);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports ghSignIn unknown when the gh login check itself could not complete', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => null, probeAuth: () => 'unknown', providerStates: () => [], installedClis: () => [] });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ command: 'join', ghSignIn: 'unknown', ghLogin: 'gh auth login' });
      expect(out['caps']).not.toContain('gh');
      expect(out).not.toHaveProperty('providerSignIn');

      lines.length = 0;
      const text = await cmdNodeFleet('join', ['--node', 'desktop', '--owner', 'acme'],
        { store, phmVersion: () => null, probeAuth: () => 'unknown', providerStates: () => [] });
      expect(text).toBe(0);
      expect(lines.at(-1)!).toContain('could not check its gh login');
      expect(lines.at(-1)!).toContain('gh auth login');
      // The install advice names where gh comes from — a gh-less machine
      // should not have to guess the source.
      expect(lines.at(-1)!).toContain('cli.github.com');
    } finally { vi.restoreAllMocks(); }
  });

  it('reports ghSignIn absent when no gh binary resolved — a completed check whose fix names installing gh', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // 'absent' is the probe's positive verdict — no gh binary on PATH or at
      // the checked install paths — not a failed check: the reply says so and
      // names the install fix outright instead of "could not check".
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => null, probeAuth: () => 'absent', providerStates: () => [], installedClis: () => [] });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ command: 'join', ghSignIn: 'absent', autoCaps: [] });
      expect(out['caps']).not.toContain('gh');
      expect(out).not.toHaveProperty('ghAuth');
      expect(out).not.toHaveProperty('providerSignIn');
      // 'absent' needs the install first: ghLogin stays off so a scripted
      // join never runs `gh auth login` on a machine with no gh binary.
      expect(out).not.toHaveProperty('ghLogin');

      lines.length = 0;
      const text = await cmdNodeFleet('join', ['--node', 'desktop', '--owner', 'acme'],
        { store, phmVersion: () => null, probeAuth: () => 'absent', providerStates: () => [], installedClis: () => [] });
      expect(text).toBe(0);
      expect(lines.at(-1)!).toContain('gh is not installed on this machine');
      expect(lines.at(-1)!).toContain('gh auth login');
      expect(lines.at(-1)!).toContain('join again');
      // The install advice names where gh comes from.
      expect(lines.at(-1)!).toContain('cli.github.com');
      // 'absent' never reads as the unverifiable 'unknown' line.
      expect(lines.at(-1)!).not.toContain('could not check its gh login');
    } finally { vi.restoreAllMocks(); }
  });

  it('stays silent when gh sign-in is ok — the lane is advertised and ghAuth carries the verdict', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => null, probeAuth: () => 'ok', providerStates: () => [] });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ command: 'join', ghAuth: 'ok', autoCaps: ['gh'] });
      expect(out['caps']).toContain('gh');
      expect(out).not.toHaveProperty('ghSignIn');
      expect(out).not.toHaveProperty('ghLogin');
    } finally { vi.restoreAllMocks(); }
  });

  it('never fires on an explicit --caps join — the lane probe does not run', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // An explicit --caps is the complete manual advertisement: no sign-in
      // probe runs, so there is no skipped gh verdict to report. probeAuth
      // throws to prove it is never consulted for lane detection.
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: () => null,
          probeAuth: () => { throw new Error('the sign-in probe must not run'); },
          providerStates: () => { throw new Error('the provider probe must not run'); } });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).not.toHaveProperty('ghSignIn');
      expect(out).not.toHaveProperty('ghAuth');
      expect(out).not.toHaveProperty('ghLogin');
      expect(out).not.toHaveProperty('autoCaps');
    } finally { vi.restoreAllMocks(); }
  });

  it('reports ghLogin beside ghAuth on an explicit --caps gh join for the verdicts a login answers', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = { store, phmVersion: () => null, providerStates: () => [] };
      // 'missing' — gh ran and proved no usable login: ghAuth carries the
      // folded verdict and ghLogin the command, like providerLogin does for
      // provider lanes.
      expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--caps', 'build,gh', '--json'],
        { ...deps, probeAuth: () => 'missing' })).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ ghAuth: 'missing', ghLogin: 'gh auth login' });
      // 'unknown' — the check could not complete: the login command is still
      // the fix a scripted join should try first.
      expect(await cmdNodeFleet('join', ['--node', 'desktop', '--owner', 'acme', '--caps', 'gh', '--json'],
        { ...deps, probeAuth: () => 'unknown' })).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ ghAuth: 'unknown', ghLogin: 'gh auth login' });
      // 'absent' folds to ghAuth 'unknown' on the record — but the wide
      // verdict still withholds ghLogin: no gh binary means install first,
      // and the --json reply must not send a scripted join to run
      // `gh auth login` where the command cannot exist.
      expect(await cmdNodeFleet('join', ['--node', 'tablet', '--owner', 'acme', '--caps', 'gh', '--json'],
        { ...deps, probeAuth: () => 'absent' })).toBe(0);
      const absent = JSON.parse(lines.at(-1)!);
      expect(absent).toMatchObject({ ghAuth: 'unknown' });
      expect(absent).not.toHaveProperty('ghLogin');
      // A verified login needs no command.
      expect(await cmdNodeFleet('join', ['--node', 'phone', '--owner', 'acme', '--caps', 'gh', '--json'],
        { ...deps, probeAuth: () => 'ok' })).toBe(0);
      const ok = JSON.parse(lines.at(-1)!);
      expect(ok).toMatchObject({ ghAuth: 'ok' });
      expect(ok).not.toHaveProperty('ghLogin');
      // A probe that throws claims no command either: ghAuth 'unknown' is
      // the honest "could not verify" and ghLogin stays off.
      expect(await cmdNodeFleet('join', ['--node', 'watch', '--owner', 'acme', '--caps', 'gh', '--json'],
        { ...deps, probeAuth: () => { throw new Error('probe seam failed'); } })).toBe(0);
      const threw = JSON.parse(lines.at(-1)!);
      expect(threw).toMatchObject({ ghAuth: 'unknown' });
      expect(threw).not.toHaveProperty('ghLogin');
    } finally { vi.restoreAllMocks(); }
  });
});
