import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { isDriveTarget } from '../core/drive/apps.js';
import { driveLoop, type DriveDependencies } from '../core/drive/supervisor.js';
import { readDrivePressure } from '../core/drive/host-pressure.js';
import { checkDrivePublisher, ScriptDriveBridge } from '../core/drive/script-bridge.js';

const HELP = `Apps: phm drive <devin|claude|codex|phantom> <start|status|send-prompt|read-result> --json
      [--prompt <text>] [--handle <session>] [--seat <id>] [--project <path>]
See docs/APP-DRIVE.md for authenticated loopback setup.

Usage: phm drive [--once] [--dry-run] [--tick <seconds>]
                 [--bridge <absolute-path>] [--publisher <absolute-path/publish.sh>]
                 [--pause-file <absolute-path>]

Supervise the host queue through the phm-drive/v1 bridge. Default tick: 30s.
--once --dry-run reads and plans only. No reaping, launch, publishing or writes.
Live operation requires a host bridge implementing shared dispatchd ownership,
DRIVER-1 transitions and #1014 admission. See docs/DRIVE.md before cutover.
The command never installs a service or stops dispatchd.
`;

export interface DriveOptions {
  once: boolean; dryRun: boolean; tickMs: number; bridge: string; publisher: string; pauseFile: string;
}

function driveError(message: string, why: string, fix: string): string {
  return `${message}\nwhy: ${why}\nfix: ${fix}`;
}
export function parseDriveOptions(args: string[], home = homedir()): DriveOptions {
  const root = join(home, '.ashlr-runs', 'queue');
  const options: DriveOptions = { once: false, dryRun: false, tickMs: 30_000,
    bridge: join(root, 'drive-bridge'), publisher: join(root, 'publish.sh'), pauseFile: join(home, '.ashlr-runs', 'PAUSE') };
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (seen.has(arg)) throw new Error('Duplicate drive option');
    seen.add(arg);
    if (arg === '--once') options.once = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (['--tick', '--bridge', '--publisher', '--pause-file'].includes(arg)) {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new Error('Missing drive option value');
      if (arg === '--tick') {
        if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 86_400) throw new Error('Drive tick must be between 1 and 86400 seconds');
        options.tickMs = Number(value) * 1000;
      } else {
        if (!isAbsolute(value)) throw new Error('Drive paths must be absolute');
        if (arg === '--bridge') options.bridge = value;
        else if (arg === '--publisher') options.publisher = value;
        else options.pauseFile = value;
      }
    } else throw new Error('Unknown drive option');
  }
  return options;
}

/** Permission errors and dangling symlinks are holds, never an absent PAUSE. */
export async function driveControlPresent(path: string): Promise<boolean> {
  try { await lstat(path); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
}

export async function cmdDrive(args: string[], dependencies?: DriveDependencies): Promise<number> {
  if (isDriveTarget(args[0])) return (await import('./drive-app.js')).cmdDriveApp(args);
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { console.log(HELP); return 0; }
  let options: DriveOptions;
  try { options = parseDriveOptions(args); }
  catch {
    console.error(driveError(
      'Invalid drive arguments.',
      'The drive supervisor accepts only the documented flags and absolute paths for bridge files.',
      'Run `phm drive --help`, then retry with one of the shown forms such as `phm drive --once --dry-run`.',
    ));
    return 2;
  }
  const bridge = new ScriptDriveBridge(options.bridge, undefined, undefined, readDrivePressure);
  const deps = dependencies ?? {
    bridge,
    pressure: readDrivePressure,
    paused: async () => await driveControlPresent(options.pauseFile) || await driveControlPresent(join(homedir(), '.ashlr', 'KILL')),
    publish: (job: string, lease: string) => bridge.publish(options.publisher, job, lease),
  };
  const controller = new AbortController();
  const stop = (): void => { controller.abort(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    // Configuration errors must not consume a durable publication reservation.
    if (!dependencies && !options.dryRun) await checkDrivePublisher(options.publisher);
    await driveLoop(deps, { ...options, signal: controller.signal,
      report: report => { console.log(JSON.stringify(report)); },
      error: () => {
        console.error(driveError(
          'Drive tick failed; no further actions this tick.',
          'One planning or bridge step failed during this tick, so Phantom stopped before launching or publishing more work.',
          'Check the private drive bridge logs, fix the bridge or queue input, then rerun `phm drive --once --dry-run`.',
        ));
      },
    });
    return 0;
  } catch {
    console.error(driveError(
      'Drive failed.',
      'The host drive bridge or publisher setup did not satisfy the expected contract, so the supervisor stopped safely.',
      'Verify the configured bridge and publisher paths, then retry `phm drive --once --dry-run`; dispatchd was not changed.',
    ));
    return 1;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}
