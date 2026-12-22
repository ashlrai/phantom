/** Learned-skill listing, read-only external skill-pack inspection, and lifecycle transitions. */

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extname, isAbsolute, resolve } from 'node:path';
import type { ExternalSkillAuditReport } from '../core/fleet/external-skill-audit.js';
import type { SkillLifecycleStatus } from '../core/fleet/skill-lifecycle.js';
import { unknownSubcommandMessage } from './errors.js';

// Each verb loads only the core graph it needs: usage and bad-argument paths
// load none of it, and `list` never pays for the audit, lifecycle, panel or
// outcome readers (the outcome reader alone pulls ~400 modules).

const AUDIT_TIMEOUT_MS = 30_000;

async function runAuditProcess(packPath: string): Promise<ExternalSkillAuditReport> {
  const { EXTERNAL_SKILL_AUDIT_REPORT_MAX_BYTES, failedExternalSkillAudit } = await import('../core/fleet/external-skill-audit.js');
  const currentFile = fileURLToPath(import.meta.url);
  const extension = extname(currentFile);
  const worker = fileURLToPath(new URL(`./skills-audit-process${extension}`, import.meta.url));
  const entry = process.argv[1] ?? '';
  const bunRuntime = typeof process.versions.bun === 'string';
  const directSourceImport = extension === '.ts' && !/[/\\]index\.ts$/.test(entry);
  const args = directSourceImport
    ? ['--import', 'tsx', worker, packPath]
    : bunRuntime
      ? ['__skills-audit-worker', packPath]
      : [...process.execArgv, entry, '__skills-audit-worker', packPath];

  return new Promise((resolveReport) => {
    const child = spawn(process.execPath, args, {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let output = '';
    let settled = false;
    const finish = (report: ExternalSkillAuditReport): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveReport(report);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(failedExternalSkillAudit('audit-worker-timeout'));
    }, AUDIT_TIMEOUT_MS);
    timer.unref();

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      output += chunk;
      if (Buffer.byteLength(output, 'utf8') > EXTERNAL_SKILL_AUDIT_REPORT_MAX_BYTES) {
        child.kill('SIGKILL');
        finish(failedExternalSkillAudit('audit-worker-failed'));
      }
    });
    child.once('error', () => finish(failedExternalSkillAudit('audit-worker-failed')));
    child.once('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        finish(failedExternalSkillAudit('audit-worker-failed'));
        return;
      }
      try {
        const parsed = JSON.parse(output) as Partial<ExternalSkillAuditReport>;
        if (
          parsed.schemaVersion !== 2
          || parsed.mode !== 'quarantine'
          || parsed.promotion?.eligible !== false
        ) throw new Error('invalid audit worker report');
        finish(parsed as ExternalSkillAuditReport);
      } catch {
        finish(failedExternalSkillAudit('audit-worker-failed'));
      }
    });
  });
}

/** Hidden self-reentry used by the Node CLI and Bun compiled binary. */
export async function cmdSkillsAuditWorker(args: string[]): Promise<number> {
  if (args.length !== 1) return 2;
  const { auditExternalSkillPack } = await import('../core/fleet/external-skill-audit.js');
  const report = auditExternalSkillPack(resolve(args[0]!));
  process.stdout.write(`${JSON.stringify(report)}\n`);
  return 0;
}

function help(): void {
  console.log([
    'Usage: ashlr skills list [--status candidate|verified|deprecated|revoked] [--limit N] [--outcomes] [--jobs] [--runs-dir <dir>] [--json]',
    '       ashlr skills list --all [--json]',
    '       ashlr skills audit <pack-path> [--json]',
    '       ashlr skills deprecate <skill-id> [--json]',
    '       ashlr skills revoke <skill-id> [--json]',
    '',
    'list shows skills learned from merged PRs (newest revision each).',
    '--outcomes joins per-revision trajectory outcome tallies; counts publish',
    'only after the trajectory sample gate and stay withheld when unmeasured.',
    '--jobs joins the jobs-ledger outcome tallies each card\'s recorded',
    'sourceJobIds cite (the evidence shadow skill-nudge drafts are built on);',
    '--runs-dir selects the fleet runs dir for that read (default',
    'ASHLR_RUNS_DIR, then ~/.ashlr-runs).',
    'list --all shows every skill fleet agents have: user skill directories',
    'for each agent tool (Claude Code, Codex, Devin, Cursor, GitHub Copilot,',
    'Windsurf, Kiro, Antigravity and the shared agents dir) plus learned.',
    'Audits an external skills/ catalog and evals/cases fixtures without',
    'executing scripts, importing prompts, or granting skill authority.',
    'deprecate/revoke append a signed successor revision carrying the',
    'terminal status - the sanctioned withdrawal for a card whose observed',
    'outcomes turned adverse; retrieval never falls back across it.',
  ].join('\n'));
}

/**
 * Exit 2 for bad usage. `reason` names what was wrong and the command to run
 * instead; text mode prints it on stderr before the usage, --json carries it
 * as error.message.
 */
function invalidUsage(json: boolean, reason?: string): number {
  if (json) {
    process.stdout.write(`${JSON.stringify({
      schemaVersion: 1,
      error: { code: 'invalid-usage', ...(reason ? { message: reason } : {}) },
      usage: 'ashlr skills list [--status <s>] [--limit N] [--outcomes] [--jobs] [--runs-dir <dir>] [--json] | ashlr skills list --all [--json] | ashlr skills audit <pack-path> [--json] | ashlr skills deprecate <skill-id> [--json] | ashlr skills revoke <skill-id> [--json]',
    })}\n`);
  } else {
    if (reason) console.error(`error: ${reason}`);
    help();
  }
  return 2;
}

async function cmdSkillsList(args: string[]): Promise<number> {
  if (args.includes('--all')) {
    const rest = args.filter(arg => arg !== '--all');
    if (args.length - rest.length !== 1 || rest.some(arg => arg !== '--json') || rest.length > 1) return invalidUsage(args.includes('--json'));
    const { formatInstalledPanel, readSkillsPanel } = await import('../core/fleet/installed-panels.js');
    const panel = readSkillsPanel();
    process.stdout.write(rest.length ? `${JSON.stringify(panel, null, 2)}\n` : `${formatInstalledPanel(panel, 'skills')}\n`);
    return 0;
  }
  const { formatSkillList, isSkillCardStatus, listSkills, SKILL_LIST_MAX_LIMIT } = await import('../core/fleet/skill-list.js');
  let json = false;
  let outcomes = false;
  let jobs = false;
  let status: string | undefined;
  let limit: number | undefined;
  let runsDir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json' && !json) json = true;
    else if (arg === '--outcomes' && !outcomes) outcomes = true;
    else if (arg === '--jobs' && !jobs) jobs = true;
    else if (arg === '--status' && status === undefined && args[i + 1] !== undefined) status = args[++i];
    else if (arg === '--limit' && limit === undefined && /^\d+$/.test(args[i + 1] ?? '')) {
      limit = Number(args[++i]);
      if (limit < 1 || limit > SKILL_LIST_MAX_LIMIT) return invalidUsage(args.includes('--json'));
    } else if (arg === '--runs-dir' && runsDir === undefined && args[i + 1] !== undefined) {
      runsDir = args[++i];
      if (!isAbsolute(runsDir)) return invalidUsage(args.includes('--json'));
    } else return invalidUsage(args.includes('--json'));
  }
  if (status !== undefined && !isSkillCardStatus(status)) {
    return invalidUsage(json, `Unknown --status "${status}". Use candidate, verified, deprecated or revoked, e.g. \`phm skills list --status verified\`.`);
  }
  const skillOutcomes = outcomes ? (await import('../core/fleet/skill-outcomes.js')).readSkillTrajectoryOutcomes() : undefined;
  const readJobs = jobs ? (await import('../core/fleet/skill-jobs-evidence.js')).readSkillJobsEvidence : undefined;
  const report = listSkills({
    ...(status !== undefined ? { status } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(skillOutcomes !== undefined ? { skillOutcomes } : {}),
    ...(readJobs ? { jobsEvidence: await readJobs({ ...(runsDir !== undefined ? { runsDir } : {}) }) } : {}),
  });
  process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : `${formatSkillList(report)}\n`);
  return 0;
}

/**
 * `phm skills deprecate|revoke <skill-id>` - the sanctioned lifecycle
 * transition: appends one attested successor revision carrying the
 * terminal status. Exit 0 on 'applied'/'unchanged', 1 on any refused or
 * unverified outcome, 2 on bad usage.
 */
async function cmdSkillsTransition(verb: 'deprecate' | 'revoke', args: string[]): Promise<number> {
  const status: SkillLifecycleStatus = verb === 'deprecate' ? 'deprecated' : 'revoked';
  if (args.includes('--help') || args.includes('-h')) {
    help();
    return 0;
  }
  const json = args.includes('--json');
  const jsonCount = args.filter((arg) => arg === '--json').length;
  const unknownFlags = args.filter((arg) => arg.startsWith('-') && arg !== '--json');
  const positional = args.filter((arg) => !arg.startsWith('-'));
  if (unknownFlags.length > 0 || jsonCount > 1 || positional.length !== 1) {
    return invalidUsage(json, unknownFlags.length > 0
      ? `Unknown option for \`phm skills ${verb}\`: ${unknownFlags[0]}. It takes one skill id and --json.`
      : positional.length === 0
        ? `\`phm skills ${verb}\` needs a skill id. List ids with \`phm skills list\`, then run \`phm skills ${verb} <skill-id>\`.`
        : positional.length > 1 ? `\`phm skills ${verb}\` takes one skill id, got ${positional.length}. Run it once per skill.` : undefined);
  }
  const { formatSkillLifecycleReport, transitionSkillCard } = await import('../core/fleet/skill-lifecycle.js');
  const report = transitionSkillCard(positional[0]!, status);
  process.stdout.write(json
    ? `${JSON.stringify(report, null, 2)}\n`
    : `${formatSkillLifecycleReport(report)}\n`);
  return report.state === 'applied' || report.state === 'unchanged' ? 0 : 1;
}

export async function cmdSkills(args: string[]): Promise<number> {
  if (args[0] === 'list') return cmdSkillsList(args.slice(1));
  if (args[0] === 'deprecate' || args[0] === 'revoke') return await cmdSkillsTransition(args[0], args.slice(1));
  const json = args.includes('--json');
  const unknownFlags = args.filter((arg) => arg.startsWith('-') && arg !== '--json');
  const positional = args.filter((arg) => !arg.startsWith('-'));
  const jsonCount = args.filter((arg) => arg === '--json').length;
  if (
    unknownFlags.length > 0
    || jsonCount > 1
    || positional[0] !== 'audit'
    || positional.length !== 2
  ) {
    // `phm skills --help` keeps its strict-grammar exit 2 but is a help
    // request, not a mistake, so it prints the usage alone.
    const reason = args.includes('--help') || args.includes('-h') || positional[0] === 'help' ? undefined
      : positional[0] === undefined
      ? 'Give `phm skills` a subcommand: list, audit, deprecate or revoke. Start with `phm skills list`.'
      : positional[0] !== 'audit'
        ? unknownSubcommandMessage('skills', positional[0])
        : unknownFlags.length > 0
          ? `Unknown option for \`phm skills audit\`: ${unknownFlags[0]}. It takes one pack path and --json.`
          : positional.length === 1
            ? '`phm skills audit` needs the path of a skills pack. Run `phm skills audit <pack-path>`.'
            : positional.length > 2 ? `\`phm skills audit\` takes one pack path, got ${positional.length - 1}. Audit one pack at a time.` : undefined;
    return invalidUsage(json, reason);
  }

  const { formatExternalSkillAudit } = await import('../core/fleet/external-skill-audit.js');
  const report = await runAuditProcess(resolve(positional[1]!));
  if (json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else process.stdout.write(`${formatExternalSkillAudit(report)}\n`);
  return report.trialReady ? 0 : 1;
}
