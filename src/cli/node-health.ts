import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { installLaunchdPlistTransaction } from '../core/daemon/launchd-plist-transaction.js';
import { readPoolConfig } from '../core/drive/nodes/pool-host.js';
import { executableFile } from '../core/drive/nodes/provider-binary.js';
import { buildToolPath } from '../core/run/tool-path.js';

export const NODE_HEALTH_USAGE = 'phm node health install --bin <absolute-phm> [--json]\nphm node health refresh [--json]';
const LABEL = 'ai.ashlr.node-health';
const xml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const good = { ok: true, stdout: '', stderr: '' };

export function nodeHealthPlist(binary: string, toolPath: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>ProgramArguments</key><array>
    <string>${xml(binary)}</string><string>node</string><string>health</string><string>refresh</string><string>--json</string>
  </array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(toolPath)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>60</integer>
  <key>ProcessType</key><string>Background</string>
</dict></plist>
`;
}

function launchctl(...args: string[]) {
  const child = spawnSync('/bin/launchctl', args, { encoding: 'utf8', timeout: 5_000, killSignal: 'SIGKILL',
    maxBuffer: 256 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  return { ok: child.status === 0 && !child.error, stdout: child.stdout ?? '', stderr: child.stderr ?? '',
    absent: !child.error && /could not find (?:specified )?service|no such process/i.test(child.stderr ?? '') };
}

function installHealthAgent(binary: string): void {
  if (!isAbsolute(binary) || [...binary].some(char => char.charCodeAt(0) < 32) || !executableFile(binary)) throw new Error('Invalid executable');
  const home = homedir();
  const domain = `gui/${process.getuid?.()}`;
  const target = `${domain}/${LABEL}`;
  const path = join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
  const content = nodeHealthPlist(binary, buildToolPath({ prepend: [dirname(binary), dirname(process.execPath)], basePath: '' }));
  const current = launchctl('print', target);
  if (current.ok) {
    const entry = lstatSync(path);
    if (entry.isFile() && entry.uid === process.getuid?.() && (entry.mode & 0o022) === 0 &&
        entry.size < 16_384 && readFileSync(path, 'utf8') === content) return;
  } else if (!current.absent) {
    // With no current GUI login, install the saved Aqua agent for the next login.
    const gui = launchctl('print', domain);
    if (gui.ok || !/could not find domain|no such process/i.test(gui.stderr)) throw new Error('Unknown launchd state');
  }
  const active = launchctl('print', domain).ok;
  const unload = () => {
    const result = launchctl('bootout', target);
    return result.absent ? good : result;
  };
  const load = () => launchctl('bootstrap', domain, path);
  installLaunchdPlistTransaction({
    plistPath: path, trustedRoot: home, content, lockDir: join(home, '.ashlr', 'locks'),
    operationLabel: 'node-health',
    preflight: ({ hasPrior }) => current.ok && !hasPrior ? { ...good, ok: false } : good,
    unload: active ? unload : () => good,
    load: active ? load : () => good,
    rollback: active && current.ok ? load : () => good,
  });
}

/** Enrollment through an installed CLI can register the job immediately.
 * Source invocations leave installation to the release or source installer. */
export function registerEnrolledNodeHealth(): 'installed' | 'unavailable' | undefined {
  if (process.platform !== 'darwin') return undefined;
  const binary = [process.argv[1], process.execPath].find(path => path && isAbsolute(path) &&
    ['ashlr', 'phm'].includes(basename(path)) && executableFile(path));
  if (!binary) return undefined;
  try { installHealthAgent(binary); return 'installed'; }
  catch { return 'unavailable'; }
}

export async function cmdNodeHealth(args: string[]): Promise<number> {
  const [action, ...flags] = args;
  const json = flags.includes('--json');
  const emit = (result: object, message: string, code: number) => {
    console.log(json ? JSON.stringify({ schemaVersion: 1, command: 'node health', ...result }) : message);
    return code;
  };
  const operands = flags.filter(flag => flag !== '--json');
  const auto = operands[0] === '--if-enrolled';
  if (auto) operands.shift();
  if (args.includes('--help') || args.includes('-h')) return emit({ usage: NODE_HEALTH_USAGE }, NODE_HEALTH_USAGE, 0);
  const refresh = action === 'refresh' && !auto && operands.length === 0;
  const install = action === 'install' && operands.length === 2 && operands[0] === '--bin';
  if (flags.filter(flag => flag === '--json').length > 1 || !(refresh || install)) {
    return emit({ error: 'usage', usage: NODE_HEALTH_USAGE }, NODE_HEALTH_USAGE, 2);
  }
  try {
    const config = readPoolConfig();
    if (!config || process.platform !== 'darwin') return emit({ state: 'skipped', reason: 'Requires an enrolled Mac.' },
      'Node health requires an enrolled Mac.', auto ? 0 : 1);
    if (action === 'install') {
      installHealthAgent(operands[1]!);
      return emit({ state: 'installed' }, 'Node health refresh installed for the graphical login session.', 0);
    }
    const { refreshNodeHealth } = await import('../core/fleet/node-health-refresh.js');
    const recorded = await refreshNodeHealth(config);
    return emit(recorded, recorded.primary ? 'Node health refreshed.' :
      recorded.local ? 'Node health saved locally. The primary did not accept the report.' : 'Node health requires an Aqua login and a hardware identifier.',
    recorded.primary ? 0 : 1);
  } catch {
    return emit({ error: 'unavailable' }, 'Node health operation could not complete.', 1);
  }
}
