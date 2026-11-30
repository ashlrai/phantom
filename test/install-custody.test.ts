import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const installer = readFileSync(fileURLToPath(new URL('../scripts/install-custody.sh', import.meta.url)), 'utf8');
// Execute the real verification block with command doubles. Never run sudo,
// signing or installation, and keep the installer's fixed PATH unchanged.
const verification = installer.slice(installer.indexOf('step "testing and building'), installer.indexOf('\nSTAGE='));

function run(testError = '', buildFails = false, smokeFails = false) {
  const dir = mkdtempSync(join(tmpdir(), 'install-custody-'));
  try {
    writeFileSync(join(dir, 'ashlr-custody'), 'fixture');
    const result = spawnSync('/bin/bash', ['-c', `
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
BUILD_USER=builder
PACKAGE="$FIXTURE/package with spaces"
fail() { echo "install-custody: $*" >&2; exit 1; }
step() { echo "==> $*"; }
sudo() {
  [ "$1" = -u ] && [ "$2" = builder ] && [ "$3" = -H ] || exit 90
  shift 3
  if [ "$1" = /usr/bin/swift ]; then
    shift
    case "$*" in
      "test --package-path $PACKAGE")
        echo test >> "$FIXTURE/calls"
        if [ -n "$TEST_ERROR" ]; then echo "$TEST_ERROR" >&2; return 1; fi ;;
      "build -c release --package-path $PACKAGE")
        echo build >> "$FIXTURE/calls"
        [ "$BUILD_FAILS" = false ] || return 1 ;;
      "build -c release --package-path $PACKAGE --show-bin-path")
        echo bin-path >> "$FIXTURE/calls"
        echo "$FIXTURE" ;;
      *) exit 91 ;;
    esac
  elif [ "$1" = "$FIXTURE/ashlr-custody" ] && [ "$2" = version ]; then
    echo smoke >> "$FIXTURE/calls"
    [ "$SMOKE_FAILS" = false ] || return 1
  else
    exit 92
  fi
}
${verification}
echo verified
`], {
      encoding: 'utf8', timeout: 10_000,
      env: { HOME: dir, FIXTURE: dir, TEST_ERROR: testError, BUILD_FAILS: String(buildFails), SMOKE_FAILS: String(smokeFails) },
    });
    return { ...result, calls: readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('custody installer verification', () => {
  it('runs tests, release build and unprivileged version smoke when XCTest is available', () => {
    const result = run();
    expect(result.status).toBe(0);
    expect(result.calls).toEqual(['test', 'build', 'bin-path', 'smoke']);
    expect(result.stdout).toContain('verified');
    expect(result.stdout).not.toContain('XCTest unavailable');
  });

  it('falls back only for a missing XCTest module and explains the reduced verification', () => {
    const result = run("/tmp/Test.swift:2:8: error: no such module 'XCTest'");
    expect(result.status).toBe(0);
    expect(result.calls).toEqual(['test', 'build', 'bin-path', 'smoke']);
    expect(result.stdout).toContain('XCTest unavailable');
    expect(result.stdout).toContain('release build + version smoke check');
    expect(result.stdout).toContain('verified');
  });

  it.each(['Test Case failed: assertion failure', "error: no such module 'CustodyCore'", 'swift: command not found'])(
    'stops before building on other test failures: %s', (error) => {
      const result = run(error);
      expect(result.status).toBe(1);
      expect(result.calls).toEqual(['test']);
      expect(result.stderr).toContain('swift test failed — nothing installed');
      expect(result.stdout).not.toContain('verified');
    });

  it('refuses to proceed when the fallback release build fails', () => {
    const result = run("error: no such module 'XCTest'", true);
    expect(result.status).toBe(1);
    expect(result.calls).toEqual(['test', 'build']);
    expect(result.stderr).toContain('swift build failed — nothing installed');
  });

  it.each(['', "error: no such module 'XCTest'"])('refuses a failed smoke check after tests report %j', (error) => {
    const result = run(error, false, true);
    expect(result.status).toBe(1);
    expect(result.calls).toEqual(['test', 'build', 'bin-path', 'smoke']);
    expect(result.stderr).toContain('release helper smoke check failed — nothing installed');
  });

  it('documents the CLT fallback in the dry-run plan', () => {
    expect(installer).toContain('if XCTest is unavailable (CLT-only Mac): release build + version smoke check');
  });
});
