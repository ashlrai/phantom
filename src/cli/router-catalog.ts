import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { refreshCatalog } from '../core/routing/catalog-refresh.js';
import { catalogSchedule } from '../core/routing/catalog-schedule.js';
import { catalogStatus, catalogStatusText } from '../core/run/model-catalog-status.js';
import { installScheduleUnits } from './steward.js';

export const ROUTER_CATALOG_USAGE = `Usage: phm router catalog refresh [--json] [--apply] [--include-seats] [--out-dir DIR] [--catalog FILE]
       phm router catalog schedule [--install] [--hour 0-23]
       phm router catalog status [--json]`;

interface Deps {
  out: (text: string) => void;
  err: (text: string) => void;
  phmPath: string;
  platform: NodeJS.Platform;
  built: () => boolean;
  installUnits: typeof installScheduleUnits;
  refresh: typeof refreshCatalog;
}

/** Every argument-shape refusal lands here. --json can sit after the flag
 * that fails, so the refusal reads it off raw argv — the same rule the node
 * and fleet dispatchers follow — and a --json caller gets the standard
 * command envelope on stdout ({schemaVersion, command, error:{code,message,
 * fix}}) instead of prose alone on stderr; the usage text stays on stderr
 * and the exit code stays 2. refresh and status accept --json; schedule does
 * not, so there --json is itself the rejected option and the refusal keeps
 * the text form (the fleet init precedent); an unknown or missing verb gets
 * the family envelope. status is a read report and carries readOnly; refresh
 * can --apply and schedule --install, so their envelopes do not. */
function catalogUsage(deps: Deps, verb: string | undefined, args: readonly string[]): number {
  if (verb !== 'schedule' && args.includes('--json')) {
    deps.out(JSON.stringify({ schemaVersion: 1,
      command: verb === 'refresh' || verb === 'status' ? `router catalog ${verb}` : 'router catalog',
      ...(verb === 'status' ? { readOnly: true } : {}),
      error: { code: 'usage', message: ROUTER_CATALOG_USAGE, fix: 'Run: phm router catalog --help' } }));
  }
  deps.err(ROUTER_CATALOG_USAGE);
  return 2;
}

export async function cmdRouterCatalog(args: string[], overrides: Partial<Deps> = {}): Promise<number> {
  const deps: Deps = {
    out: console.log, err: console.error,
    phmPath: fileURLToPath(new URL('../../bin/ashlr', import.meta.url)), platform: process.platform,
    built: () => existsSync(fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url))),
    installUnits: installScheduleUnits, refresh: refreshCatalog, ...overrides,
  };
  if (args.includes('--help') || args.includes('-h')) { deps.out(ROUTER_CATALOG_USAGE); return 0; }
  const [verb, ...rest] = args;
  const flags = new Map<string, string>();
  const values = verb === 'schedule' ? ['--hour'] : verb === 'refresh' ? ['--out-dir', '--catalog'] : [];
  const allowed = verb === 'schedule' ? ['--install', ...values]
    : verb === 'refresh' ? ['--json', '--apply', '--include-seats', ...values]
    : ['--json'];
  if (!['schedule', 'refresh', 'status'].includes(verb ?? '')) return catalogUsage(deps, verb, args);
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]!;
    if (!allowed.includes(flag) || flags.has(flag)) return catalogUsage(deps, verb, args);
    let value = '';
    if (values.includes(flag)) {
      value = rest[++i] ?? '';
      if (!value || value.startsWith('-')) return catalogUsage(deps, verb, args);
    }
    flags.set(flag, value);
  }
  if (flags.has('--hour') && (!/^\d{1,2}$/.test(flags.get('--hour')!) || Number(flags.get('--hour')) > 23)) return catalogUsage(deps, verb, args);
  try {
    if (verb === 'schedule') {
      const units = catalogSchedule({ phmPath: deps.phmPath, platform: deps.platform, hour: flags.has('--hour') ? Number(flags.get('--hour')) : undefined });
      if (!flags.has('--install')) { for (const u of units) deps.out(`# ${u.path}\n${u.contents}`); return 0; }
      if (process.getuid?.() === 0) throw new Error('Install the schedule as a regular user, not root.');
      if (!deps.built()) throw new Error('Compiled CLI missing; run npm run build before installing the schedule.');
      return deps.installUnits(units, { logName: 'router-catalog.jsonl' });
    }
    if (verb === 'status') {
      const status = catalogStatus();
      deps.out(flags.has('--json') ? JSON.stringify(status) : catalogStatusText(status));
      return 0;
    }
    const report = await deps.refresh({ apply: flags.has('--apply'), includeSeats: flags.has('--include-seats'), outDir: flags.get('--out-dir'), catalog: flags.get('--catalog') });
    deps.out(flags.has('--json') ? JSON.stringify(report) : `Catalog ${report.dryRun ? 'dry run' : 'applied'}: ${report.additions.length} additions, ${report.unseen.length} unseen, ${report.unknown.length} unknown, ${report.rejectedRules.length} rejected rules.`);
    return 0;
  } catch (error) { deps.err(`Catalog refresh failed: ${(error as Error).message}`); return 1; }
}
