/**
 * `ashlr sandbox` / `ashlr enroll` — M21 Safety Foundation CLI.
 * (`ashlr audit` moved to src/cli/audit.ts in H6 — see docs/contracts/CONTRACT-H6.md §A.3.)
 *
 * Commands:
 *   sandbox list                List all active sandboxes.
 *   sandbox diff <id>           Show the diff of a sandbox vs its base HEAD.
 *   sandbox cleanup <id>        Remove a sandbox worktree and scratch branch.
 *   sandbox gc                  Reclaim STALE orphan sandboxes (crash leftovers).
 *
 *   enroll list                 List enrolled repos + kill switch state.
 *   enroll add <repo>           Enroll a repo for autonomous work.
 *   enroll remove <repo>        Remove a repo from the enrollment registry.
 *   enroll kill on|off          Toggle the global kill switch.
 *
 * Non-TTY safe; --json where sensible. Returns 0 on success, non-zero on
 * bad args / not-found / error.
 */

import { pad, makeColors, isTty } from './ui.js';
import type { Sandbox } from '../core/types.js';
import type {
  EnrollmentRegistrySnapshot,
  PolicyMutationResult,
} from '../core/sandbox/policy.js';
import {
  argsRequestLocusFirm,
  maybeOfferLocusFirm,
  _firmOfferInternals,
} from './locus-firm-offer.js';
import { rejectUnknownOptions, type AllowedOptions } from './args.js';

// ---------------------------------------------------------------------------
// ANSI helpers (non-TTY safe)
// ---------------------------------------------------------------------------

const { bold, dim, red, green, yellow, cyan, gray } = makeColors(isTty());

// ---------------------------------------------------------------------------
// Lazy imports: the sandbox core is large, so it loads on first use. A failed
// load keeps its cause so the error can say why. (`ashlr audit` lives in
// src/cli/audit.ts; see docs/contracts/CONTRACT-H6.md §A.3.)
// ---------------------------------------------------------------------------

type WorktreeApi = typeof import('../core/sandbox/worktree.js');

type PolicyApi = {
  readEnrollmentRegistry: () => EnrollmentRegistrySnapshot;
  // Older test doubles return void; the real mutators return a result.
  enroll: (repo: string) => PolicyMutationResult | void;
  unenroll: (repo: string) => PolicyMutationResult | void;
  killSwitchOn: () => boolean;
  setKill: (on: boolean) => PolicyMutationResult | void;
};

let loadFailure: unknown;

async function loadWorktree(): Promise<WorktreeApi | null> {
  try {
    return await import('../core/sandbox/worktree.js');
  } catch (err) {
    loadFailure = err;
    return null;
  }
}

async function loadPolicy(): Promise<PolicyApi | null> {
  try {
    return await import('../core/sandbox/policy.js');
  } catch (err) {
    loadFailure = err;
    return null;
  }
}

// ---------------------------------------------------------------------------
// Error text. Every failure says what happened, why, and the command to run
// next. Causes go through cliErrorMessage, which drops stack frames and scrubs
// secrets; `ashlr --debug <command>` is where a stack trace belongs.
// ---------------------------------------------------------------------------

const SANDBOX_USAGE = 'Usage: ashlr sandbox [list | diff <id> | cleanup <id> | gc]';
const ENROLL_SUMMARY = 'Usage: ashlr enroll [list | add <repo> | remove <repo> | kill on|off]';

function explained(what: string, why: string, fix: string): string {
  return `${what}\nWhy: ${why}\nFix: ${fix}`;
}

function printError(message: string): void {
  console.error(red('error: ') + message);
}

/** `<what>: <cause>`, plus `fix` unless the cause already carries its own. */
async function withCause(what: string, err: unknown, fix: string): Promise<string> {
  const { cliErrorMessage } = await import('./errors.js');
  const cause = cliErrorMessage(err);
  return `${what}: ${cause}${cause.includes('\nFix: ') ? '' : `\nFix: ${fix}`}`;
}

/** The sandbox core failed to import: an install problem, not a user mistake. */
function loadFailureMessage(command: string): Promise<string> {
  return withCause(
    `\`ashlr ${command}\` could not load the sandbox module`,
    loadFailure,
    'Reinstall with `npm i -g @ashlr/phantom` (source checkout: `npm ci && npm run build`), then run `ashlr doctor`.',
  );
}

async function unknownSubcommand(verb: 'sandbox' | 'enroll', sub: string, known: string[], usage: string): Promise<string> {
  const { didYouMean } = await import('./completions.js');
  const near = didYouMean(sub, known);
  return explained(
    `Unknown ${verb} subcommand: ${sub}`,
    `\`ashlr ${verb}\` accepts ${known.join(', ')}.`,
    near ? `Did you mean \`ashlr ${verb} ${near}\`? ${usage}` : `${usage} (details: \`ashlr ${verb} --help\`)`,
  );
}

function missingSandboxId(verb: 'diff' | 'cleanup'): string {
  return explained(
    `Usage: ashlr sandbox ${verb} <id>`,
    'no sandbox id was given.',
    `Find the id with \`ashlr sandbox list\`, then run \`ashlr sandbox ${verb} <id>\`.`,
  );
}

function sandboxNotFound(verb: 'diff' | 'cleanup', id: string, sandboxes: Sandbox[]): string {
  const near = sandboxes.filter((s) => s.id.startsWith(id));
  return explained(
    `Sandbox not found: ${id}`,
    sandboxes.length === 0
      ? 'there are no active sandboxes (it may already have been cleaned up).'
      : 'no active sandbox has that id (ids must match exactly).',
    near.length === 1
      ? `Did you mean \`ashlr sandbox ${verb} ${near[0]!.id}\`?`
      : 'List active ids with `ashlr sandbox list`.',
  );
}

/** Why policy storage was refused and what to run, keyed on the core's reason code. */
function policyStorageHint(reason: string): { why: string; fix: string } {
  if (/transaction|fence|busy|quiesc/i.test(reason)) {
    return {
      why: 'another Phantom process is changing the enrollment registry, or one stopped mid-write.',
      fix: 'Wait a few seconds and run the same command again; if it repeats, run `ashlr doctor`.',
    };
  }
  if (/malformed|invalid-enrollment-entry|short-registry-read|too-many-enrolled/i.test(reason)) {
    return {
      why: 'enrollment.json in the Phantom state folder (default ~/.ashlr) is not a valid registry.',
      fix: 'Open ~/.ashlr/enrollment.json and restore the shape {"repos": ["/absolute/path"]}, then run `ashlr enroll list`.',
    };
  }
  return {
    why: 'the Phantom state folder (default ~/.ashlr) or a policy file in it failed a safety check (owner, mode, symlink or size), so Phantom will not trust it.',
    fix: 'Inspect it with `ls -la ~/.ashlr`, then run `ashlr doctor` for the failing check.',
  };
}

function policyMutationFailure(
  result: PolicyMutationResult,
  action: string,
  /** The command the user ran, quoted back as the retry. */
  command: string,
  repo?: string,
): string | null {
  if (result.ok && result.quiesced) return null;
  if (result.reason === 'invalid-enrollment-path') {
    return explained(
      `${action} refused: ${repo ?? 'that path'} is not a folder Phantom can enroll (${result.reason}).`,
      'the path does not exist or could not be resolved.',
      'Check it with `ls -d <repo>`, or `cd` into the repository and run `ashlr enroll add .`',
    );
  }
  if (result.reason === 'enrollment-capacity-exceeded') {
    return explained(
      `${action} refused: the enrollment registry is full or the path is too long (${result.reason}).`,
      'Phantom caps the number of enrolled repos and the length of each path.',
      'See what is enrolled with `ashlr enroll list` and drop one with `ashlr enroll remove <repo>`.',
    );
  }
  const hint = policyStorageHint(result.reason);
  if (/unsafe/i.test(result.reason)) {
    return explained(`${action} refused: unsafe policy storage (${result.reason}); nothing was changed.`, hint.why, hint.fix);
  }
  if (!result.quiesced && (result.ok ||
    /fence unavailable|has not quiesced|outward mutation.*active|\bbusy\b/i.test(result.reason))) {
    return explained(
      `${action} is busy and has not quiesced (${result.reason}).`,
      // The lock is also unavailable when its folder cannot be prepared, so name both causes.
      'Phantom could not take its change lock: another Phantom process is finishing a push, merge or pull request, or the state folder (default ~/.ashlr) is not writable.',
      `Wait a few seconds, then run \`${command}\` again; if it repeats, run \`ashlr doctor\`.`,
    );
  }
  return explained(`${action} refused: policy storage is degraded (${result.reason}); nothing was changed.`, hint.why, hint.fix);
}

// ---------------------------------------------------------------------------
// cmdSandbox — list | diff <id> | cleanup <id>
// ---------------------------------------------------------------------------

function printSandboxList(sandboxes: Sandbox[]): void {
  if (sandboxes.length === 0) {
    console.log(dim('No active sandboxes.'));
    return;
  }

  const idW    = Math.max(10, ...sandboxes.map(s => s.id.length));
  const repoW  = Math.max(10, ...sandboxes.map(s => s.sourceRepo.length));
  const branchW = Math.max(8,  ...sandboxes.map(s => s.branch.length));

  // Header
  console.log(
    bold(pad('ID',         idW)) + '  ' +
    bold(pad('BRANCH',     branchW)) + '  ' +
    bold(pad('SOURCE REPO', repoW)) + '  ' +
    bold('CREATED'),
  );
  console.log(dim('─'.repeat(idW + branchW + repoW + 22)));

  for (const sb of sandboxes) {
    console.log(
      cyan(pad(sb.id,          idW)) + '  ' +
      gray(pad(sb.branch,      branchW)) + '  ' +
      pad(sb.sourceRepo,       repoW) + '  ' +
      dim(sb.createdAt),
    );
  }
}

function printSandboxHelp(): void {
  console.log('');
  console.log(bold('  ashlr sandbox') + dim(' — M21 safety-foundation sandbox inspection'));
  console.log('');
  console.log(dim(SANDBOX_USAGE));
  console.log('');
  console.log(`    ${cyan('ashlr sandbox list')}          list active git-worktree sandboxes`);
  console.log(`    ${cyan('ashlr sandbox diff <id>')}     show diff of a sandbox vs its base HEAD`);
  console.log(`    ${cyan('ashlr sandbox cleanup <id>')}  remove a sandbox worktree and scratch branch`);
  console.log(`    ${cyan('ashlr sandbox gc')}            reclaim STALE orphan sandboxes (crash leftovers)`);
  console.log('');
}

/**
 * Print `unknown option` plus the verb's usage on stderr and return true when
 * `args` carries an option the verb does not read. Called before any effect.
 */
function refuseUnknownOption(args: string[], allowed: AllowedOptions, usage: string): boolean {
  const bad = rejectUnknownOptions(args, allowed);
  if (!bad) return false;
  console.error(red('error: ') + bad.message);
  console.error(dim(usage));
  return true;
}

export async function cmdSandbox(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    printSandboxHelp();
    return 0;
  }
  const sub = args[0];

  if (!sub || sub === 'list') {
    const wt = await loadWorktree();
    if (!wt) { printError(await loadFailureMessage('sandbox list')); return 1; }
    const sandboxes = wt.listSandboxes();
    printSandboxList(sandboxes);
    const inventory = wt.sandboxInventory();
    if (inventory.malformedHomes > 0 || inventory.unsafeEntries > 0) {
      console.error(yellow('warning: ') +
        `${inventory.malformedHomes} malformed sandbox home(s), ` +
        `${inventory.unsafeEntries} unsafe entry/entries require operator inspection.`);
      console.error(dim('Fix: run `ashlr sandbox gc` to reclaim stale leftovers, then `ashlr doctor` for what remains.'));
    }
    return 0;
  }

  if (sub === 'diff' || sub === 'cleanup') {
    // Refuse before the lookup: `cleanup <id> --dry-run` used to delete.
    if (sub === 'cleanup' && refuseUnknownOption(args.slice(1), {}, 'Usage: ashlr sandbox cleanup <id>')) return 2;
    const id = args[1];
    if (!id) { printError(missingSandboxId(sub)); return 2; }
    const wt = await loadWorktree();
    if (!wt) { printError(await loadFailureMessage(`sandbox ${sub}`)); return 1; }
    const sandboxes = wt.listSandboxes();
    const sb = sandboxes.find(s => s.id === id);
    if (!sb) { printError(sandboxNotFound(sub, id, sandboxes)); return 1; }
    try {
      if (sub === 'diff') {
        const diff = wt.sandboxDiff(sb);
        console.log(bold(`Sandbox: ${cyan(diff.sandboxId)}`));
        console.log(
          `  ${green(String(diff.insertions))} insertions, ` +
          `${red(String(diff.deletions))} deletions, ` +
          `${String(diff.files)} file(s) changed`,
        );
        if (diff.patch) {
          console.log('');
          console.log(diff.patch);
        } else {
          console.log(dim('  (no changes)'));
        }
        return 0;
      }
      const cleanup = wt.removeSandbox(sb);
      if (cleanup.status === 'complete') {
        console.log(green('✓') + ` Sandbox ${cyan(id)} removed.`);
        return 0;
      }
      const classes = cleanup.failureClasses.join(', ') || cleanup.status;
      printError(cleanup.retryable
        ? explained(
          `Sandbox ${id} was only partly removed (${cleanup.status}).`,
          `cleanup stopped at: ${classes}.`,
          `Retry with \`ashlr sandbox cleanup ${id}\`.`,
        )
        : explained(
          `Sandbox ${id} was not removed (${cleanup.status}); its metadata requires operator inspection.`,
          `a safety check failed (${classes}), so Phantom will not delete it automatically.`,
          `Inspect it with \`ls -la ${sb.worktreePath}\`, then run \`ashlr doctor\`.`,
        ));
      return 1;
    } catch (err) {
      printError(await withCause(
        sub === 'diff' ? `Could not diff sandbox ${id}` : `Could not remove sandbox ${id}`,
        err,
        sub === 'diff'
          ? `Check the sandbox with \`ashlr sandbox list\`; drop a broken one with \`ashlr sandbox cleanup ${id}\`.`
          : `Retry with \`ashlr sandbox cleanup ${id}\`; if it repeats, run \`ashlr doctor\`.`,
      ));
      return 1;
    }
  }

  if (sub === 'gc') {
    // H5 CHANGE 1 — explicit human repair surface for the orphan sweep.
    // Sweeps STALE orphan sandboxes (crash leftovers) via the reclaim primitive,
    // which inherits removeSandbox's containment guards verbatim (a tampered/out-
    // of-namespace entry is refused and retained for operator recovery).
    // Conservative staleMs (worktree's exported ORPHAN_STALE_MS, > max swarm
    // wall-clock) so a LIVE in-flight worktree is NEVER reclaimed. Inward cleanup
    // only; pushes nothing, opens no PR, applies no proposal.
    // There is no dry-run: `gc --dry-run` used to reclaim for real.
    if (refuseUnknownOption(args.slice(1), {}, 'Usage: ashlr sandbox gc')) return 2;
    const wt = await loadWorktree();
    if (!wt) { printError(await loadFailureMessage('sandbox gc')); return 1; }
    try {
      const sweep = wt.sweepOrphanSandboxesDetailed({ staleMs: wt.ORPHAN_STALE_MS });
      const unclassified = sweep.inventory.malformedHomes + sweep.inventory.unsafeEntries;
      const leftBehind = [...sweep.residual, ...sweep.refused, ...sweep.unavailable, ...sweep.unexpectedErrors];
      const failed = leftBehind.length + unclassified;
      if (sweep.completed.length === 0 && failed === 0) {
        console.log(dim('No stale orphan sandboxes to reclaim.'));
      } else {
        if (sweep.completed.length > 0) {
          console.log(green('✓') + ` Reclaimed ${cyan(String(sweep.completed.length))} stale orphan sandbox(es).`);
          for (const id of sweep.completed) console.log(`    ${cyan('•')} ${id}`);
        }
        if (failed > 0) {
          console.error(yellow('warning: ') + `${failed} stale sandbox cleanup(s) remain incomplete.`);
          for (const id of leftBehind) console.error(`    ${yellow('•')} ${id}`);
          if (unclassified > 0) {
            console.error(yellow('warning: ') + `${unclassified} sandbox filesystem entry(s) require operator inspection.`);
          }
          console.error(dim(leftBehind.length > 0
            ? 'Fix: retry one with `ashlr sandbox cleanup <id>`, or run `ashlr sandbox gc` again in a minute; `ashlr doctor` reports what is still stuck.'
            : 'Fix: run `ashlr doctor` to see which sandbox entries failed the safety check.'));
        }
      }
      return failed > 0 ? 1 : 0;
    } catch (err) {
      printError(await withCause(
        'Sandbox gc stopped before it finished',
        err,
        'Run `ashlr sandbox gc` again; if it repeats, run `ashlr doctor`.',
      ));
      return 1;
    }
  }

  printError(await unknownSubcommand('sandbox', sub, ['list', 'diff', 'cleanup', 'gc'], SANDBOX_USAGE));
  return 2;
}

// ---------------------------------------------------------------------------
// cmdEnroll — list | add <repo> | remove <repo> | kill on|off
// ---------------------------------------------------------------------------

function printEnrollList(repos: string[], killOn: boolean): void {
  const killState = killOn
    ? red('ON  ') + dim('(all autonomous/sandbox ops REFUSED)')
    : green('OFF') + dim('(normal operation)');

  console.log('');
  console.log(bold('  Kill switch: ') + killState);
  console.log('');

  if (repos.length === 0) {
    console.log(bold('  Enrolled repos: ') + dim('(none — no repos enrolled for autonomous work)'));
  } else {
    console.log(bold('  Enrolled repos:'));
    for (const r of repos) {
      console.log(`    ${cyan('•')} ${r}`);
    }
  }
  console.log('');
}

export type EnrollmentListResponse =
  | {
      state: 'ready';
      repos: string[];
      reason: string;
      killSwitchOn: boolean;
    }
  | {
      state: 'degraded';
      reason: string;
      killSwitchOn: boolean;
    };

const ENROLL_USAGE: Record<'list' | 'add' | 'remove' | 'kill', string> = {
  list:   'Usage: ashlr enroll list [--json]',
  add:    'Usage: ashlr enroll add <repo> [--locus-firm] [--yes] [--no-secrets-offer]',
  remove: 'Usage: ashlr enroll remove <repo> [--json]',
  kill:   'Usage: ashlr enroll kill on|off [--json]',
};

function printEnrollHelp(sub?: string): void {
  console.log('');
  console.log(bold('  ashlr enroll') + dim(' — enrollment registry for autonomous work'));
  console.log('');
  if (sub && sub in ENROLL_USAGE) {
    console.log(dim(ENROLL_USAGE[sub as keyof typeof ENROLL_USAGE]));
  } else {
    console.log(dim(ENROLL_SUMMARY));
    console.log('');
    console.log(`    ${cyan('ashlr enroll list')}            list enrolled repos + kill switch state`);
    console.log(`    ${cyan('ashlr enroll add <repo>')}      enroll a repo for autonomous work`);
    console.log(`    ${cyan('ashlr enroll remove <repo>')}   remove a repo from the enrollment registry`);
    console.log(`    ${cyan('ashlr enroll kill on|off')}     toggle the global autonomous kill switch`);
  }
  console.log('');
}

function writeEnrollJson(payload: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
}

export async function cmdEnroll(args: string[]): Promise<number> {
  const sub = args[0];

  if (args.includes('--help') || args.includes('-h') || sub === 'help') {
    printEnrollHelp(sub === '--help' || sub === '-h' || sub === 'help' ? undefined : sub);
    return 0;
  }

  if (!sub || sub === 'list') {
    const policy = await loadPolicy();
    if (!policy) { printError(await loadFailureMessage('enroll list')); return 1; }
    const registry = policy.readEnrollmentRegistry();
    const killOn = policy.killSwitchOn();
    const response: EnrollmentListResponse = registry.state === 'ready'
      ? { state: 'ready', repos: registry.repos, reason: registry.reason, killSwitchOn: killOn }
      : { state: 'degraded', reason: registry.reason, killSwitchOn: killOn };

    if (args.includes('--json')) {
      console.log(JSON.stringify(response, null, 2));
    } else if (response.state === 'degraded') {
      const hint = policyStorageHint(response.reason);
      printError(explained(
        `Enrollment registry is degraded (${response.reason}); autonomous work is refused for every repo until it reads cleanly.`,
        hint.why,
        hint.fix,
      ));
    } else {
      printEnrollList(response.repos, killOn);
    }
    if (response.state === 'degraded') return 1;
    return 0;
  }

  if (sub === 'add') {
    // Positional repo is first non-flag after sub; boolean flags may appear anywhere.
    const repo = args.slice(1).find((a) => !a.startsWith('--'));
    const json = args.includes('--json');
    // --json: exactly one JSON object on stdout; human prose goes to stderr.
    const fail = (code: number, error: string): number => {
      if (json) writeEnrollJson({ ok: false, error, ...(repo ? { repo } : {}) });
      else printError(error);
      return code;
    };
    // A typo such as `--locus-frm` used to enroll without Locus firm mode.
    const bad = rejectUnknownOptions(args.slice(1), { flags: ['--json', '--yes', '--locus-firm', '--no-secrets-offer'] });
    if (bad) {
      if (json) return fail(2, bad.message);
      printError(bad.message);
      console.error(dim(ENROLL_USAGE.add));
      return 2;
    }
    if (!repo) {
      return fail(2, explained(
        ENROLL_USAGE.add,
        'no repository path was given.',
        'From inside the repository run `ashlr enroll add .`',
      ));
    }
    const policy = await loadPolicy();
    if (!policy) return fail(1, await loadFailureMessage('enroll add'));
    try {
      // First-repo gate for firm soft-offer (before enroll mutates the registry).
      // Degraded/empty registry → treat as zero enrolled so firm can still be offered.
      let beforeCount = 0;
      try {
        const registry = policy.readEnrollmentRegistry();
        if (registry.state === 'ready') beforeCount = registry.repos.length;
      } catch {
        beforeCount = 0;
      }
      const result = policy.enroll(repo);
      const failure = result === undefined ? null : policyMutationFailure(result, 'Enrollment', `ashlr enroll add ${repo}`, repo);
      if (failure) return fail(1, failure);
      if (!json) console.log(green('✓') + ` Enrolled: ${cyan(repo)}`);
      if (!json && !args.includes('--no-secrets-offer')) {
        try {
          const { secretsSetupOffer } = await import('./enroll-secrets-offer.js');
          for (const line of secretsSetupOffer(repo)) console.log(dim(line));
        } catch {
          // Advisory only; enrollment already succeeded.
        }
      }

      // Soft-offer Locus firm on FIRST successful enrollment only. Never forces
      // on CI/tests: non-TTY / --yes requires --locus-firm or ASHLR_LOCUS_FIRM=1.
      let locusFirm: Awaited<ReturnType<typeof maybeOfferLocusFirm>> | null = null;
      if (beforeCount === 0) {
        // --json never prompts: it takes the non-interactive offer path.
        const yes = args.includes('--yes') || json || !process.stdin.isTTY;
        const prevLog = _firmOfferInternals.log;
        if (json) _firmOfferInternals.log = (...a: unknown[]) => console.error(...a);
        try {
          locusFirm = await maybeOfferLocusFirm({
            yes,
            locusFirmFlag: argsRequestLocusFirm(args),
            context: 'enroll-first',
            isInteractive: Boolean(process.stdin.isTTY) && !args.includes('--yes') && !json,
          });
        } finally {
          _firmOfferInternals.log = prevLog;
        }
      }
      if (json) {
        writeEnrollJson({ ok: true, repo, enrolled: true, firstEnrollment: beforeCount === 0, locusFirm });
      }
      return 0;
    } catch (err) {
      return fail(1, await withCause(
        `Could not enroll ${repo}`,
        err,
        'Check the result with `ashlr enroll list`, then run `ashlr doctor`.',
      ));
    }
  }

  if (sub === 'remove' || sub === 'kill') {
    // Options end at `--`; the first token after it can be an option-shaped repo.
    const rest = args.slice(1);
    const sep = rest.indexOf('--');
    const options = sep === -1 ? rest : rest.slice(0, sep);
    const target = options.find((a) => !a.startsWith('--')) ?? (sep === -1 ? undefined : rest[sep + 1]);
    const json = options.includes('--json');
    // --json: exactly one JSON object on stdout; human prose goes to stderr.
    const fail = (code: number, error: string): number => {
      if (json) writeEnrollJson({ ok: false, error, ...(sub === 'remove' && target ? { repo: target } : {}) });
      else printError(error);
      return code;
    };
    // Preserve the current-main typo guard for both mutation commands.
    const bad = rejectUnknownOptions(rest, { flags: ['--json'] });
    if (bad) return fail(2, `${bad.message}\n${ENROLL_USAGE[sub]}`);
    if (sub === 'remove' && !target) {
      return fail(2, explained(
        ENROLL_USAGE.remove,
        'no repository path was given.',
        'Copy the path from `ashlr enroll list`, then run `ashlr enroll remove <repo>`.',
      ));
    }
    if (sub === 'kill' && target !== 'on' && target !== 'off') {
      return fail(2, explained(
        ENROLL_USAGE.kill,
        target ? `"${target}" is not a kill switch state.` : 'no kill switch state was given.',
        'Run `ashlr enroll kill on` to stop all autonomous work, or `ashlr enroll kill off` to resume it.',
      ));
    }
    const policy = await loadPolicy();
    if (!policy) return fail(1, await loadFailureMessage(`enroll ${sub}`));
    try {
      if (sub === 'remove') {
        const repo = target!;
        const result = policy.unenroll(repo);
        const failure = result === undefined ? null : policyMutationFailure(result, 'Unenrollment', `ashlr enroll remove ${repo}`, repo);
        if (failure) return fail(1, failure);
        const wasEnrolled = !(result && result.changed === false);
        if (json) {
          writeEnrollJson({ ok: true, repo, enrolled: false, removed: wasEnrolled });
        } else if (wasEnrolled) {
          console.log(green('✓') + ` Removed: ${cyan(repo)}`);
        } else {
          console.log(dim('Not enrolled, nothing removed: ') + cyan(repo));
          console.log(dim('Run `ashlr enroll list` to see enrolled repos.'));
        }
        return 0;
      }
      const on = target === 'on';
      const result = policy.setKill(on);
      const failure = result === undefined
        ? null
        : policyMutationFailure(result, on ? 'Kill switch pause' : 'Kill switch resume', `ashlr enroll kill ${target}`);
      if (failure) return fail(1, failure);
      if (json) {
        writeEnrollJson({ ok: true, killSwitchOn: on });
      } else if (on) {
        console.log(yellow('Kill switch ON') + dim(' — all autonomous/sandbox ops refused.'));
      } else {
        console.log(green('Kill switch OFF') + dim(' — normal operation.'));
      }
      return 0;
    } catch (err) {
      return fail(1, await withCause(
        sub === 'remove' ? `Could not remove ${target} from the enrollment registry` : `Could not turn the kill switch ${target}`,
        err,
        'Check the current state with `ashlr enroll list`, then run `ashlr doctor`.',
      ));
    }
  }

  printError(await unknownSubcommand('enroll', sub, ['list', 'add', 'remove', 'kill'], ENROLL_SUMMARY));
  return 2;
}
