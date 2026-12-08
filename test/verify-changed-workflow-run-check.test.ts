import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runWorkflowRunCheck, selectChangedFiles } from '../scripts/verify-changed.mjs';
import {
  classifyShellSpec,
  collectRunBlocks,
  executeRunChecks,
  extractRunBlocks,
  maskGithubExpressions,
  resolveRunsOn,
  resolveStepShell,
  usesBash4OnlySyntax,
} from '../scripts/workflow-run-check.mjs';

const repoRoot = process.cwd();

// scripts/workflow-run-check.mjs is ambient `any` under tsc (see
// test/untyped-js-imports.d.ts); this is the shape extractRunBlocks returns.
type RunBlock = {
  file: string;
  scope: string;
  step: string;
  script: string;
  shell: { kind: string; reason?: string };
};
type ExtractResult = { blocks: RunBlock[]; error?: string };

describe('selectChangedFiles workflow run-block coverage', () => {
  it('selects workflow and composite-action YAML, skipping near misses and deletions', () => {
    const selection = selectChangedFiles(
      [
        '.github/workflows/ci.yml', '.github/workflows/release.yaml',
        '.github/actions/my-action/action.yml', '.github/actions/team/nested/action.yaml',
        '.github/dependabot.yml', 'pnpm-workspace.yaml', 'docs/x.yml',
        '.github/workflows/README.md', 'src/core/x.yaml', 'gone.yml',
        '.github/actions/foo/action.yml.bak', 'action.yml',
      ],
      [
        '.github/workflows/ci.yml', '.github/workflows/release.yaml',
        '.github/actions/my-action/action.yml', '.github/actions/team/nested/action.yaml',
        '.github/dependabot.yml', 'pnpm-workspace.yaml', 'docs/x.yml',
        '.github/workflows/README.md', 'src/core/x.yaml',
        '.github/actions/foo/action.yml.bak', 'action.yml',
      ],
    );
    expect(selection.workflowRunFiles).toEqual([
      '.github/actions/my-action/action.yml',
      '.github/actions/team/nested/action.yaml',
      '.github/workflows/ci.yml',
      '.github/workflows/release.yaml',
    ]);
    // The plain yaml bucket still sees every YAML file — the buckets are
    // additive, not a repartition.
    expect(selection.yamlFiles).toContain('.github/dependabot.yml');
    expect(selection.yamlFiles).toContain('pnpm-workspace.yaml');
  });
});

describe('maskGithubExpressions', () => {
  it('replaces expressions with a token valid in both shell grammars', () => {
    expect(maskGithubExpressions('echo ${{ github.sha }} done')).toBe('echo PHANTOM_GH_EXPR done');
    expect(maskGithubExpressions('run: ${{ matrix.cmd }}')).toBe('run: PHANTOM_GH_EXPR');
    expect(maskGithubExpressions('a${{ x }}b ${{ y }}')).toBe('aPHANTOM_GH_EXPRb PHANTOM_GH_EXPR');
    expect(maskGithubExpressions('echo $HOME && ls')).toBe('echo $HOME && ls');
  });
});

describe('usesBash4OnlySyntax', () => {
  it('flags only the constructs bash 3.2 cannot parse', () => {
    for (const script of [
      'echo hi |& cat', 'echo hi &>> log', 'echo hi >&> log',
      'case x in a) echo hi ;& b) echo bye;; esac',
      'case x in a) echo hi ;;& b) echo bye;; esac',
      'coproc build { make; }', 'coproc build (make)',
    ]) {
      expect(usesBash4OnlySyntax(script)).toBe(true);
    }
    for (const script of [
      'echo hi &> log', 'echo hi 2>&1', 'declare -A m=([a]=1)',
      'mapfile -t a < /dev/null', 'echo ${x^^}', 'wait -n',
      'case x in a) echo hi ;; b) echo bye;; esac', 'coproc ls',
    ]) {
      // `&>` alone parses under bash 3.2 (as background + redirect), plain
      // `;;` is valid everywhere, and `coproc ls` is just a command name —
      // all stay checked.
      expect(usesBash4OnlySyntax(script)).toBe(false);
    }
    // The scan is textual: marker text inside strings or comments still
    // skips rather than risk a false fail on old bash.
    expect(usesBash4OnlySyntax('echo "a |& b" # |& in a comment')).toBe(true);
  });
});

describe('classifyShellSpec', () => {
  it('maps the builtin shell names to their grammar', () => {
    expect(classifyShellSpec('bash')).toEqual({ kind: 'bash' });
    expect(classifyShellSpec('sh')).toEqual({ kind: 'bash' });
    expect(classifyShellSpec('pwsh')).toEqual({ kind: 'pwsh' });
    expect(classifyShellSpec('powershell')).toEqual({ kind: 'pwsh' });
  });

  it('reads the interpreter out of custom shell commands', () => {
    expect(classifyShellSpec('bash -e {0}')).toEqual({ kind: 'bash' });
    expect(classifyShellSpec('bash --noprofile --norc -eo pipefail {0}')).toEqual({ kind: 'bash' });
    expect(classifyShellSpec('pwsh -NoProfile -Command {0}')).toEqual({ kind: 'pwsh' });
    expect(classifyShellSpec('"/bin/bash" {0}')).toEqual({ kind: 'bash' });
  });

  it('skips interpreters with no local grammar and unrecognized values', () => {
    for (const spec of ['python {0}', 'node {0}', 'ruby {0}', 'custom', 'cmd /c {0}', '${{ matrix.shell }}']) {
      const result = classifyShellSpec(spec);
      expect(result.kind).toBe('skip');
      expect(result.reason).toBeTruthy();
    }
    expect(classifyShellSpec('').kind).toBe('skip');
  });
});

describe('resolveRunsOn', () => {
  it('classifies literal runner labels', () => {
    expect(resolveRunsOn('ubuntu-latest', undefined)).toBe('posix');
    expect(resolveRunsOn('macos-15', undefined)).toBe('posix');
    expect(resolveRunsOn('windows-2022', undefined)).toBe('windows');
    expect(resolveRunsOn(['ubuntu-latest', 'macos-latest'], undefined)).toBe('posix');
  });

  it('is indeterminate for mixed, self-hosted, unknown or expression runs-on', () => {
    expect(resolveRunsOn(['ubuntu-latest', 'windows-latest'], undefined)).toBeNull();
    expect(resolveRunsOn('self-hosted', undefined)).toBeNull();
    expect(resolveRunsOn('my-custom-runner', undefined)).toBeNull();
    expect(resolveRunsOn('${{ vars.RUNNER }}', undefined)).toBeNull();
    expect(resolveRunsOn(undefined, undefined)).toBeNull();
  });

  it('expands a bare matrix.os reference through strategy.matrix', () => {
    const posixMatrix = { os: ['ubuntu-latest', 'macos-latest'] };
    expect(resolveRunsOn('${{ matrix.os }}', posixMatrix)).toBe('posix');
    const mixedMatrix = { os: ['macos-latest', 'windows-latest'] };
    expect(resolveRunsOn('${{ matrix.os }}', mixedMatrix)).toBeNull();
    const includeMatrix = { include: [{ os: 'ubuntu-latest' }, { os: 'macos-15' }] };
    expect(resolveRunsOn('${{ matrix.os }}', includeMatrix)).toBe('posix');
    expect(resolveRunsOn('${{ matrix.os }}', { os: '${{ fromJSON(vars.OS) }}' })).toBeNull();
    expect(resolveRunsOn('${{ matrix.os }}', {})).toBeNull();
    expect(resolveRunsOn('${{ matrix.runner }}', posixMatrix)).toBeNull();
  });
});

describe('resolveStepShell', () => {
  it('prefers step shell over job and workflow defaults', () => {
    const step = { shell: 'pwsh' };
    expect(resolveStepShell(step, 'bash', 'bash', 'posix')).toEqual({ kind: 'pwsh' });
    expect(resolveStepShell({}, 'pwsh', 'bash', 'posix')).toEqual({ kind: 'pwsh' });
    expect(resolveStepShell({}, undefined, 'sh', 'windows')).toEqual({ kind: 'bash' });
  });

  it('falls back to the runner default and skips when indeterminate', () => {
    expect(resolveStepShell({}, undefined, undefined, 'posix')).toEqual({ kind: 'bash' });
    expect(resolveStepShell({}, undefined, undefined, 'windows')).toEqual({ kind: 'pwsh' });
    const result = resolveStepShell({}, undefined, undefined, null);
    expect(result.kind).toBe('skip');
    expect(result.reason).toContain('indeterminate');
  });
});

describe('extractRunBlocks', () => {
  const workflow = `
name: demo
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    defaults:
      run:
        shell: pwsh
    steps:
      - uses: actions/checkout@v4
      - name: install
        run: npm ci
      - name: script
        shell: python {0}
        run: echo hi
      - name: expr
        run: \${{ matrix.cmd }}
      - name: plain
        run: echo default
  matrix-job:
    runs-on: \${{ matrix.os }}
    strategy:
      matrix:
        os: [ubuntu-latest, windows-latest]
    steps:
      - run: echo mixed
  win:
    runs-on: windows-latest
    steps:
      - run: Get-ChildItem
`;

  it('extracts run blocks with resolved shells across jobs', () => {
    const { blocks, error } = extractRunBlocks('.github/workflows/demo.yml', workflow) as ExtractResult;
    expect(error).toBeUndefined();
    expect(blocks).toHaveLength(6);
    const byStep = new Map(blocks.map((b) => [`${b.scope}/${b.step}`, b]));
    // Job defaults (pwsh) apply to unshelled steps; explicit python shell
    // reports an honest skip.
    expect(byStep.get("job 'build'/install")?.shell).toEqual({ kind: 'pwsh' });
    expect(byStep.get("job 'build'/plain")?.shell).toEqual({ kind: 'pwsh' });
    expect(byStep.get("job 'build'/script")?.shell.kind).toBe('skip');
    expect(byStep.get("job 'build'/expr")?.script).toBe('${{ matrix.cmd }}');
    // Mixed-OS matrix → indeterminate runner → skip; a literal Windows leg
    // resolves pwsh as the runner default; ubuntu resolves bash.
    expect(blocks.find((b) => b.scope.includes('matrix-job'))?.shell.kind).toBe('skip');
    const win = blocks.find((b) => b.scope.includes("'win'"));
    expect(win?.shell).toEqual({ kind: 'pwsh' });
  });

  it('extracts composite-action run steps', () => {
    const action = `
name: act
runs:
  using: composite
  steps:
    - run: echo hi
      shell: bash
    - run: echo there
`;
    const { blocks } = extractRunBlocks('.github/actions/a/action.yml', action) as ExtractResult;
    expect(blocks).toHaveLength(2);
    expect(blocks[0].shell).toEqual({ kind: 'bash' });
    // No shell and no resolvable runner → honest skip.
    expect(blocks[1].shell.kind).toBe('skip');
  });

  it('reports YAML parse failures for the yaml check to own', () => {
    const { error, blocks } = extractRunBlocks('bad.yml', 'jobs: [unclosed\n  run: |\n    x') as ExtractResult;
    expect(error).toBeTruthy();
    expect(blocks).toBeUndefined();
  });
});

describe('collectRunBlocks', () => {
  it('collects blocks and reports unreadable or unparseable files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wfrun-'));
    try {
      const good = join(dir, 'good.yml');
      writeFileSync(good, 'jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n');
      const bad = join(dir, 'bad.yml');
      writeFileSync(bad, 'jobs: [unclosed\n');
      const { blocks, fileNotes } = collectRunBlocks([good, bad, join(dir, 'missing.yml')]);
      expect(blocks).toHaveLength(1);
      expect(fileNotes).toHaveLength(2);
      expect(fileNotes[0].file).toBe(bad);
      expect(fileNotes[1].file).toContain('missing.yml');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('executeRunChecks', () => {
  const block = (over: Record<string, unknown> = {}) => ({
    file: 'wf.yml',
    scope: "job 'a'",
    step: 's',
    script: 'echo hi',
    shell: { kind: 'bash' },
    ...over,
  });

  it('bash -n parses each block through stdin and records failures', () => {
    const calls: { args: string[]; input?: string }[] = [];
    const spawn = (cmd: string, args: string[], opts: Record<string, unknown>) => {
      calls.push({ args, input: opts.input as string });
      if (cmd === 'bash' && args[0] === '--version') {
        return { status: 0, stdout: 'GNU bash, version 5.2.0', stderr: '' };
      }
      const bad = (opts.input as string).includes('BROKEN');
      return bad
        ? { status: 2, stdout: '', stderr: 'bash: line 1: syntax error near unexpected token' }
        : { status: 0, stdout: '', stderr: '' };
    };
    const { failures, skips, checked } = executeRunChecks(
      [block(), block({ script: 'BROKEN |&' }), block({ script: '${{ matrix.x }}' })],
      { spawn: spawn as never },
    );
    // bash 5 → the |& block is checked (and fails); the expression-only
    // block skips before any interpreter runs.
    expect(checked).toBe(2);
    expect(failures).toHaveLength(1);
    expect(failures[0].detail).toContain('syntax error');
    expect(skips).toHaveLength(1);
    expect(skips[0].reason).toContain('GitHub expression');
    expect(calls.filter((c) => c.args[0] === '-n')).toHaveLength(2);
  });

  it('still checks static shell text wrapped in GitHub expressions', () => {
    const calls: { input?: string }[] = [];
    const spawn = (cmd: string, args: string[], opts: Record<string, unknown>) => {
      calls.push({ input: opts.input as string });
      if (args[0] === '--version') return { status: 0, stdout: 'GNU bash, version 5.2.0', stderr: '' };
      const bad = (opts.input as string).includes('BROKEN');
      return bad
        ? { status: 2, stdout: '', stderr: 'bash: line 1: syntax error near unexpected token' }
        : { status: 0, stdout: '', stderr: '' };
    };
    const { failures, skips, checked } = executeRunChecks(
      [block({ script: '${{ matrix.a }} BROKEN ${{ matrix.b }}' })],
      { spawn: spawn as never },
    );
    expect(checked).toBe(1);
    expect(failures).toHaveLength(1);
    expect(skips).toHaveLength(0);
    expect(calls[1].input).toContain('PHANTOM_GH_EXPR BROKEN PHANTOM_GH_EXPR');
  });

  it('skips bash-4-only blocks when the local bash is older than 4', () => {
    const spawn = (cmd: string, args: string[]) => {
      if (args[0] === '--version') return { status: 0, stdout: 'GNU bash, version 3.2.57(1)-release', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };
    const { failures, skips, checked } = executeRunChecks(
      [block({ script: 'echo hi |& cat' }), block({ script: 'echo ok' })],
      { spawn: spawn as never },
    );
    expect(checked).toBe(1);
    expect(failures).toHaveLength(0);
    expect(skips[0].reason).toContain('bash-4-only');
  });

  it('skips bash blocks entirely when bash is unavailable', () => {
    const spawn = () => ({ status: null, stdout: '', stderr: '', error: new Error('ENOENT'), signal: null });
    const { skips, checked } = executeRunChecks([block()], { spawn: spawn as never });
    expect(checked).toBe(0);
    expect(skips[0].reason).toContain('bash is unavailable');
  });

  it('parses pwsh blocks through Language.Parser and strips the temp path', () => {
    const ps1Paths: string[] = [];
    const spawn = (cmd: string, args: string[], opts: Record<string, unknown>) => {
      if (cmd === 'pwsh' && args.includes('exit 0')) return { status: 0, stdout: '', stderr: '' };
      if (cmd === 'pwsh') {
        const env = opts.env as Record<string, string>;
        const file = env.PHANTOM_VERIFY_PS1_FILE;
        ps1Paths.push(file);
        const bad = readFileSync(file, 'utf8').includes('BROKEN');
        return bad
          ? { status: 1, stdout: '', stderr: `${file}:3:5: Unexpected token '}'` }
          : { status: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'bash' && args[0] === '--version') return { status: 0, stdout: 'GNU bash, version 5.2', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };
    const { failures, checked } = executeRunChecks(
      [block({ shell: { kind: 'pwsh' }, script: 'Get-ChildItem' }), block({ shell: { kind: 'pwsh' }, script: 'BROKEN }' })],
      { spawn: spawn as never },
    );
    expect(checked).toBe(2);
    expect(ps1Paths).toHaveLength(2);
    expect(failures).toHaveLength(1);
    expect(failures[0].detail).toBe("3:5: Unexpected token '}'");
  });

  it('skips pwsh blocks when no PowerShell host exists', () => {
    const spawn = (cmd: string, args: string[]) => {
      if (cmd === 'bash' && args[0] === '--version') return { status: 0, stdout: 'GNU bash, version 5.2', stderr: '' };
      return { status: null, stdout: '', stderr: '', error: new Error('ENOENT'), signal: null };
    };
    const { skips, checked } = executeRunChecks(
      [block({ shell: { kind: 'pwsh' } })],
      { spawn: spawn as never },
    );
    expect(checked).toBe(0);
    expect(skips[0].reason).toContain('pwsh/powershell is unavailable');
  });
});

describe('runWorkflowRunCheck', () => {
  it('spawns the check script against the repo root', () => {
    const calls: { cmd: string; args: string[]; opts: Record<string, unknown> }[] = [];
    const spawn = (cmd: string, args: string[], opts: Record<string, unknown>) => {
      calls.push({ cmd, args, opts });
      return { status: 0, stdout: 'PASS workflow run-block check\n', stderr: '' };
    };
    expect(runWorkflowRunCheck('/repo', ['.github/workflows/ci.yml'], spawn as never)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].cmd).toBe(process.execPath);
    expect(calls[0].args).toEqual(['scripts/workflow-run-check.mjs', '.github/workflows/ci.yml']);
    expect(calls[0].opts.cwd).toBe('/repo');
  });

  it('returns false and reports FAIL on a non-zero script result', () => {
    const spawn = () => ({ status: 1, stdout: 'FAIL workflow run-block check: x\n', stderr: '', error: undefined, signal: null });
    expect(runWorkflowRunCheck('/repo', ['x.yml'], spawn as never)).toBe(false);
  });
});

describe('workflow run-block check end to end', () => {
  function withWorkflow(yaml: string, fn: (file: string) => void) {
    const dir = mkdtempSync(join(tmpdir(), 'wfrun-e2e-'));
    try {
      const file = join(dir, 'wf.yml');
      writeFileSync(file, yaml);
      fn(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('passes a workflow whose run blocks parse', () => {
    withWorkflow(`
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: |
          if [ -f package.json ]; then
            echo ok
          fi
`, (file) => {
      expect(runWorkflowRunCheck(repoRoot, [file])).toBe(true);
    });
  });

  it('fails a workflow with an unterminated run block', () => {
    withWorkflow(`
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: |
          if true; then
            echo hi
`, (file) => {
      expect(runWorkflowRunCheck(repoRoot, [file])).toBe(false);
    });
  });

  it('checks every real workflow file in the checkout without failures', () => {
    const dir = resolve(repoRoot, '.github/workflows');
    const files = readdirSync(dir).filter((name) => /\.ya?ml$/.test(name)).map((name) => `.github/workflows/${name}`);
    expect(files.length).toBeGreaterThan(0);
    expect(runWorkflowRunCheck(repoRoot, files)).toBe(true);
  }, 30_000);
});
