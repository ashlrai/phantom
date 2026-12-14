#!/usr/bin/env node
/* global process, console */
// Decide whether a diff can behave differently on Linux, Windows and macOS.
// Docs-only and unrelated source changes stay on the Linux fast gate.
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { changedPaths } from './ci-changed-paths.mjs';

const SCRIPT = /\.(?:sh|bash|zsh|ps1|bat|cmd)$/i;
const MANIFEST = /(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|Cargo\.toml|Cargo\.lock|pnpm-lock\.yaml|yarn\.lock|bun\.lockb)$/;
const WORKFLOW = /^\.github\/(?:workflows|tests)\//;
const INSTALLER = /(?:^|\/)[^/]*install[^/]*$/i;
const BIN = /(?:^|\/)bin\//;
const PATH_CODE = /(?:^|\/)[^/]*path[^/]*\.(?:ts|tsx|js|mjs|cjs)$/i;
const OS_TREE = /^(?:desktop|contrib)\//;

// Regression suites that need native coverage even on test-only revisions.
export const WINDOWS_FAST_TESTS = Object.freeze([
  'test/authority-cli-310b.test.ts',
  'test/devin-engine-identity-315.test.ts',
  'test/fleet-profile.test.ts',
  'test/fleet-unfed.test.ts',
  'test/m22.backlog.test.ts',
  'test/m250.resource-control.test.ts',
  'test/pool-pace-stops.test.ts',
  'test/queue-order.test.ts',
  'test/queue-replace-text.test.ts',
]);

// Narrow OS-dependent source and regression suites (symlinks/O_NOFOLLOW,
// POSIX mode bits, macOS/Windows HOME trust-anchor paths) that require native
// Windows and macOS fast-gate coverage when modified.
const OS_SENSITIVE_FILES = Object.freeze([
  'src/core/fleet/pace-stops.ts',
  'src/core/queue/dedupe.ts',
  'src/core/verse/preferences.ts',
  'test/comms-bus-contains-filter.test.ts',
  'test/improve-claim-notice-state-backlog.test.ts',
  'test/verse-composer-engine-310.test.ts',
]);

export function pathIsOsSensitive(file) {
  const name = String(file).replace(/\\/g, '/');
  return SCRIPT.test(name)
    || MANIFEST.test(name)
    || WORKFLOW.test(name)
    || INSTALLER.test(name)
    || BIN.test(name)
    || PATH_CODE.test(name)
    || OS_TREE.test(name)
    || OS_SENSITIVE_FILES.includes(name)
    || WINDOWS_FAST_TESTS.includes(name);
}

export function diffNeedsOsLegs(paths) {
  return paths.some(pathIsOsSensitive);
}

function writeOutput(value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `os_sensitive=${value}\n`);
  console.log(`os sensitive: ${value}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const event = process.env.EVENT_NAME ?? '';
  if (process.argv[2] === '--windows-tests') {
    console.log(WINDOWS_FAST_TESTS.join('\n'));
  } else if (event !== 'pull_request' && event !== 'merge_group') {
    writeOutput('false');
  } else {
    try {
      const paths = changedPaths({
        base: process.env.ASHLR_CI_BASE_SHA,
        head: process.env.ASHLR_CI_HEAD_SHA,
        cwd: process.cwd(),
      });
      writeOutput(diffNeedsOsLegs(paths) ? 'true' : 'false');
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
