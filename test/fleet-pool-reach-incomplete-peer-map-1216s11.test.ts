import { describe, expect, it } from 'vitest';
import { readPoolReach } from '../src/core/fleet/pool-reach.js';
import type { PoolConfig } from '../src/core/drive/nodes/pool-host.js';

const NOW = '2026-12-16T12:00:00.000Z';
const HOME = '/Users/fakeuser';
const CONFIG: PoolConfig = {
  role: 'worker',
  primary: 'mac-self',
  backup: 'mac-backup',
  owner: 'fake-owner',
  node: 'fake-node',
};

function rawStatus(peer: unknown, includePeer = true): string {
  const status: Record<string, unknown> = {
    BackendState: 'Running',
    Self: { HostName: 'mac-self' },
  };
  if (includePeer) status.Peer = peer;
  return JSON.stringify(status);
}

function reach(raw: string, config = CONFIG) {
  return readPoolReach({
    readConfig: () => config,
    peers: {
      now: () => new Date(NOW),
      homeDir: () => HOME,
      exec: () => raw,
    },
  });
}

describe('pool-reach incomplete Tailscale Peer map', () => {
  it.each([
    ['missing', rawStatus(undefined, false)],
    ['null', rawStatus(null)],
    ['array', rawStatus([])],
  ])('keeps a self alias unknown when Peer is %s', (_shape, raw) => {
    const result = reach(raw);
    const primary = result.hosts.find(host => host.slot === 'primary');
    expect(primary).toMatchObject({
      alias: 'mac-self', matched: 'unknown', online: 'unknown', isSelf: true,
    });
    expect(result.reasons).toContain('peers: status has no Peer map');
    expect(result.reasons).toContain(
      'primary: mac-self names this computer but the peer list is incomplete; identity not proven unique',
    );
  });

  it('keeps the complete empty Peer object distinct and reports unique self success', () => {
    const result = reach(rawStatus({}));
    expect(result.hosts.find(host => host.slot === 'primary')).toMatchObject({
      alias: 'mac-self', matched: 'mac-self', online: true, isSelf: true,
    });
    expect(result.reasons).not.toContain('peers: status has no Peer map');
    expect(result.reasons).not.toContain(
      'primary: mac-self names this computer but the peer list is incomplete; identity not proven unique',
    );
  });

  it.each([null, [], {}, { HostName: ' ' }])('withholds unique matches with an unreadable peer %#', (incomplete) => {
    const peers = { worker: { HostName: 'mac-backup', Online: true } };
    const partial = reach(rawStatus({ ...peers, incomplete }));
    expect(partial.hosts.map(({ matched, online, isSelf }) => [matched, online, isSelf])).toEqual([
      ['unknown', 'unknown', true], ['unknown', 'unknown', false],
    ]);
    expect(partial.reasons).toContain('peers: status has an unidentified peer');
    expect(reach(rawStatus(peers)).hosts.map(host => host.online)).toEqual([true, true]);
  });

  it('keeps a complete peer collision ambiguous', () => {
    const result = reach(rawStatus({
      'nodekey:a': {
        HostName: 'mac-backup.tail-a.ts.net', OS: 'macOS', Online: true,
        LastSeen: '2026-12-16T11:59:00.000Z', TailscaleIPs: ['100.64.0.1'],
      },
      'nodekey:b': {
        HostName: 'mac-backup.tail-b.ts.net', OS: 'macOS', Online: false,
        LastSeen: '2026-12-16T11:59:00.000Z', TailscaleIPs: ['100.64.0.2'],
      },
    }));
    expect(result.hosts.find(host => host.slot === 'backup')).toMatchObject({
      alias: 'mac-backup', matched: 'unknown', online: 'unknown', isSelf: false,
    });
    expect(result.reasons).toContain('backup: mac-backup matches 2 tailnet peers');
    expect(JSON.stringify(result)).not.toContain('100.64.0.');
  });

  it('does not match hosts by their redacted display names', () => {
    const raw = rawStatus({ remote: { HostName: 'worker-192.0.2.1', Online: true } });
    const result = reach(raw, { ...CONFIG, backup: 'worker-192.0.2.2' });
    expect(result.hosts[1]).toMatchObject({ alias: 'worker-[ip]', matched: 'unknown', online: 'unknown' });
    expect(JSON.stringify(result)).not.toContain('192.0.2.');
  });
});
