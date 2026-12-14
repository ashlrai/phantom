import { describe, expect, it } from 'vitest';
import { childrenFromRows, harnessFor, harnessSessions, type ProcessRow } from '../src/core/drive/nodes/harness-adapters.js';
import { BUILTIN_ENGINE_REGISTRY } from '../src/core/run/engine-registry.js';
import { APPS_CATALOG } from '../src/core/verse/apps-catalog.js';
import { CAPACITY_POLICY, computeNodeCapacity, parseNodeCapacityDoc, type NodeSnapshot } from '../src/core/drive/nodes/capacity-model.js';
import {
  cpuBusyPercent, measureNode, parseFootprint, parsePgrepList, parseProcStatusRss, parsePsRows, parseSwapTotal, parseSwapouts, type MeasureHost,
} from '../src/core/drive/nodes/node-measure.js';
import { MEMORY_GUARD } from '../src/core/resources/lane-autopilot.js';

const GIB = 1024 ** 3, MIB = 1024 ** 2;
const T0 = Date.parse('2026-11-16T05:10:00.000Z');

/** Recorded on the main MBP (128 GiB, 18 cores) at 2026-11-16 00:10 ET by this lane: vm_stat, memory_pressure, sysctl. */
const MBP_RECORDED = {
  totalBytes: 137438953472,
  vmStat: 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                                   265797.\nPages speculative:                            221999.\nSwapouts:                                  1520000.\n',
  pressure: 'The system has 137438953472 (8388608 pages with a page size of 16384).\nSystem-wide memory free percentage: 43%\n',
  swap: 'vm.swapusage: total = 8192.00M  used = 7113.31M  free = 1078.69M  (encrypted)\n',
  load: [214.56, 115.14, 89.08],
};

function snap(over: Partial<NodeSnapshot> & { sessions?: NodeSnapshot['sessions'] } = {}): NodeSnapshot {
  return {
    node: 'mbp', measuredAtMs: T0, platform: 'darwin',
    cpu: { cores: 18, load: [10, 10, 10], busyPercent: 50 },
    mem: { totalBytes: 128 * GIB, freeBytes: 40 * GIB, freePercent: 43, pressureLevel: 1 },
    swap: { usedBytes: 7 * GIB, totalBytes: 8 * GIB, swapoutsTotal: 1_000 },
    processSource: 'ps',
    sessions: [
      { harness: 'codex', rootPid: 10, processes: 5, memBytes: 400 * MIB, cpuPercent: 30 },
      { harness: 'codex', rootPid: 11, processes: 4, memBytes: 600 * MIB, cpuPercent: 50 },
      { harness: 'grok', rootPid: 20, processes: 2, memBytes: 150 * MIB, cpuPercent: 5 },
    ],
    ...over,
  };
}

it.each([[81.25, 0.30, 3], [81.375, 0.29, 2]])(
  'counts CPU-limited sessions at %s%% host utilization', (busyPercent, headroom, expected) => {
    const doc = computeNodeCapacity(snap({
      cpu: { cores: 8, load: null, busyPercent },
      sessions: [{ harness: 'codex', rootPid: 10, processes: 1, memBytes: 400 * MIB, cpuPercent: 10 }],
    }));
    expect(doc.cpu.headroom_cores).toBe(headroom);
    expect(doc.agents_runnable_now.codex).toBe(expected);
  },
);

describe('harness adapters', () => {
  it('maps CLI kernel names to company-agnostic harness ids and ignores desktop apps', () => {
    expect(harnessFor('codex')?.id).toBe('codex');
    expect(harnessFor('2.1.321')?.id).toBe('claude');
    expect(harnessFor('grok-native')?.id).toBe('grok');
    expect(harnessFor('cursor-agent')?.id).toBe('cursor');
    expect(harnessFor('hermes')?.id).toBe('hermes');
    expect(harnessFor('opencode')?.id).toBe('opencode');
    expect(harnessFor('aw')?.id).toBe('aw');
    expect(harnessFor('ac')?.id).toBe('ashlrcode');
    expect(harnessFor('ashlrcode')?.id).toBe('ashlrcode');
    expect(harnessFor('llama-server')?.kind).toBe('local-model');
    // Community agent CLIs a contributor node can run: measured like every
    // other harness so `phm node capacity` and `phm node route` see them.
    for (const id of ['aider', 'goose', 'droid', 'pi', 'cline', 'copilot']) {
      expect(harnessFor(id)?.id, id).toBe(id);
      expect(harnessFor(id)?.kind, id).toBe('cloud-cli');
    }
    for (const app of ['Claude', 'Codex', 'Grok', 'Devin', 'Hermes', 'Opencode', 'Ac', 'Aw', 'node', 'Python', '2.1']) expect(harnessFor(app)).toBeNull();
  });

  it('maps every terminal-agent catalog binary so a community node measures its sessions', () => {
    // The apps catalog is the fleet's own list of agent CLIs; a new entry
    // without a harness row would be invisible to node capacity/route exactly
    // like an engine bin without one.
    for (const entry of APPS_CATALOG.filter(e => e.group === 'terminal-agents')) {
      expect(entry.binaries.length, entry.id).toBeGreaterThan(0);
      for (const bin of entry.binaries) expect(harnessFor(bin), `${entry.id} bin ${bin}`).not.toBeNull();
    }
  });

  it('maps every builtin cli-agent binary so node capacity can measure its sessions', () => {
    // A cli-agent engine without an adapter row is invisible to `phm node
    // measure`/`capacity` and its route costs are dropped as unknown harness.
    for (const spec of Object.values(BUILTIN_ENGINE_REGISTRY)) {
      if (spec.kind !== 'cli-agent') continue;
      const bins = spec.bins ?? (spec.bin ? [spec.bin] : []);
      expect(bins.length, spec.id).toBeGreaterThan(0);
      for (const bin of bins) expect(harnessFor(bin), `${spec.id} bin ${bin}`).not.toBeNull();
    }
  });

  it('counts a CLI with its MCP children as one session and never double-counts a nested harness', () => {
    const rows: ProcessRow[] = [
      { pid: 100, ppid: 1, name: 'codex', memBytes: 200 * MIB, cpuPercent: 10 },
      { pid: 101, ppid: 100, name: 'codex', memBytes: 50 * MIB, cpuPercent: 1 },   // re-exec, same session
      { pid: 102, ppid: 100, name: 'node', memBytes: 80 * MIB, cpuPercent: 2 },    // MCP server
      { pid: 103, ppid: 102, name: 'Python', memBytes: 20 * MIB, cpuPercent: 0 },
      { pid: 104, ppid: 100, name: '2.1.321', memBytes: 300 * MIB, cpuPercent: 4 }, // claude spawned by codex: own session
      { pid: 105, ppid: 104, name: 'node', memBytes: 60 * MIB, cpuPercent: 1 },
      { pid: 200, ppid: 1, name: 'Codex', memBytes: 900 * MIB, cpuPercent: 3 },     // desktop app, not a session
    ];
    const sessions = harnessSessions(rows, childrenFromRows(rows));
    expect(sessions).toEqual([
      { harness: 'codex', rootPid: 100, processes: 4, memBytes: 350 * MIB, cpuPercent: 13 },
      { harness: 'claude', rootPid: 104, processes: 2, memBytes: 360 * MIB, cpuPercent: 5 },
    ]);
  });

  it('marks a session unmeasured when one live process is unreadable, and skips exited ones', () => {
    const rows: ProcessRow[] = [
      { pid: 1, ppid: null, name: 'devin', memBytes: 100, cpuPercent: null },
      { pid: 2, ppid: null, name: 'node', memBytes: null, cpuPercent: null },
      { pid: 5, ppid: null, name: 'grok', memBytes: 10, cpuPercent: null },
    ];
    const sessions = harnessSessions(rows, new Map([[1, [2]], [5, [6]]]));   // pid 6 exited
    expect(sessions.find(s => s.harness === 'devin')?.memBytes).toBeNull();
    expect(sessions.find(s => s.harness === 'grok')?.memBytes).toBe(10);
  });

  it('does not count a harness process spawned beneath a web browser as a session', () => {
    // `claude --chrome-native-host` is the Claude for Chrome native messaging
    // host: the same versioned binary and kernel name as a real session, but a
    // ~12 MiB helper Chrome spawns — not an agent session. argv is never read,
    // so a browser ancestor is the only signal that excludes it; without the
    // check its tiny footprint publishes an absurd agents_runnable_now.
    const rows: ProcessRow[] = [
      { pid: 1, ppid: 0, name: 'launchd', memBytes: MIB, cpuPercent: 0 },
      { pid: 722, ppid: 1, name: 'Google Chrome', memBytes: 900 * MIB, cpuPercent: 0 },
      { pid: 1256, ppid: 722, name: '2.1.126', memBytes: 12 * MIB, cpuPercent: 0 },
      { pid: 1300, ppid: 1, name: 'zsh', memBytes: 5 * MIB, cpuPercent: 0 },
      { pid: 1400, ppid: 1300, name: '2.1.321', memBytes: 320 * MIB, cpuPercent: 3 },
    ];
    expect(harnessSessions(rows, childrenFromRows(rows))).toEqual([
      { harness: 'claude', rootPid: 1400, processes: 1, memBytes: 320 * MIB, cpuPercent: 3 },
    ]);
  });

  it('excludes a browser-spawned harness at any depth and keeps sessions whose ancestry is unreadable', () => {
    const rows: ProcessRow[] = [
      { pid: 1, ppid: 0, name: 'launchd', memBytes: MIB, cpuPercent: 0 },
      { pid: 50, ppid: 1, name: 'firefox', memBytes: 400 * MIB, cpuPercent: 0 },
      { pid: 51, ppid: 50, name: 'node', memBytes: 30 * MIB, cpuPercent: 0 },
      { pid: 52, ppid: 51, name: 'codex', memBytes: 200 * MIB, cpuPercent: 2 },
      // pgrep+footprint rows carry no ppid: ancestry unprovable, session kept.
      { pid: 60, ppid: null, name: 'grok', memBytes: 100, cpuPercent: null },
    ];
    expect(harnessSessions(rows, childrenFromRows(rows))).toEqual([
      { harness: 'grok', rootPid: 60, processes: 1, memBytes: 100, cpuPercent: null },
    ]);
  });
});

describe('measurement parsers (recorded host output)', () => {
  it('parses ps, pgrep, footprint and swap counters', () => {
    expect(parsePsRows('  10     1  2048  12.5 codex\n  11    10  1024   0.0 Google Chrome He\n')).toEqual([
      { pid: 10, ppid: 1, name: 'codex', memBytes: 2048 * 1024, cpuPercent: 12.5 },
      { pid: 11, ppid: 10, name: 'Google Chrome He', memBytes: 1024 * 1024, cpuPercent: 0 },
    ]);
    expect(parsePsRows('garbage')).toBeNull();
    expect(parsePgrepList('270 codex\n6648 2.1.321\n\n')).toEqual([{ pid: 270, name: 'codex' }, { pid: 6648, name: '2.1.321' }]);
    // Recorded from `footprint --noCategories -f bytes -p 270` on the main MBP.
    expect(parseFootprint('codex [270]: 64-bit    Footprint: 173213064 B (16384 bytes per page)\nAuxiliary data:\n    phys_footprint: 173229448 B\n    phys_footprint_peak: 366249712 B\n')).toBe(173229448);
    expect(parseFootprint('footprint: Must run as root.')).toBeNull();
    expect(parseProcStatusRss('Name:\tcodex\nUmask:\t0022\nState:\tS (sleeping)\nVmRSS:\t  204800 kB\nVmSize:\t 900000 kB\n')).toBe(204800 * 1024);
    expect(parseProcStatusRss('Name:\tkernel\nVmSize:\t 0 kB\n')).toBeNull();
    expect(parseProcStatusRss(null)).toBeNull();
    expect(parseSwapouts(MBP_RECORDED.vmStat)).toBe(1520000);
    expect(parseSwapTotal(MBP_RECORDED.swap)).toBe(8 * GIB);
  });

  it('computes CPU busy percent from counter deltas and refuses mismatched samples', () => {
    const core = (busy: number, idle: number) => ({ model: '', speed: 0, times: { user: busy, nice: 0, sys: 0, irq: 0, idle } });
    expect(cpuBusyPercent([core(0, 0), core(0, 0)], [core(75, 25), core(25, 75)])).toBe(50);
    expect(cpuBusyPercent([core(0, 0)], [core(1, 1), core(1, 1)])).toBeNull();
  });

  it('measures through the pgrep + footprint fallback when ps is denied', async () => {
    let cpuCalls = 0;
    const run = async (file: string, args: string[]): Promise<string | null> => {
      if (file === '/bin/ps') return null;   // EPERM in sandboxed lanes
      if (file === '/usr/bin/vm_stat') return MBP_RECORDED.vmStat;
      if (file === '/usr/bin/memory_pressure') return MBP_RECORDED.pressure;
      if (file === '/usr/sbin/sysctl') return args[0] === '-n' ? '1\n' : MBP_RECORDED.swap;
      if (file === '/usr/bin/pgrep' && args[0] === '-l') return '270 codex\n300 node\n6648 2.1.321\n900 Codex\n';
      if (file === '/usr/bin/pgrep' && args[0] === '-P') return ({ '270': '300\n', '300': '', '6648': '' } as Record<string, string>)[args[1]!] ?? '';
      if (file === '/usr/bin/footprint') {
        const bytes = ({ '270': 173229448, '300': 80 * MIB, '6648': 420 * MIB } as Record<string, number>)[args.at(-1)!];
        return bytes === undefined ? null : `    phys_footprint: ${bytes} B\n`;
      }
      return null;
    };
    const host: MeasureHost = {
      platform: 'darwin', now: () => T0, hostname: () => 'MacBook-Pro-2.local', loadavg: () => MBP_RECORDED.load,
      totalmem: () => MBP_RECORDED.totalBytes, freemem: () => 0, sleep: async () => {}, run,
      cpus: () => {
        const later = cpuCalls++ > 0;
        return Array.from({ length: 18 }, () => ({ model: '', speed: 0, times: { user: later ? 95 : 0, nice: 0, sys: 0, irq: 0, idle: later ? 5 : 0 } }));
      },
    };
    const s = await measureNode({ host });
    // The join sanitization keeps `.local`: the capacity document names the
    // same node id `phm node join` defaults to on this host.
    expect(s.node).toBe('MacBook-Pro-2.local');
    expect(s.processSource).toBe('pgrep+footprint');
    expect(s.sessions).toEqual([
      { harness: 'codex', rootPid: 270, processes: 2, memBytes: 173229448 + 80 * MIB, cpuPercent: null },
      { harness: 'claude', rootPid: 6648, processes: 1, memBytes: 420 * MIB, cpuPercent: null },
    ]);
    expect(s.mem).toEqual({ totalBytes: MBP_RECORDED.totalBytes, freeBytes: (265797 + 221999) * 16384, freePercent: 43, pressureLevel: 1 });
    expect(s.swap.usedBytes).toBe(Math.round(7113.31 / 1024 * GIB));
    expect(s.cpu.busyPercent).toBe(95);
  });

  it('measures through ps and a browser-spawned harness helper is not a session', async () => {
    // Recorded shape of the real table: `claude --chrome-native-host` (pid
    // 1256, ~12 MiB, parent Google Chrome) shares the versioned binary's
    // kernel name with a real session. Counted as a session its footprint
    // would publish claude runnable counts in the hundreds.
    const ps = [
      '    1     0    512   0.0 launchd',
      '  722     1 921600   0.0 Google Chrome',
      ' 1256   722  12288   0.0 2.1.126',
      ' 1300     1   5120   0.0 zsh',
      ' 1400  1300 204800   8.0 codex',
    ].join('\n') + '\n';
    const run = async (file: string, args: string[]): Promise<string | null> => {
      if (file === '/bin/ps') return ps;
      if (file === '/usr/bin/vm_stat') return MBP_RECORDED.vmStat;
      if (file === '/usr/bin/memory_pressure') return MBP_RECORDED.pressure;
      if (file === '/usr/sbin/sysctl') return args[0] === '-n' ? '1\n' : MBP_RECORDED.swap;
      return null;
    };
    const host: MeasureHost = {
      platform: 'darwin', now: () => T0, hostname: () => 'MacBook-Pro-2.local', loadavg: () => MBP_RECORDED.load,
      totalmem: () => MBP_RECORDED.totalBytes, freemem: () => 0, sleep: async () => {}, run,
      cpus: () => Array.from({ length: 18 }, () => ({ model: '', speed: 0, times: { user: 0, nice: 0, sys: 0, irq: 0, idle: 0 } })),
    };
    const s = await measureNode({ host });
    expect(s.processSource).toBe('ps');
    expect(s.sessions).toEqual([
      { harness: 'codex', rootPid: 1400, processes: 1, memBytes: 200 * MIB, cpuPercent: 8 },
    ]);
    const doc = computeNodeCapacity(s);
    expect(doc.per_harness_footprint.claude).toBeUndefined();
    expect(doc.agents_runnable_now.claude).toBeNull();
  });

  it('folds a spaced hostname into a node id the router accepts, keeping .local', async () => {
    // 'My MacBook Pro.local' used to reach the document with spaces, which
    // parseNodeCapacityDoc rejects. The shared hostname fold makes it the
    // same id a bare join advertises.
    const host: MeasureHost = {
      platform: 'linux', now: () => T0, hostname: () => 'My MacBook Pro.local', loadavg: () => [0, 0, 0],
      totalmem: () => 16 * GIB, freemem: () => 8 * GIB, sleep: async () => {},
      run: async () => null,
      cpus: () => Array.from({ length: 8 }, () => ({ model: '', speed: 0, times: { user: 0, nice: 0, sys: 0, irq: 0, idle: 0 } })),
    };
    const s = await measureNode({ host });
    expect(s.node).toBe('My-MacBook-Pro.local');
    expect(parseNodeCapacityDoc(computeNodeCapacity(s))).not.toBeNull();
  });
});

describe('Linux /proc measurement', () => {
  const MEMINFO = `MemTotal:       16777216 kB
MemFree:         1048576 kB
MemAvailable:    8388608 kB
Buffers:          524288 kB
SwapTotal:       2097152 kB
SwapFree:        1048576 kB
`;
  const PSI_NORMAL = `some avg10=2.50 avg60=1.00 avg300=0.50 total=123456\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`;
  const PSI_WARN = `some avg10=15.00 avg60=9.00 avg300=4.00 total=123456\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`;
  const VMSTAT = `pswpin 100\npswpout 4242\npgpgin 999999\n`;
  const PS = '  10     1 102400  5.0 codex\n  11    10  51200  1.0 node\n';
  const TOTAL = 16 * GIB;

  function linuxHost(files: Record<string, string | null>, withReadFile = true): MeasureHost {
    const host: MeasureHost = {
      platform: 'linux', now: () => T0, hostname: () => 'linux-box', loadavg: () => [1, 2, 3],
      totalmem: () => TOTAL, freemem: () => 8 * GIB, sleep: async () => {},
      run: async file => file === '/bin/ps' ? PS : null,
      cpus: () => Array.from({ length: 8 }, () => ({ model: '', speed: 0, times: { user: 0, nice: 0, sys: 0, irq: 0, idle: 0 } })),
    };
    if (withReadFile) host.readFile = async path => files[path] ?? null;
    return host;
  }

  it('reads MemAvailable, swap and PSI from /proc so the capacity doc is measured', async () => {
    const s = await measureNode({ host: linuxHost({ '/proc/meminfo': MEMINFO, '/proc/pressure/memory': PSI_NORMAL, '/proc/vmstat': VMSTAT }) });
    expect(s.platform).toBe('linux');
    expect(s.processSource).toBe('ps');
    expect(s.mem).toEqual({ totalBytes: TOTAL, freeBytes: 8 * GIB, freePercent: 50, pressureLevel: 1 });
    expect(s.swap).toEqual({ usedBytes: GIB, totalBytes: 2 * GIB, swapoutsTotal: 4242 });
    // Before the /proc reader every Linux harness reported unmeasured; now the model
    // derives a real runnable count from headroom and the measured codex footprint
    // (codex pid 10 plus its node child pid 11: 150 MiB; headroom (50-30)% of 16 GiB).
    const doc = computeNodeCapacity(s);
    expect(doc.mem_free).toMatchObject({ free_percent: 50, pressure_level: 1 });
    expect(doc.swap).toMatchObject({ used_bytes: GIB, total_bytes: 2 * GIB, swapouts_total: 4242 });
    expect(doc.agents_runnable_now.codex).toBe(21);
    expect(doc.basis.limiting.codex).toBe('memory');
  });

  it('maps PSI some avg10 onto the admission bands and fails closed when /proc is unreadable', async () => {
    const warn = await measureNode({ host: linuxHost({ '/proc/meminfo': MEMINFO, '/proc/pressure/memory': PSI_WARN, '/proc/vmstat': VMSTAT }) });
    expect(warn.mem.pressureLevel).toBe(2);
    const doc = computeNodeCapacity(warn);
    expect(doc.agents_runnable_now.codex).toBe(0);
    expect(doc.basis.limiting.codex).toBe('pressure');

    const noPsi = await measureNode({ host: linuxHost({ '/proc/meminfo': MEMINFO, '/proc/pressure/memory': null, '/proc/vmstat': VMSTAT }) });
    expect(noPsi.mem.pressureLevel).toBeNull();
    expect(computeNodeCapacity(noPsi).agents_runnable_now.codex).toBeNull();

    // An injected host with no readFile at all keeps every Linux reading unknown.
    const blind = await measureNode({ host: linuxHost({}, false) });
    expect(blind.mem.pressureLevel).toBeNull();
    expect(blind.swap).toEqual({ usedBytes: null, totalBytes: null, swapoutsTotal: null });
    expect(computeNodeCapacity(blind).agents_runnable_now.codex).toBeNull();
  });

  it('derives the document node id with the join sanitization so route can read it', async () => {
    // `phm node join` and the beat sample's hostId sanitize the hostname the
    // same way; the capacity document must name that same node — a bare or
    // `.local`-stripped hostname named a node the registry never joined, and
    // characters outside the id alphabet produced a document
    // `phm node route` refuses as malformed.
    const host: MeasureHost = {
      ...linuxHost({ '/proc/meminfo': MEMINFO, '/proc/pressure/memory': PSI_NORMAL, '/proc/vmstat': VMSTAT }),
      hostname: () => "Mason's MacBook Pro.local",
    };
    const s = await measureNode({ host });
    expect(s.node).toBe('Mason-s-MacBook-Pro.local');
    expect(parseNodeCapacityDoc(computeNodeCapacity(s))).not.toBeNull();
  });
});

describe('Windows measurement', () => {
  it('reports no load average on win32, where os.loadavg() is a [0,0,0] stub', async () => {
    let cpuCalls = 0;
    const host: MeasureHost = {
      platform: 'win32', now: () => T0, hostname: () => 'win-box', loadavg: () => [0, 0, 0],
      totalmem: () => 16 * GIB, freemem: () => 8 * GIB, sleep: async () => {},
      run: async () => null,
      cpus: () => {
        const later = cpuCalls++ > 0;
        return Array.from({ length: 8 }, () => ({ model: '', speed: 0, times: { user: later ? 50 : 0, nice: 0, sys: 0, irq: 0, idle: later ? 50 : 0 } }));
      },
    };
    const s = await measureNode({ host });
    expect(s.platform).toBe('win32');
    expect(s.cpu.load).toBeNull();
    // CPU counter deltas still measure real busy percent on Windows.
    expect(s.cpu.busyPercent).toBe(50);
    expect(s.mem).toEqual({ totalBytes: 16 * GIB, freeBytes: 8 * GIB, freePercent: null, pressureLevel: null });
    expect(s.swap).toEqual({ usedBytes: null, totalBytes: null, swapoutsTotal: null });
    expect(s.processSource).toBe('unavailable');
    expect(s.sessions).toBeNull();
    const doc = computeNodeCapacity(s);
    expect(doc.cpu.load_1m).toBeNull();
    expect(doc.cpu.load_5m).toBeNull();
    expect(doc.cpu.load_15m).toBeNull();
    expect(doc.cpu.run_queue_per_core).toBeNull();
    expect(doc.cpu.headroom_cores).toBeCloseTo(2.8);
    expect(doc.agents_runnable_now.codex).toBeNull();
  });
});

describe('capacity model', () => {
  it('derives headroom above the memguard raise line and per-harness runnable from measured footprints', () => {
    expect(CAPACITY_POLICY.memReserveFreePct).toBe(MEMORY_GUARD.raiseFreePct);
    const doc = computeNodeCapacity(snap());
    // (43% - 30%) of 128 GiB
    expect(doc.mem_free.headroom_bytes).toBe(Math.floor(128 * GIB * 0.13));
    // 18 * 0.85 - 9 busy cores
    expect(doc.cpu.headroom_cores).toBe(6.3);
    expect(doc.per_harness_footprint.codex).toMatchObject({ sessions: 2, mem_bytes_max: 600 * MIB, mem_bytes_median: 500 * MIB, cpu_cores_per_session: 0.4, source: 'measured' });
    // memory: 16.64 GiB / 600 MiB = 28; cpu: 6.3 / 0.4 = 15 -> cpu-limited
    expect(doc.agents_runnable_now.codex).toBe(15);
    expect(doc.basis.limiting.codex).toBe('cpu');
    // grok: 16.64 GiB / 150 MiB = 113; cpu 6.3 / 0.05 = 126 -> memory-limited, not throttled to 1 by a host backoff
    expect(doc.agents_runnable_now.grok).toBe(113);
    expect(doc.basis.limiting.grok).toBe('memory');
    // never-observed harness: unknown, not zero and not a guess
    expect(doc.agents_runnable_now.devin).toBeNull();
    expect(doc.basis.limiting.devin).toBe('unmeasured');
    expect(doc.swap.growing).toBeNull();
    // A model server is not an agent session: never a runnable count, sized per model by the router.
    const served = computeNodeCapacity(snap({ sessions: [{ harness: 'local-model', rootPid: 9, processes: 2, memBytes: 14 * MIB, cpuPercent: 1 }] }));
    expect(served.agents_runnable_now['local-model']).toBeNull();
    expect(served.basis.notes.some(n => n.includes('mmapped'))).toBe(true);
    expect(parseNodeCapacityDoc(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
  });

  it('publishes free_bytes as the byte expression of the allocatable free_percent', () => {
    // The recorded MBP document carried free_percent 51 beside free_bytes
    // 5.4 GiB — vm_stat's unallocated+speculative count, ~4% of total —
    // because the raw snapshot bytes are a different measurement than the
    // memory_pressure share the percent reports. The document expresses one
    // measurement in both units on every platform.
    const doc = computeNodeCapacity(snap({
      mem: { totalBytes: 137438953472, freeBytes: 5809815552, freePercent: 51, pressureLevel: 1 },
    }));
    expect(doc.mem_free.free_percent).toBe(51);
    expect(doc.mem_free.free_bytes).toBe(Math.round(137438953472 * 0.51));
    expect(doc.mem_free.free_bytes! / doc.mem_free.total_bytes * 100).toBeCloseTo(51, 5);

    // When only the raw byte count is readable the pair degrades together:
    // the percent falls back to bytes/total and free_bytes republishes the
    // same figure, never mixing the allocatable share with page counts.
    const degraded = computeNodeCapacity(snap({
      mem: { totalBytes: 16 * GIB, freeBytes: 8 * GIB, freePercent: null, pressureLevel: null },
    }));
    expect(degraded.mem_free.free_percent).toBe(50);
    expect(degraded.mem_free.free_bytes).toBe(8 * GIB);
  });

  it('keeps a measured rate just below the swap-growth threshold runnable', () => {
    const prev = computeNodeCapacity(snap());
    const doc = computeNodeCapacity(snap({
      measuredAtMs: T0 + 60_001,
      swap: { ...snap().swap, swapoutsTotal: 1_000 + MEMORY_GUARD.growingSwapoutsPerMin },
    }), prev);

    expect(doc.swap.swapouts_per_min).toBeLessThan(MEMORY_GUARD.growingSwapoutsPerMin);
    expect(doc.swap.growing).toBe(false);
    expect(doc.agents_runnable_now.codex).toBeGreaterThan(0);
  });

  it('keeps the integrity gates: kernel pressure and swap growth stop every harness', () => {
    const warn = computeNodeCapacity(snap({ mem: { totalBytes: 128 * GIB, freeBytes: null, freePercent: 60, pressureLevel: 2 } }));
    expect(Object.values(warn.agents_runnable_now).every(n => n === 0)).toBe(true);
    expect(warn.basis.limiting.grok).toBe('pressure');
    const prev = computeNodeCapacity(snap());
    const later = snap({ measuredAtMs: T0 + 60_000, swap: { usedBytes: 7.5 * GIB, totalBytes: 8 * GIB, swapoutsTotal: 1_000 + MEMORY_GUARD.growingSwapoutsPerMin } });
    const grown = computeNodeCapacity(later, prev);
    expect(grown.swap).toMatchObject({ swapouts_per_min: 100, growing: true, growth_bytes_per_min: 0.5 * GIB });
    expect(grown.agents_runnable_now.codex).toBe(0);
    expect(grown.basis.limiting.codex).toBe('swap-growth');
    // Parked swap that is not growing never blocks (memguard rule), even near full.
    const parked = computeNodeCapacity(snap({ measuredAtMs: T0 + 60_000, swap: { usedBytes: 7.9 * GIB, totalBytes: 8 * GIB, swapoutsTotal: 1_005 } }), prev);
    expect(parked.swap.growing).toBe(false);
    expect(parked.agents_runnable_now.codex).toBe(15);
  });

  it('ignores a rebooted counter, a stale or foreign previous sample', () => {
    const prev = computeNodeCapacity(snap());
    expect(computeNodeCapacity(snap({ measuredAtMs: T0 + 60_000, swap: { usedBytes: 1, totalBytes: 1, swapoutsTotal: 5 } }), prev).swap.swapouts_per_min).toBeNull();
    expect(computeNodeCapacity(snap({ measuredAtMs: T0 + CAPACITY_POLICY.maxDeltaMs + 1 }), prev).swap.swapouts_per_min).toBeNull();
    expect(computeNodeCapacity(snap({ node: 'air', measuredAtMs: T0 + 60_000 }), prev).swap.swapouts_per_min).toBeNull();
  });

  it('reuses a learned footprint when no session is live, until it expires', () => {
    const prev = computeNodeCapacity(snap());
    const idle = computeNodeCapacity(snap({ measuredAtMs: T0 + 3_600_000, sessions: [] }), prev);
    expect(idle.per_harness_footprint.codex).toMatchObject({ source: 'learned', sessions: 0, mem_bytes_max: 600 * MIB, learned_at: prev.measured_at });
    expect(idle.agents_runnable_now.codex).not.toBeNull();
    const chained = computeNodeCapacity(snap({ measuredAtMs: T0 + CAPACITY_POLICY.learnedFootprintTtlMs + 1, sessions: [] }), idle);
    expect(chained.per_harness_footprint.codex).toBeUndefined();
    expect(chained.agents_runnable_now.codex).toBeNull();
  });

  it.each([null, new Date(T0 + 60_001).toISOString()])(
    'discards a learned footprint with invalid provenance (%s) on resampling', learnedAt => {
      const measured = computeNodeCapacity(snap());
      const idle = computeNodeCapacity(snap({ measuredAtMs: T0 + 60_000, sessions: [] }), measured);
      idle.per_harness_footprint.codex!.learned_at = learnedAt;

      const next = computeNodeCapacity(snap({ measuredAtMs: T0 + 120_000, sessions: [] }), idle);
      expect(next.per_harness_footprint.codex).toBeUndefined();
      expect(next.agents_runnable_now.codex).toBeNull();
    },
  );

  it.each([0, 60_000])('rejects carried footprints from a baseline %d ms ahead of the current sample', offset => {
    const measured = computeNodeCapacity(snap({ measuredAtMs: T0 - 60_000 }));
    const baseline = computeNodeCapacity(snap({ measuredAtMs: T0 + offset, sessions: [] }), measured);
    expect(baseline.per_harness_footprint.codex).toMatchObject({ source: 'learned', learned_at: measured.measured_at });

    const current = computeNodeCapacity(snap({
      sessions: snap().sessions!.filter(session => session.harness !== 'codex'),
    }), baseline);
    expect(current.per_harness_footprint.codex).toBeUndefined();
    expect(current.agents_runnable_now.codex).toBeNull();
    expect(current.per_harness_footprint.grok?.source).toBe('measured');
  });

  it.each([false, true])('handles zero RSS without invalidating the capacity document (previous sample: %s)', usePrevious => {
    const baseline = snap();
    const previous = usePrevious ? computeNodeCapacity(baseline) : null;
    const doc = computeNodeCapacity(snap({
      measuredAtMs: T0 + 60_000,
      sessions: baseline.sessions!.map(session => session.harness === 'codex' ? { ...session, memBytes: 0 } : session),
    }), previous);

    expect(parseNodeCapacityDoc(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
    expect(doc.agents_runnable_now.grok).toBeGreaterThan(0);
    expect(doc.agents_runnable_now.codex).toBe(previous?.agents_runnable_now.codex ?? null);
    if (previous) {
      expect(doc.per_harness_footprint.codex).toMatchObject({ source: 'learned', learned_at: previous.measured_at });
    } else {
      expect(doc.per_harness_footprint.codex).toBeUndefined();
    }
  });

  it('ignores a session footprint too small to be a real session tree', () => {
    // A CLI caught mid-exec measures a few dozen KiB; publishing it as the
    // per-session cost reports thousands of runnable sessions and lets the
    // router place them. Below the floor the harness stays unmeasured, exactly
    // like a zero or unreadable reading.
    const doc = computeNodeCapacity(snap({ sessions: [
      { harness: 'codex', rootPid: 10, processes: 1, memBytes: 32 * 1024, cpuPercent: 0.1 },
    ] }));
    expect(doc.per_harness_footprint.codex).toBeUndefined();
    expect(doc.agents_runnable_now.codex).toBeNull();
    expect(doc.basis.limiting.codex).toBe('unmeasured');
    expect(doc.basis.notes.some(n => n.includes('session minimum'))).toBe(true);
    expect(parseNodeCapacityDoc(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
  });

  it('does not publish a footprint from sessions that only ever sat idle', () => {
    // A lone CLI at a prompt has no children and burns no CPU: its RSS is the
    // idle baseline, not the cost of a working session that spawns tools and
    // servers. Publishing it reports thousands of runnable sessions, so the
    // harness stays unmeasured exactly like a sub-floor reading.
    const doc = computeNodeCapacity(snap({ sessions: [
      { harness: 'codex', rootPid: 10, processes: 1, memBytes: 400 * MIB, cpuPercent: 0 },
      { harness: 'grok', rootPid: 20, processes: 1, memBytes: 150 * MIB, cpuPercent: null },
    ] }));
    expect(doc.per_harness_footprint.codex).toBeUndefined();
    expect(doc.agents_runnable_now.codex).toBeNull();
    expect(doc.basis.limiting.codex).toBe('unmeasured');
    expect(doc.basis.notes.some(n => n.includes('idle'))).toBe(true);
    // cpuPercent null cannot prove idleness (the pgrep+footprint source has
    // no CPU column), so that harness still publishes its measured cost.
    expect(doc.per_harness_footprint.grok).toMatchObject({ source: 'measured', mem_bytes_max: 150 * MIB });
    expect(parseNodeCapacityDoc(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
  });

  it('keeps a usable learned footprint when every live session is idle', () => {
    const prev = computeNodeCapacity(snap());
    const doc = computeNodeCapacity(snap({
      measuredAtMs: T0 + 60_000,
      sessions: [{ harness: 'codex', rootPid: 10, processes: 1, memBytes: 400 * MIB, cpuPercent: 0 }],
    }), prev);
    expect(doc.per_harness_footprint.codex).toMatchObject({ source: 'learned', mem_bytes_max: 600 * MIB, learned_at: prev.measured_at });
    expect(doc.agents_runnable_now.codex).toBe(15);
  });

  it('publishes the working session cost when an idle CLI shares the sample', () => {
    const doc = computeNodeCapacity(snap({ sessions: [
      { harness: 'codex', rootPid: 10, processes: 1, memBytes: 32 * 1024, cpuPercent: 0 },
      { harness: 'codex', rootPid: 11, processes: 4, memBytes: 400 * MIB, cpuPercent: 40 },
    ] }));
    expect(doc.per_harness_footprint.codex).toMatchObject({ sessions: 2, mem_bytes_max: 400 * MIB, source: 'measured' });
  });

  it('keeps the real session cost when a stub shares the sample', () => {
    const doc = computeNodeCapacity(snap({ sessions: [
      { harness: 'codex', rootPid: 10, processes: 1, memBytes: 32 * 1024, cpuPercent: 0.1 },
      { harness: 'codex', rootPid: 11, processes: 4, memBytes: 400 * MIB, cpuPercent: 40 },
    ] }));
    expect(doc.per_harness_footprint.codex).toMatchObject({ sessions: 2, mem_bytes_max: 400 * MIB, source: 'measured' });
  });

  it('keeps a usable learned footprint when the live sample is all stubs', () => {
    const prev = computeNodeCapacity(snap());
    const doc = computeNodeCapacity(snap({
      measuredAtMs: T0 + 60_000,
      sessions: [{ harness: 'codex', rootPid: 10, processes: 1, memBytes: 32 * 1024, cpuPercent: 0.1 }],
    }), prev);
    expect(doc.per_harness_footprint.codex).toMatchObject({ source: 'learned', mem_bytes_max: 600 * MIB, learned_at: prev.measured_at });
    expect(doc.agents_runnable_now.codex).toBe(15);
    expect(doc.basis.notes.some(n => n.includes('session minimum'))).toBe(true);
  });

  it('does not carry a learned footprint below the session floor', () => {
    // A document written before the floor existed can hold one; it must not
    // be carried forward as learned evidence.
    const prev = computeNodeCapacity(snap());
    prev.per_harness_footprint.codex!.mem_bytes_max = 512 * 1024;
    const doc = computeNodeCapacity(snap({
      measuredAtMs: T0 + 60_000,
      sessions: [{ harness: 'codex', rootPid: 10, processes: 1, memBytes: 32 * 1024, cpuPercent: 0.1 }],
    }), prev);
    expect(doc.per_harness_footprint.codex).toBeUndefined();
    expect(doc.agents_runnable_now.codex).toBeNull();
  });

  it('rejects a capacity document whose footprint is below the session floor', () => {
    const doc = JSON.parse(JSON.stringify(computeNodeCapacity(snap())));
    doc.per_harness_footprint.codex.mem_bytes_max = CAPACITY_POLICY.minSessionFootprintBytes - 1;
    expect(parseNodeCapacityDoc(doc)).toBeNull();
    doc.per_harness_footprint.codex.mem_bytes_max = CAPACITY_POLICY.minSessionFootprintBytes;
    expect(parseNodeCapacityDoc(doc)).not.toBeNull();
  });

  it('charges host busy cores per session when the process source has no CPU column', () => {
    const doc = computeNodeCapacity(snap({ processSource: 'pgrep+footprint', cpu: { cores: 18, load: [214.56, 115.14, 89.08], busyPercent: 95 },
      sessions: [{ harness: 'codex', rootPid: 1, processes: 3, memBytes: 500 * MIB, cpuPercent: null }] }));
    expect(doc.per_harness_footprint.codex?.cpu_cores_per_session).toBe(17.1);
    expect(doc.cpu.headroom_cores).toBe(0);
    expect(doc.agents_runnable_now.codex).toBe(0);
    expect(doc.basis.limiting.codex).toBe('cpu');
    expect(doc.cpu.run_queue_per_core).toBe(11.92);
    expect(doc.basis.notes.some(n => n.includes('upper bound'))).toBe(true);
  });

  it('bounds CPU cost per harness when per-process readings are incomplete', () => {
    const doc = computeNodeCapacity(snap({
      cpu: { cores: 8, load: null, busyPercent: 25 },
      sessions: [
        { harness: 'codex', rootPid: 10, processes: 1, memBytes: 400 * MIB, cpuPercent: 25 },
        { harness: 'codex', rootPid: 11, processes: 1, memBytes: 400 * MIB, cpuPercent: null },
        { harness: 'grok', rootPid: 20, processes: 1, memBytes: 150 * MIB, cpuPercent: null },
        { harness: 'claude', rootPid: 30, processes: 1, memBytes: 400 * MIB, cpuPercent: 50 },
      ],
    }));
    expect(doc.per_harness_footprint.codex?.cpu_cores_per_session).toBe(1);
    expect(doc.per_harness_footprint.grok?.cpu_cores_per_session).toBe(2);
    expect(doc.per_harness_footprint.claude?.cpu_cores_per_session).toBe(0.5);
    expect(doc.agents_runnable_now).toMatchObject({ codex: 4, grok: 2, claude: 9 });
  });

  it('fails closed on unknown pressure, and on an unreadable process table', () => {
    const unknown = computeNodeCapacity(snap({ mem: { totalBytes: 128 * GIB, freeBytes: 1, freePercent: 50, pressureLevel: null } }));
    expect(Object.values(unknown.agents_runnable_now).every(n => n === null)).toBe(true);
    const blind = computeNodeCapacity(snap({ processSource: 'unavailable', sessions: null }));
    expect(blind.basis.live_sessions).toBeNull();
    expect(blind.agents_runnable_now.codex).toBeNull();
  });

  it('rejects malformed documents', () => {
    const doc = JSON.parse(JSON.stringify(computeNodeCapacity(snap())));
    expect(parseNodeCapacityDoc({ ...doc, schema: 'x' })).toBeNull();
    expect(parseNodeCapacityDoc({ ...doc, node: '../etc' })).toBeNull();
    expect(parseNodeCapacityDoc({ ...doc, agents_runnable_now: { codex: -1 } })).toBeNull();
    expect(parseNodeCapacityDoc({ ...doc, per_harness_footprint: { codex: { mem_bytes_max: 0, cpu_cores_per_session: null } } })).toBeNull();
    expect(parseNodeCapacityDoc(null)).toBeNull();
  });

  it('rejects documents whose basis evidence block is absent or malformed', () => {
    const doc = JSON.parse(JSON.stringify(computeNodeCapacity(snap())));
    // basis is the recorded evidence behind every runnable/limiting verdict:
    // nodeCapacityText prints process_source and notes and indexes limiting
    // per harness, and the router's capacityHold reads limiting's values —
    // a document without a well-formed basis is malformed, not sparse.
    const { basis: _basis, ...noBasis } = doc;
    expect(parseNodeCapacityDoc(noBasis)).toBeNull();
    expect(parseNodeCapacityDoc({ ...doc, basis: null })).toBeNull();
    expect(parseNodeCapacityDoc({ ...doc, basis: 'unmeasured' })).toBeNull();
    expect(parseNodeCapacityDoc({ ...doc, basis: { ...doc.basis, process_source: 42 } })).toBeNull();
    expect(parseNodeCapacityDoc({ ...doc, basis: { ...doc.basis, live_sessions: -1 } })).toBeNull();
    expect(parseNodeCapacityDoc({ ...doc, basis: { ...doc.basis, live_sessions: 1.5 } })).toBeNull();
    expect(parseNodeCapacityDoc({ ...doc, basis: { ...doc.basis, live_sessions: 'x' } })).toBeNull();
    expect(parseNodeCapacityDoc({ ...doc, basis: { ...doc.basis, limiting: null } })).toBeNull();
    expect(parseNodeCapacityDoc({ ...doc, basis: { ...doc.basis, limiting: ['pressure'] } })).toBeNull();
    expect(parseNodeCapacityDoc({ ...doc, basis: { ...doc.basis, limiting: { codex: 4 } } })).toBeNull();
    expect(parseNodeCapacityDoc({ ...doc, basis: { ...doc.basis, notes: 'none' } })).toBeNull();
    expect(parseNodeCapacityDoc({ ...doc, basis: { ...doc.basis, notes: ['ok', 7] } })).toBeNull();
    expect(parseNodeCapacityDoc({ ...doc, basis: { ...doc.basis, policy: null } })).toBeNull();
    expect(parseNodeCapacityDoc({ ...doc, basis: { ...doc.basis, policy: ['x'] } })).toBeNull();
    // The same document with its real basis still parses — the gate rejects
    // malformed evidence, never a legitimately sparse reading.
    expect(parseNodeCapacityDoc(doc)).toEqual(doc);
    expect(parseNodeCapacityDoc({ ...doc, basis: { ...doc.basis, live_sessions: null } })).not.toBeNull();
  });

  it('requires valid routing measurements and accepts explicit unknowns', () => {
    const doc = computeNodeCapacity(snap());
    expect(parseNodeCapacityDoc({ ...doc, cpu: {} })).toBeNull();
    expect(parseNodeCapacityDoc({ ...doc, cpu: { ...doc.cpu, headroom_cores: '0' } })).toBeNull();
    expect(parseNodeCapacityDoc({ ...doc, mem_free: { ...doc.mem_free, headroom_bytes: -1 } })).toBeNull();
    expect(parseNodeCapacityDoc({ ...doc, mem_free: { ...doc.mem_free, pressure_level: '2' } })).toBeNull();
    expect(parseNodeCapacityDoc({ ...doc, swap: { ...doc.swap, growing: 'true' } })).toBeNull();
    const unknown = {
      ...doc,
      cpu: { ...doc.cpu, headroom_cores: null },
      mem_free: { ...doc.mem_free, headroom_bytes: null, pressure_level: null },
      swap: { ...doc.swap, growing: null },
    };
    expect(parseNodeCapacityDoc(unknown)).toEqual(unknown);
  });
});

describe('phm node capacity / route CLI', () => {
  it('writes the document atomically with mode 0600 and refuses a non-file target', async () => {
    const { mkdtempSync, statSync, readFileSync, mkdirSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { writeCapacityDoc } = await import('../src/cli/node-capacity.js');
    const dir = mkdtempSync(join(tmpdir(), 'node-cap-'));
    const doc = computeNodeCapacity(snap());
    await writeCapacityDoc(join(dir, 'node-capacity.json'), doc);
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, 'node-capacity.json')).mode & 0o777).toBe(0o600);
    }
    expect(parseNodeCapacityDoc(JSON.parse(readFileSync(join(dir, 'node-capacity.json'), 'utf8')))).toEqual(doc);
    mkdirSync(join(dir, 'taken'));
    await expect(writeCapacityDoc(join(dir, 'taken'), doc)).rejects.toThrow(/not a regular file/);
  });

  it('creates missing --out parent directories and refuses a file in the way', async () => {
    const { mkdtempSync, writeFileSync, statSync, readFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { writeCapacityDoc } = await import('../src/cli/node-capacity.js');
    const dir = mkdtempSync(join(tmpdir(), 'node-cap-parents-'));
    const doc = computeNodeCapacity(snap());
    // The documented ~/.ashlr-runs/metrics/ path does not exist on a fresh
    // install; the write must make it rather than fail the first run.
    const nested = join(dir, 'runs', 'metrics', 'node-capacity.json');
    await writeCapacityDoc(nested, doc);
    expect(parseNodeCapacityDoc(JSON.parse(readFileSync(nested, 'utf8')))).toEqual(doc);
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, 'runs', 'metrics')).mode & 0o777).toBe(0o700);
    }
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'x');
    await expect(writeCapacityDoc(join(blocker, 'cap.json'), doc)).rejects.toThrow();
  });

  it('routes from files and reports JSON', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { cmdNodeRoute } = await import('../src/cli/node-capacity.js');
    const dir = mkdtempSync(join(tmpdir(), 'node-route-'));
    const file = (name: string, value: unknown) => { writeFileSync(join(dir, name), JSON.stringify(value)); return join(dir, name); };
    const doc = computeNodeCapacity(snap({ measuredAtMs: Date.now() }));
    const cap = file('cap.json', doc);
    const malformed = file('malformed.json', { ...doc, cpu: { ...doc.cpu, headroom_cores: '0' } });
    const costs = file('costs.json', [{ provider: 'grok', model: 'grok-5', harness: 'grok', tokensPerJob: 1e6, minutesPerJob: 20 }]);
    const jobs = file('jobs.json', [{ id: 'j1' }]);
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => { lines.push(line); };
    try {
      expect(await cmdNodeRoute(['--capacity', cap, '--costs', costs, '--jobs', jobs, '--json'])).toBe(0);
      expect(await cmdNodeRoute(['--capacity', costs, '--costs', costs, '--jobs', jobs, '--json'])).toBe(2);
      expect(await cmdNodeRoute(['--capacity', malformed, '--costs', costs, '--jobs', jobs, '--json'])).toBe(2);
      expect(await cmdNodeRoute(['--bogus', '--json'])).toBe(2);
    } finally { console.log = log; }
    expect(JSON.parse(lines[0]!)).toMatchObject({ schemaVersion: 1, command: 'route', readOnly: true,
      schema: 'phantom.node-route.v1', plan: [{ jobId: 'j1', nodeId: 'mbp', provider: 'grok' }] });
    expect(JSON.parse(lines[1]!).error.message).toMatch(/node-capacity\.v1/);
    expect(JSON.parse(lines[2]!).error.message).toMatch(/node-capacity\.v1/);
  });

  it('reads every *.json document under --capacity-dir and mixes with --capacity', async () => {
    const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { cmdNode } = await import('../src/cli/node.js');
    const dir = mkdtempSync(join(tmpdir(), 'node-route-dir-'));
    const capsA = join(dir, 'caps-a'), capsB = join(dir, 'caps-b');
    mkdirSync(capsA); mkdirSync(capsB);
    const file = (name: string, value: unknown) => { writeFileSync(join(dir, name), JSON.stringify(value)); return join(dir, name); };
    const costs = file('costs.json', [{ provider: 'grok', model: 'grok-5', harness: 'grok', tokensPerJob: 1e6, minutesPerJob: 20 }]);
    const jobs = file('jobs.json', [{ id: 'j1' }]);
    const named = computeNodeCapacity(snap({ node: 'mbp', measuredAtMs: Date.now() }));
    const droppedA = computeNodeCapacity(snap({ node: 'air', measuredAtMs: Date.now() }));
    const droppedB = computeNodeCapacity(snap({ node: 'studio', measuredAtMs: Date.now() }));
    writeFileSync(join(capsA, 'air.json'), JSON.stringify(droppedA));
    writeFileSync(join(capsB, 'studio.json'), JSON.stringify(droppedB));
    // Non-.json entries are not capacity inputs: a crashed --out temp file
    // and a note must neither fail the read nor count as a node.
    writeFileSync(join(capsA, '.node-capacity-old.tmp'), '{');
    writeFileSync(join(capsA, 'notes.txt'), 'not json');
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => { lines.push(line); };
    try {
      // --capacity still names its documents; each --capacity-dir contributes
      // its *.json files, and the = spelling parses the same as the space form.
      expect(await cmdNode(['route', '--capacity', file('named.json', named), '--capacity-dir', capsA, `--capacity-dir=${capsB}`, '--costs', costs, '--jobs', jobs, '--json'])).toBe(0);
    } finally { console.log = log; rmSync(dir, { recursive: true, force: true }); }
    const out = JSON.parse(lines[0]!);
    expect(out.plan[0]).toMatchObject({ jobId: 'j1' });
    expect(['mbp', 'air', 'studio']).toContain(out.plan[0].nodeId);
    // fleet_runnable sums every fresh node's measured runnable sessions.
    const codex = [named, droppedA, droppedB].reduce((sum, d) => sum + (d.agents_runnable_now.codex ?? 0), 0);
    expect(out.fleet_runnable.codex).toBe(codex);
  });

  it('refuses --capacity-dir sources that hold no usable capacity documents', async () => {
    const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { cmdNodeRoute } = await import('../src/cli/node-capacity.js');
    const dir = mkdtempSync(join(tmpdir(), 'node-route-dir-bad-'));
    const caps = join(dir, 'caps'), empty = join(dir, 'empty');
    mkdirSync(caps); mkdirSync(empty);
    const file = (name: string, value: unknown) => { writeFileSync(join(dir, name), JSON.stringify(value)); return join(dir, name); };
    const costs = file('costs.json', [{ provider: 'grok', model: 'grok-5', harness: 'grok', tokensPerJob: 1e6, minutesPerJob: 20 }]);
    const jobs = file('jobs.json', [{ id: 'j1' }]);
    const doc = computeNodeCapacity(snap({ measuredAtMs: Date.now() }));
    // A .json file that is not a capacity document fails the read naming the
    // file — silently dropping it would under-report the fleet.
    writeFileSync(join(caps, 'bad.json'), JSON.stringify([{ provider: 'grok' }]));
    writeFileSync(join(caps, 'broken.json'), '{');
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => { lines.push(line); };
    try {
      expect(await cmdNodeRoute(['--capacity-dir', caps, '--costs', costs, '--jobs', jobs, '--json'])).toBe(2);
      // Sorted order reads bad.json first; either refusal names its file.
      expect(JSON.parse(lines.at(-1)!).error.message).toMatch(/bad\.json is not a phantom\.node-capacity\.v1 document/);
      lines.length = 0;
      // An empty drop folder and a non-directory path are usage failures too.
      expect(await cmdNodeRoute(['--capacity-dir', empty, '--costs', costs, '--jobs', jobs, '--json'])).toBe(2);
      expect(JSON.parse(lines.at(-1)!).error.message).toContain('holds no *.json files');
      lines.length = 0;
      expect(await cmdNodeRoute(['--capacity-dir', costs, '--costs', costs, '--jobs', jobs, '--json'])).toBe(2);
      expect(JSON.parse(lines.at(-1)!).error.message).toContain('is not a directory');
      lines.length = 0;
      expect(await cmdNodeRoute(['--capacity-dir', join(dir, 'missing'), '--costs', costs, '--jobs', jobs, '--json'])).toBe(2);
      expect(JSON.parse(lines.at(-1)!).error.message).toContain('cannot read');
      lines.length = 0;
      // Invalid JSON fails without exposing the file contents.
      const good = join(dir, 'good');
      mkdirSync(good);
      writeFileSync(join(good, 'mbp.json'), JSON.stringify(doc));
      writeFileSync(join(good, 'broken.json'), '{');
      expect(await cmdNodeRoute(['--capacity-dir', good, '--costs', costs, '--jobs', jobs, '--json'])).toBe(2);
      expect(JSON.parse(lines.at(-1)!).error.message).toMatch(/broken\.json is not valid JSON/);
    } finally { console.log = log; rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses oversized capacity directories without producing a partial plan', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { cmdNodeRoute } = await import('../src/cli/node-capacity.js');
    const dir = mkdtempSync(join(tmpdir(), 'node-route-dir-limit-'));
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => { lines.push(line); };
    try {
      const dense = join(dir, 'dense');
      mkdirSync(dense);
      for (let i = 0; i < 257; i++) writeFileSync(join(dense, `node-${i}.json`), 'not JSON');
      const args = ['--costs', 'unused-costs.json', '--jobs', 'unused-jobs.json', '--json'];
      expect(await cmdNodeRoute(['--capacity-dir', dense, ...args])).toBe(2);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({
        error: { message: expect.stringContaining('256 total directory document limit') },
      });
      expect(JSON.parse(lines.at(-1)!)).not.toHaveProperty('plan');

      const sparse = join(dir, 'sparse');
      mkdirSync(sparse);
      for (let i = 0; i < 4097; i++) writeFileSync(join(sparse, `note-${i}.txt`), '');
      expect(await cmdNodeRoute(['--capacity-dir', sparse, ...args])).toBe(2);
      expect(JSON.parse(lines.at(-1)!).error.message).toContain('4096 directory entries');
    } finally { console.log = log; rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  it('routes from a capacity document captured from capacity --json stdout', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { cmdNodeRoute } = await import('../src/cli/node-capacity.js');
    const dir = mkdtempSync(join(tmpdir(), 'node-route-enveloped-'));
    const file = (name: string, value: unknown) => { writeFileSync(join(dir, name), JSON.stringify(value)); return join(dir, name); };
    const doc = computeNodeCapacity(snap({ measuredAtMs: Date.now() }));
    // `phm node capacity --json` prints the document inside the shared command
    // envelope; a caller piping stdout into a file hands route exactly this.
    const enveloped = { schemaVersion: 1, command: 'capacity', ...doc };
    expect(parseNodeCapacityDoc(enveloped)).not.toBeNull();
    const cap = file('cap.json', enveloped);
    const costs = file('costs.json', [{ provider: 'grok', model: 'grok-5', harness: 'grok', tokensPerJob: 1e6, minutesPerJob: 20 }]);
    const jobs = file('jobs.json', [{ id: 'j1' }]);
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => { lines.push(line); };
    try {
      expect(await cmdNodeRoute(['--capacity', cap, '--costs', costs, '--jobs', jobs, '--json'])).toBe(0);
    } finally { console.log = log; }
    expect(JSON.parse(lines[0]!)).toMatchObject({ schemaVersion: 1, command: 'route',
      plan: [{ jobId: 'j1', nodeId: 'mbp', provider: 'grok' }] });
  });

  it('trims --exhausted items and refuses a real provider beside an empty entry', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { cmdNodeRoute } = await import('../src/cli/node-capacity.js');
    const dir = mkdtempSync(join(tmpdir(), 'node-route-exhausted-'));
    const file = (name: string, value: unknown) => { writeFileSync(join(dir, name), JSON.stringify(value)); return join(dir, name); };
    const doc = computeNodeCapacity(snap({ measuredAtMs: Date.now() }));
    const cap = file('cap.json', doc);
    const costs = file('costs.json', [
      { provider: 'grok', model: 'grok-5', harness: 'grok', tokensPerJob: 1e6, minutesPerJob: 20 },
      { provider: 'claude', model: 'claude-x', harness: 'claude', tokensPerJob: 1e6, minutesPerJob: 20 },
    ]);
    const jobs = file('jobs.json', [{ id: 'j1', providers: ['grok', 'claude'] }]);
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => { lines.push(line); };
    try {
      // 'grok,' used to mark only grok exhausted — the empty item was filtered
      // before the provider match, silently narrowing the operator's list.
      expect(await cmdNodeRoute(['--capacity', cap, '--costs', costs, '--jobs', jobs, '--exhausted', 'grok,', '--json'])).toBe(2);
      expect(JSON.parse(lines.at(-1)!).error.message).toContain('empty entry');
      lines.length = 0;
      // Items trim, so 'grok, claude' exhausts both and the job has nowhere to go.
      expect(await cmdNodeRoute(['--capacity', cap, '--costs', costs, '--jobs', jobs, '--exhausted', 'grok, claude', '--json'])).toBe(0);
      expect(JSON.parse(lines[0]!).plan[0]).toMatchObject({ jobId: 'j1', nodeId: null });
      lines.length = 0;
      // An all-separator value stays an empty list, like an absent flag.
      expect(await cmdNodeRoute(['--capacity', cap, '--costs', costs, '--jobs', jobs, '--exhausted', ',', '--json'])).toBe(0);
      expect(JSON.parse(lines[0]!).plan[0]).toMatchObject({ jobId: 'j1', nodeId: 'mbp' });
    } finally { console.log = log; }
  });

  it('reports fleet-wide runnable sessions per harness next to the plan', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { cmdNodeRoute } = await import('../src/cli/node-capacity.js');
    const dir = mkdtempSync(join(tmpdir(), 'node-route-fleet-'));
    const file = (name: string, value: unknown) => { writeFileSync(join(dir, name), JSON.stringify(value)); return join(dir, name); };
    const doc = computeNodeCapacity(snap({ measuredAtMs: Date.now() }));
    const cap = file('cap.json', doc);
    const costs = file('costs.json', [{ provider: 'grok', model: 'grok-5', harness: 'grok', tokensPerJob: 1e6, minutesPerJob: 20 }]);
    const jobs = file('jobs.json', [{ id: 'j1' }]);
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => { lines.push(line); };
    try {
      expect(await cmdNodeRoute(['--capacity', cap, '--costs', costs, '--jobs', jobs, '--json'])).toBe(0);
      expect(await cmdNodeRoute(['--capacity', cap, '--costs', costs, '--jobs', jobs])).toBe(0);
    } finally { console.log = log; }
    const out = JSON.parse(lines[0]!);
    // The fleet rollup counts this node's measured runnable sessions and keeps
    // harnesses no fresh node can answer for at null, never a fabricated zero.
    expect(out.fleet_runnable.codex).toBe(doc.agents_runnable_now.codex);
    expect(out.fleet_runnable.grok).toBe(doc.agents_runnable_now.grok);
    expect(out.fleet_runnable.devin).toBeNull();
    expect(lines[1]).toContain('fleet runnable now:');
    expect(lines[1]).toContain(`codex=${doc.agents_runnable_now.codex}`);
    expect(lines[1]).toContain('devin=unknown');
    expect(lines[2]).toContain('j1 -> mbp');
  });

  it('refuses a repeated single-value flag but allows the repeatable ones', async () => {
    const { cmdNodeCapacity, cmdNodeRoute } = await import('../src/cli/node-capacity.js');
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => { lines.push(line); };
    try {
      // A second --costs/--jobs/--nodes/--outcomes/--runs-dir file is user error:
      // the route takes exactly one of each, so the repeat is refused before any
      // file is read rather than silently planning from the first.
      for (const dup of ['--costs', '--jobs', '--outcomes', '--runs-dir', '--nodes']) {
        lines.length = 0;
        expect(await cmdNodeRoute(['--capacity', 'a', dup, 'x', dup, 'y', '--json'])).toBe(2);
        expect(JSON.parse(lines[0]!).error.message).toContain(`${dup} was given more than once`);
      }
      // --capacity documents and --exhausted lists are repeatable by design, so
      // a repeat passes argv validation and fails later on the missing file.
      lines.length = 0;
      expect(await cmdNodeRoute(['--capacity', 'a', '--capacity', 'b', '--costs', 'c', '--jobs', 'd', '--json'])).toBe(2);
      expect(JSON.parse(lines[0]!).error.message).not.toContain('more than once');
      // capacity's valued flags are all single-value.
      lines.length = 0;
      expect(await cmdNodeCapacity(['--out', 'a', '--out', 'b', '--json'])).toBe(2);
      expect(JSON.parse(lines[0]!).error.message).toContain('--out was given more than once');
      lines.length = 0;
      expect(await cmdNodeCapacity(['--node', 'a', '--node', 'b', '--json'])).toBe(2);
      expect(JSON.parse(lines[0]!).error.message).toContain('--node was given more than once');
    } finally { console.log = log; }
  });

  it('accepts --flag=value spellings on both verbs, with the same refusals', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { cmdNodeCapacity, cmdNodeRoute } = await import('../src/cli/node-capacity.js');
    const dir = mkdtempSync(join(tmpdir(), 'node-route-eq-'));
    const file = (name: string, value: unknown) => { writeFileSync(join(dir, name), JSON.stringify(value)); return join(dir, name); };
    const doc = computeNodeCapacity(snap({ measuredAtMs: Date.now() }));
    const air = computeNodeCapacity(snap({ node: 'air', measuredAtMs: Date.now() }));
    const cap = file('cap.json', doc), cap2 = file('cap2.json', air);
    const costs = file('costs.json', [{ provider: 'grok', model: 'grok-5', harness: 'grok', tokensPerJob: 1e6, minutesPerJob: 20 }]);
    const jobs = file('jobs.json', [{ id: 'j1' }]);
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => { lines.push(line); };
    try {
      // Every valued flag takes the = spelling, and the repeatable
      // --capacity mixes spellings across documents.
      expect(await cmdNodeRoute([`--capacity=${cap}`, `--capacity=${cap2}`, `--costs=${costs}`, `--jobs=${jobs}`, '--json'])).toBe(0);
      const plan = JSON.parse(lines[0]!).plan;
      expect(plan).toHaveLength(1);
      expect(['mbp', 'air']).toContain(plan[0].nodeId);
      lines.length = 0;
      // Space and = forms mix freely inside one invocation.
      expect(await cmdNodeRoute(['--capacity', cap, `--costs=${costs}`, '--jobs', jobs, '--json'])).toBe(0);
      expect(JSON.parse(lines[0]!).plan[0]).toMatchObject({ jobId: 'j1' });
      lines.length = 0;
      // A repeat across spellings is still the duplicate refusal, and a
      // bare flag never takes a value.
      for (const args of [
        ['--costs=a', '--costs=b', '--capacity=c', '--jobs=d', '--json'],
        ['--costs', 'a', '--costs=b', '--capacity=c', '--jobs=d', '--json'],
        ['--jobs=a', '--jobs', 'b', '--capacity=c', '--costs=d', '--json'],
        [`--capacity=${cap}`, `--costs=${costs}`, `--jobs=${jobs}`, '--json=x', '--json'],
        [`--capacity=${cap}`, `--costs=${costs}`, `--jobs=${jobs}`, '--outcomes-ledger=x', '--json'],
      ]) {
        expect(await cmdNodeRoute(args)).toBe(2);
        expect(JSON.parse(lines.at(-1)!).error.code).toBe('usage');
        lines.length = 0;
      }
      expect(await cmdNodeCapacity(['--node=a', '--node', 'b', '--json'])).toBe(2);
      expect(JSON.parse(lines.at(-1)!).error.message).toContain('--node was given more than once');
      lines.length = 0;
      expect(await cmdNodeCapacity(['--node=', '--json'])).toBe(2);
      expect(JSON.parse(lines.at(-1)!).error.message).toContain('invalid --node id');
    } finally { console.log = log; }
  });

  it('refuses a hostname that cannot form a node id and does not write --out', async () => {
    const { mkdtempSync, existsSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { cmdNodeCapacity } = await import('../src/cli/node-capacity.js');
    const dir = mkdtempSync(join(tmpdir(), 'node-cap-refuse-'));
    const out = join(dir, 'cap.json');
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => { lines.push(line); };
    try {
      // '_hidden' survives the hostname fold but fails the document's leading
      // alphanumeric rule — the same cause a bare join refuses by name.
      const code = await cmdNodeCapacity(['--out', out, '--json'], { measure: async () => snap({ node: '_hidden' }) });
      expect(code).toBe(2);
      expect(JSON.parse(lines.at(-1)!).error.message).toContain('hostname cannot form a node id');
      expect(existsSync(out)).toBe(false);
      // A hostname that does form an id still writes. The refusal is the id
      // shape, not measurement itself.
      lines.length = 0;
      const ok = join(dir, 'ok.json');
      expect(await cmdNodeCapacity(['--out', ok, '--json'], { measure: async () => snap({ node: 'My-MacBook-Pro.local' }) })).toBe(0);
      expect(existsSync(ok)).toBe(true);
      expect(JSON.parse(lines.at(-1)!).node).toBe('My-MacBook-Pro.local');
    } finally { console.log = log; }
  });

  it('marks readOnly on the invocations that write nothing and leaves --out unmarked', async () => {
    const { mkdtempSync, existsSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { cmdNodeCapacity } = await import('../src/cli/node-capacity.js');
    const dir = mkdtempSync(join(tmpdir(), 'node-cap-readonly-'));
    const out = join(dir, 'cap.json');
    const measure = async () => snap();
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => { lines.push(line); };
    try {
      // A bare measurement writes nothing, so its --json reply carries the
      // same readOnly marker every node read stamps — the would-be
      // invocation rule lanes applies to --init.
      expect(await cmdNodeCapacity(['--json'], { measure })).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ schemaVersion: 1, command: 'capacity', readOnly: true,
        schema: 'phantom.node-capacity.v1' });
      // --out persists the document, so that spelling stays unmarked even
      // though the printed document itself is unchanged.
      lines.length = 0;
      expect(await cmdNodeCapacity(['--out', out, '--json'], { measure })).toBe(0);
      expect(existsSync(out)).toBe(true);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ command: 'capacity', schema: 'phantom.node-capacity.v1' });
      expect(JSON.parse(lines.at(-1)!).readOnly).toBeUndefined();
      // The = spelling is the same write intent.
      lines.length = 0;
      const eq = join(dir, 'eq.json');
      expect(await cmdNodeCapacity([`--out=${eq}`, '--json'], { measure })).toBe(0);
      expect(JSON.parse(lines.at(-1)!).readOnly).toBeUndefined();
      // Usage failures follow the same intent: no --out names a read, an
      // --out spelling — even one the validator rejects — names the write.
      lines.length = 0;
      expect(await cmdNodeCapacity(['--bogus', '--json'], { measure })).toBe(2);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ command: 'capacity', readOnly: true });
      lines.length = 0;
      expect(await cmdNodeCapacity(['--out', out, '--bogus', '--json'], { measure })).toBe(2);
      expect(JSON.parse(lines.at(-1)!).readOnly).toBeUndefined();
    } finally { console.log = log; }
  });

  it('prints text-mode capacity at display precision and keeps unknown unknown', async () => {
    const { nodeCapacityText } = await import('../src/cli/node-capacity.js');
    // A previous sample 90 s back makes swapouts/min a repeating decimal, and
    // load/headroom carry the raw floats a live measurement produces; text
    // mode rounds for reading while the document keeps every digit.
    const prev = computeNodeCapacity(snap({ measuredAtMs: T0 - 90_000,
      swap: { usedBytes: 7 * GIB, totalBytes: 8 * GIB, swapoutsTotal: 993 } }));
    const doc = computeNodeCapacity(snap({
      cpu: { cores: 8, load: [5.20068359375, 4.87654321, 4.1], busyPercent: 26.26407470760234 },
      swap: { usedBytes: 7 * GIB, totalBytes: 8 * GIB, swapoutsTotal: 1_000 },
    }), prev);
    const text = nodeCapacityText(doc);
    expect(text).toContain('cpu: 8 cores, busy 26.3%, load 5.20, headroom 4.70 cores');
    // The swap line carries the growth verdict behind every harness's
    // swap-growth limiter: flat used-bytes reads 0.00 GiB/min and 4.67
    // swapouts/min is under the 100/min threshold, so growing reads no.
    expect(text).toContain('swap: used 7.0 GiB, swapouts/min 4.67, growth 0.00 GiB/min, growing no');
    // The document itself is untouched: --json and --out keep full precision.
    expect(doc.cpu.load_1m).toBe(5.20068359375);
    expect(doc.cpu.headroom_cores).toBeCloseTo(4.698874023391813);
    expect(doc.swap.swapouts_per_min).toBeCloseTo(14 / 3);
    const unmeasured = nodeCapacityText(computeNodeCapacity(snap({ cpu: { cores: 8, load: null, busyPercent: null } })));
    expect(unmeasured).toContain('load unknown, headroom unknown cores');
    // No previous document: the rates and the growing verdict stay unknown
    // while the measured used-bytes still report — never a guessed 0 or false.
    expect(unmeasured).toContain('swap: used 7.0 GiB, swapouts/min unknown, growth unknown, growing unknown');
  });

  it('prints the swap-growth verdict and rate that hold every harness at runnable 0', async () => {
    const { nodeCapacityText } = await import('../src/cli/node-capacity.js');
    // Swap used-bytes climbs and swapouts/min clears the 100/min threshold, so
    // the document marks growing true and every harness's limiter reads
    // swap-growth — the swap line must show that verdict, not just the rate.
    const prev = computeNodeCapacity(snap({ measuredAtMs: T0 - 60_000,
      swap: { usedBytes: 7 * GIB, totalBytes: 8 * GIB, swapoutsTotal: 1_000 } }));
    const doc = computeNodeCapacity(snap({ measuredAtMs: T0,
      swap: { usedBytes: 7.5 * GIB, totalBytes: 8 * GIB, swapoutsTotal: 1_000 + MEMORY_GUARD.growingSwapoutsPerMin } }), prev);
    expect(doc.swap.growing).toBe(true);
    const text = nodeCapacityText(doc);
    expect(text).toContain('growth 0.50 GiB/min, growing yes');
    expect(text).toContain('swap-growth');
  });

  it('refuses an explicit --previous that is missing, invalid or not a capacity document', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { cmdNodeCapacity } = await import('../src/cli/node-capacity.js');
    const dir = mkdtempSync(join(tmpdir(), 'node-cap-prev-'));
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{not json');
    const wrong = join(dir, 'wrong.json');
    writeFileSync(wrong, JSON.stringify({ hello: 'world' }));
    const missing = join(dir, 'missing.json');
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => { lines.push(line); };
    try {
      // An explicit --previous is an operator assertion the file exists and
      // parses — the same refusal route gives --capacity/--costs/--jobs,
      // never a silent drop that would report fresh swap growth as if none
      // was supplied.
      for (const [path, want] of [
        [missing, 'cannot read'],
        [bad, 'not valid JSON'],
        [wrong, 'is not a phantom.node-capacity.v1 document'],
      ] as const) {
        lines.length = 0;
        expect(await cmdNodeCapacity(['--previous', path, '--json'], { measure: async () => snap() })).toBe(2);
        const error = JSON.parse(lines.at(-1)!).error;
        expect(error.message).toContain('--previous');
        expect(error.message).toContain(want);
      }
      // A readable capacity document still supplies the rates: 500 swapouts
      // and 1 GiB of swap growth over the 60 s gap.
      const good = join(dir, 'good.json');
      writeFileSync(good, JSON.stringify(computeNodeCapacity(snap({
        measuredAtMs: T0 - 60_000,
        swap: { usedBytes: 6 * GIB, totalBytes: 8 * GIB, swapoutsTotal: 500 },
      }))));
      lines.length = 0;
      expect(await cmdNodeCapacity(['--previous', good, '--json'], { measure: async () => snap() })).toBe(0);
      const doc = JSON.parse(lines.at(-1)!);
      expect(doc.swap.swapouts_per_min).toBe(500);
      expect(doc.swap.growth_bytes_per_min).toBe(GIB);
      expect(doc.basis.notes.some((n: string) => n.includes('could not be used'))).toBe(false);
    } finally { console.log = log; }
  });

  it('notes an unusable implicit --out previous instead of dropping it silently', async () => {
    const { mkdtempSync, writeFileSync, readFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { cmdNodeCapacity } = await import('../src/cli/node-capacity.js');
    const dir = mkdtempSync(join(tmpdir(), 'node-cap-outprev-'));
    const corrupt = join(dir, 'cap.json');
    writeFileSync(corrupt, '{truncated');
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => { lines.push(line); };
    try {
      // The scheduled-writer path: --out doubles as the previous document.
      // A corrupt file must not kill the measurement, but the document has
      // to say why its rates and learned footprints report fresh.
      expect(await cmdNodeCapacity(['--out', corrupt, '--json'], { measure: async () => snap() })).toBe(0);
      const doc = JSON.parse(lines.at(-1)!);
      const note = doc.basis.notes.find((n: string) => n.includes('could not be used'));
      expect(note).toContain(corrupt);
      expect(note).toContain('not valid JSON');
      // The note is part of the written document, so the next run's --out
      // read sees a valid previous again.
      const written = JSON.parse(readFileSync(corrupt, 'utf8'));
      expect(written.basis.notes).toContain(note);
      // A missing --out (first run) and a valid one stay note-free.
      lines.length = 0;
      const fresh = join(dir, 'fresh.json');
      expect(await cmdNodeCapacity(['--out', fresh, '--json'], { measure: async () => snap() })).toBe(0);
      expect(JSON.parse(lines.at(-1)!).basis.notes.some((n: string) => n.includes('could not be used'))).toBe(false);
      lines.length = 0;
      expect(await cmdNodeCapacity(['--out', corrupt, '--json'], { measure: async () => snap() })).toBe(0);
      expect(JSON.parse(lines.at(-1)!).basis.notes.some((n: string) => n.includes('could not be used'))).toBe(false);
    } finally { console.log = log; }
  });
});
