import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { setTimeout, clearTimeout } from 'node:timers';
import { delimiter, dirname, join, resolve, sep, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import { brotliDecompressSync, crc32, gunzipSync } from 'node:zlib';
import { selectRelated } from '../.github/scripts/ci-fast-select.mjs';
import { REAL_IO_TEST_FILES } from '../test/config/realio-lane-membership.mjs';
import { SERIAL_CPU_TEST_FILES } from '../test/config/serial-cpu-lane-membership.mjs';
import { colocatedBackendTestFiles, colocatedSuiteImporters, relativeImportSpecifiers } from './realio-lane-inventory.mjs';
import { corpusGuardTests, discoverTextReads, loadTextReads } from './gate.mjs';

/**
 * Paths whose change can move the authority drift snapshots: src/ (Tier-1 roots and closure),
 * test/ (CODEOWNERS covers Tier-1 tests by import, and the snapshot lives in test/fixtures),
 * scripts/ (the closure also walks shipped scripts), and CODEOWNERS itself.
 */
export function affectsAuthorityDrift(path) {
  return path.startsWith('src/') || path.startsWith('test/') || path.startsWith('scripts/') || path === '.github/CODEOWNERS';
}

/**
 * Markdown paths can break operator-doc links and anchors, and any deleted
 * path can be a link target that no longer resolves; both select the docs
 * check. A modified non-markdown file keeps every link target in place.
 */
const DOC_MARKDOWN = /\.md$/i;

/**
 * Test/spec file shape and ledger path mirrored from
 * scripts/check-quarantine-ledger.mjs (TEST_FILE, LEDGER_PATH). The basename
 * class is deliberately wider here — whitespace names the checker ignores can
 * only over-select, never under-select, and the checker stays authoritative
 * for violations. A change can introduce a quarantine violation only by
 * touching a test file (added skip markers, or a deleted file that stales a
 * ledger row) or the ledger itself, so anything else skips the check.
 */
const QUARANTINE_TEST_FILE = /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/;
const QUARANTINE_LEDGER = 'queue/quarantine.tsv';

/**
 * Two committed data files carry a grammar their names do not advertise:
 * Cargo.lock is TOML (cargo metadata/build rejects a malformed lock the
 * same way it rejects a broken Cargo.toml), and *.tsbuildinfo is the JSON
 * incremental-build record tsc reads on every typecheck. The verify run's
 * own build-info files live under the gitignored .ashlr-gate/ tree or the
 * .git/-resident default cache, so only tsbuildinfo files that are
 * actually changed source — like the tracked
 * src/web-ui/tsconfig.minimal.tsbuildinfo — reach selection.
 */
const CARGO_LOCK_FILE = /(?:^|\/)Cargo\.lock$/;
const TSBUILDINFO_FILE = /\.tsbuildinfo$/;

/**
 * .json files whose own consumers parse JSON-with-comments (JSONC) — the
 * grammar tsc applies to tsconfig and jsconfig files, VS Code applies to
 * .vscode settings and *.code-snippets, and Deno applies to deno.json:
 * line and block comments plus trailing commas are legal there even
 * though strict JSON.parse rejects them. For exactly these paths the
 * JSON check reads the normalized text normalizeJsonc produces; every
 * other .json — package.json, manifests, schemas, registries, the PWA
 * webmanifest and build-info records — keeps the strict grammar its
 * consumer enforces.
 * A name that only resembles a member (my-tsconfig.json, tsconfigfoo.json)
 * stays strict: the segment must start with the tool's own filename.
 */
const JSONC_TOLERANT_FILE = /(?:^|\/)(?:tsconfig(?:\.[^/]*)?|jsconfig|deno)\.json$|(?:^|\/)\.vscode\/.*\.json$|\.code-snippets$/;

/**
 * src/raycast and examples/universe-site own their toolchains: eslint.config.js
 * ignores both trees and no root tsconfig includes them, so a changed script
 * there escapes lint, typecheck and the shebang buckets — shipped authored
 * code (a Raycast extension, the public showcase) no check ever parses.
 * workplans/ and undefined/ stay out: the same ignore list exempts them as
 * scratch, not shipped source.
 */
const DETACHED_SCRIPT_TREE = /^(?:src\/raycast|examples\/universe-site)\//;
const DETACHED_SCRIPT_FILE = /\.(?:[cm]?[jt]sx?)$/;

/**
 * The contrib/ TypeScript surface is operational fleet machinery — the
 * Ashlr issue→PR router supervisor and the Mac bridge's memory guard —
 * that runs under tsx or node directly: ESLint's flat config still lints
 * the files, but no tsconfig project covers the tree (the backend project
 * includes only src/, the web and desktop projects their own trees) and
 * no check ever type-checked them. verify-changed closes the hole with
 * one tsc file-list run over the whole contrib TypeScript surface, the
 * invocation contrib/router/SUPERVISOR.md documents.
 *
 * Two program boundaries feed that run:
 *  - contrib/router keeps its documented non-recursive boundary: top-level
 *    *.ts only — lib/ holds shell helpers and router_io.cjs (a spawned
 *    subprocess payload, never imported) and test/ a bash suite — so
 *    nested files are never program roots; they still join through
 *    imports.
 *  - Every other .ts-family file under contrib/, at any depth, is a
 *    satellite root — today contrib/mac/memguard, the Mac bridge's memory
 *    guard backend tests import, which sat in the same hole.
 *
 * The program's only reach outside contrib/ is
 * src/core/authority/protected-paths.ts, and a dependency bump can break
 * it through the shared manifests, so the trigger names those inputs; a
 * new cross-boundary import must extend it. examples/ and the root
 * configs stay outside every project on their own boundaries — each
 * needs its own verified program before a check can claim it; test/
 * and the repository-root files get the file-scoped check below
 * instead, not a program.
 */
const CONTRIB_DIR = 'contrib';
const CONTRIB_ROUTER_DIR = 'contrib/router';
const ROUTER_PROGRAM_FILE = /\.ts$/;
const TS_FAMILY_FILE = /\.[cm]?tsx?$/;
const ROUTER_SRC_BOUNDARY = 'src/core/authority/protected-paths.ts';
const SHARED_MANIFEST_FILE = /^package(?:-lock)?\.json$/;

/**
 * The scripts/ TypeScript surface is operational tooling — fleet and
 * evaluator scripts run through tsx (`npm run eval:memory`,
 * `bench:memory`, `conformance:ecosystem`, ...) and the preparation
 * evaluator .ts sources bundle into the shipped dist builtin — that no
 * tsconfig project covers: the backend project includes only src/ and
 * its program never sees these files, while ESLint lints them but
 * cannot type-check. tsx transpiles without checking types, so a type
 * error here ships silently until the script runs — exactly the hole
 * the contrib check closed for its tree. verify-changed closes it the
 * same way: one tsc file-list run over every .ts-family file under
 * scripts/, at any depth, pruned only at node_modules (there is no
 * documented non-recursive boundary like contrib/router's).
 *
 * The program's reach outside scripts/ is the backend src/ tree: the
 * ~60 direct src imports pull a transitive closure of roughly 2 900 src
 * files — most of src/core — so the trigger names the whole backend
 * src/ boundary (the same src/(?!web-ui|raycast) prefix the backend
 * project selects on) rather than a file list that would silently rot;
 * a new cross-boundary import needs no trigger edit. A dependency bump
 * can also break the program through @types, so the shared manifests
 * join the trigger. docs/, examples/ and the root configs stay outside:
 * scripts import no test/ module (the shipped fixture bundle rejects
 * test/ inputs outright), and each remaining tree needs its own verified
 * program before a check can claim it. test/ and the repository-root
 * files get a file-scoped check instead — see testTypecheckFiles and
 * rootTypecheckFiles below.
 */
const SCRIPTS_DIR = 'scripts';
const BACKEND_SRC_FILE = /^src\/(?!web-ui\/|raycast\/)/;

/**
 * examples/ and benchmarks/ hold the last authored TypeScript trees no
 * tsconfig project covers: the runnable agent demos, plugin samples and
 * eval harnesses that ESLint lints but cannot type-check and that tsx
 * transpiles without checking — the same hole the file-scoped test/
 * check closed, so the check is file-scoped the same way (see
 * examplesTypecheckFiles below). examples/universe-site/ stays out on
 * the same boundary DETACHED_SCRIPT_TREE draws for src/raycast: it
 * owns its toolchain, down to its own tsconfig.
 */
const EXAMPLES_DIR = 'examples';
const BENCHMARKS_DIR = 'benchmarks';
const EXAMPLES_OWNED_SUBTREE = 'examples/universe-site/';

/**
 * Shipped .html pages embed three grammars no other check reads: classic and
 * module <script> bodies, JSON script payloads (ld+json, importmap,
 * speculationrules) and <style> rules. ESLint never looks inside markup, the
 * shebang buckets need a dotless basename, and the site's own tests parse the
 * DOM without running scripts — a syntax error ships silently until a
 * browser drops the block. test/fixtures/ payloads are exempt like the
 * conflict scan's: fixtures may intentionally embed broken markup as input.
 */
const HTML_FILE = /\.html?$/i;

/**
 * PowerShell script/module/manifest extensions share one grammar: the
 * Language.Parser API parses all three without executing. The repo's only
 * member today is scripts/install.ps1 — the shipped Windows per-user
 * installer `irm ... | iex` runs on user machines — which no tsconfig,
 * eslint grammar or other step ever reads, so a syntax error would ship
 * silently to every Windows install.
 */
const POWERSHELL_FILE = /\.ps[dm]?1$/i;

/**
 * .bats files are bash plus the @test DSL: `bash -n` rejects the @test
 * lines outright, and every bats entry point that gathers tests
 * (`--count`, bats-exec-file) evaluates the file's top level while
 * discovering cases, so neither is a parse-only check. The grammar step
 * is bats' own preprocessor — a pure file-to-bash transform that never
 * executes the suite — piped through `bash -n`, which parses the emitted
 * bash without running it. The repo's staging suites
 * (staging/<job>/precheck_dup_match.bats) escaped every check until this
 * bucket existed. test/fixtures/ payloads are exempt like the html and
 * conflict-marker checks: a fixture may intentionally embed an invalid
 * suite as input to another test.
 */
const BATS_FILE = /\.bats$/i;

/**
 * GitHub workflow files and composite-action manifests are the only YAML
 * whose `run:` keys carry shell payloads the yaml grammar check never
 * parses. The bucket is deliberately narrow — `.github/dependabot.yml`,
 * `pnpm-workspace.yaml` and every other YAML file keep the plain yaml
 * verdict — and covers local actions at any depth under
 * `.github/actions/` since `uses: ./.github/actions/<name>` resolves an
 * `action.y(a)ml` at the referenced path.
 */
const WORKFLOW_RUN_FILE = /^\.github\/(?:workflows\/[^/]+\.ya?ml|actions\/.+\/action\.ya?ml)$/;

/**
 * Dotted .js/.mjs/.cjs files are authored JavaScript every shipped tree
 * runs, but their only grammar verdict today is ESLint's parse — and
 * eslintPreflight SKIPS the whole lint step when the local install is
 * incomplete (a fresh or partial `npm ci`), leaving changed scripts
 * with no local syntax verdict until CI. The node bucket already runs
 * `node --check` under node itself — no preflight, no SKIP — for the
 * extensionless shebang launchers whose dotless basenames the
 * per-extension rules never see; the same spawn covers dotted JS names,
 * which Node's own parser reads with the module grammar the file's
 * package scope resolves (module detection included), the authoritative
 * grammar ESLint's pinned ecmaVersion only approximates.
 *
 * The exempt prefixes are the boundaries the sibling checks already
 * draw: src/raycast/ and examples/universe-site/ own their toolchains
 * and the detached check parses every [cm]?[jt]sx? file there (a second
 * verdict would only double-report); workplans/ and undefined/ are
 * eslint-ignored scratch, not shipped source — the same exemption
 * DETACHED_SCRIPT_TREE's comment records; and test/fixtures/ payloads
 * are exempt like the bats/html/binary checks — a fixture may
 * intentionally embed a broken script as input to another test.
 */
const JS_FILE = /\.[cm]?js$/i;
const JS_SYNTAX_EXEMPT_TREE = /^(?:workplans\/|undefined\/|test\/fixtures\/)/;

/**
 * Binary assets carry container grammars no text check reads: a truncated
 * or bit-rotted PNG, JPEG, icon, font or gzip payload ships silently —
 * browsers paint a broken image or drop the font, and eslint, every
 * tsconfig, the shebang buckets and the per-extension parsers all skip
 * non-text files. The extension set is the repo's shipped asset inventory
 * plus its immediate siblings (.jpeg, .cur, .otf, .ttc, .woff): PNG and
 * JPEG imagery, RIFF WebP, ICO/CUR icon directories, ICNS icon families,
 * sfnt fonts (TrueType/OpenType and collections), WOFF/WOFF2 web fonts and
 * gzip members. test/fixtures/ payloads are exempt like the bats/html/
 * conflict-marker checks: a fixture may intentionally embed a corrupt
 * asset as input to another test.
 */
const BINARY_ASSET_FILE = /\.(?:png|jpe?g|webp|ico|cur|icns|ttf|otf|ttc|woff2?|gz)$/i;

/**
 * SHA256SUMS manifests are the repo's checksum-pin files — `sha256sum`
 * output that `shasum -a 256 -c`, `phm fleet bin-diff --pins` and the
 * drift checks consume as integrity evidence (the capabilities bundle
 * verifies its generated tree with it; contrib/mac/sandbox pins the
 * Security-reviewed SB-17 files). The name advertises no extension the
 * per-type rules see, so a truncated hash, a dropped mode character or a
 * pasted-in wrong-width digest used to ship with no local verdict until a
 * consumer's `-c` run failed. The basename match is exact: the manifest
 * convention is uppercase SHA256SUMS, and lowercase or *SHA256SUM lookalikes
 * are not the format these consumers are pointed at.
 */
const SHA256SUMS_FILE = /(?:^|\/)SHA256SUMS$/;

/**
 * scripts/check-realio-lane-membership.mjs reads every .test.ts file under
 * test/ (contents decide the spawn-marker verdict) plus its lane manifests,
 * the known-fast-spawn allowlist, the inventory helpers and itself, scans
 * every test-pattern path for files no lane collects (*.test.tsx,
 * *.spec.*, ...), and walks src/ for colocated backend suites no test/
 * file registers (*.test.{ts,tsx} outside src/web-ui/ and src/raycast/).
 * A diff that touches none of those cannot move the verdict — a src/
 * non-test or docs/ edit adds no spawn marker, no test file and no
 * colocated suite — so the ~60 MB scan is skipped unless an input
 * changed. Deletions count: removing a member file stales the manifest,
 * adding or renaming a test-pattern file can orphan it, and a colocated
 * suite add, rename or delete moves the registration verdict.
 */
const REALIO_LANE_TEST_FILE = /^test\/.*\.(?:test|spec)\.[cm]?[jt]sx?$/;
const REALIO_LANE_INPUTS = new Set([
  'test/config/realio-lane-membership.mjs',
  'test/config/serial-cpu-lane-membership.mjs',
  'scripts/check-realio-lane-membership.mjs',
  'scripts/realio-lane-inventory.mjs',
  'scripts/realio-lane-known-fast-spawns.mjs',
]);

/**
 * The vitest `unit` project's own include minus its lane exclusions: a
 * changed `.test.ts` file under `test/` at any depth that is neither a
 * real-I/O nor a serial-CPU member is a fast, hermetic suite
 * verify-changed can run itself through the same `scripts/test-ci.mjs`
 * wrapper the global invariant suites use — giving a local test verdict
 * instead of only a typecheck, which vitest's transpile-only load never
 * provides. The real-I/O and serial-CPU lanes stay Merge-Gate-only:
 * their suites do real git/npm/fs/subprocess work whose wall-clock cost
 * and flake profile belong to the sharded hosted gate, not a
 * single-worktree local run. `.test.tsx`/`.test.mts`/`.test.cts` files
 * sit outside the unit project's include and never match.
 */
const UNIT_TEST_FILE = /^test\/.*\.test\.ts$/;
const NON_UNIT_TEST_FILES = new Set([...REAL_IO_TEST_FILES, ...SERIAL_CPU_TEST_FILES]);
/** Changed unit suites run per invocation; beyond the cap Merge Gate's related-test selection covers the rest. */
const MAX_CHANGED_UNIT_TESTS = 25;

/**
 * The vitest web lane's own changed suites — `.test.{ts,tsx}` files under
 * `src/web-ui/` and `desktop/`, the include globs vitest.config.web.ts's
 * console, transcript and desktop projects collect (the same WEB_TEST
 * shape .github/scripts/ci-fast-select.mjs uses). They are the only
 * changed test files outside `test/` verify-changed can execute itself:
 * they run under jsdom through the same `scripts/test-ci.mjs` wrapper
 * with `--config vitest.config.web.ts`, which prepush-gate and
 * ci-fast-run already invoke for the fast gate's `web` bucket. A changed
 * web source file's colocated suite stays with Merge Gate's
 * related-test selection, exactly like the unit lane's.
 */
const WEB_TEST_FILE = /^(?:src\/web-ui|desktop)\/(?:[^/]+\/)*[^/]+\.test\.(?:ts|tsx)$/;
/** Changed web suites run per invocation; beyond the cap Merge Gate's web related-test selection covers the rest. */
const MAX_CHANGED_WEB_TESTS = 25;

/**
 * Test suites no lane discovers. vitest projects collect only
 * test/, src/web-ui/ and desktop/; the *.test.mjs node:test selection
 * covers scripts/, tests/ and test/; mac-python.yml's unittest
 * discover starts inside contrib/mac/tests/; and no lane runs the
 * Python unittests under test/ itself (.test.ts/.test.mjs are the only
 * collected extensions there) — so the suites below sat orphaned:
 * written and passing, run by nothing, locally or on the gate. A
 * contrib change got the contrib tsc verdict at best and no test ever
 * executed; fleet/tests/test_sync.py — the deploy plane's own
 * regression suite for sync.py and the real manifest — had no verdict
 * anywhere either (test_profile.py is the exception: the vitest
 * wrapper test/fleet-profile.test.ts already runs it). The test/-tree
 * Python suites are the same orphan class: test/pr-tree-triage.test.py
 * guards scripts/pr-tree-triage.py, test/test_mason_inbox_append.py
 * guards the mason-inbox-append sole writer, and test/mac/test_*.py
 * guard the host-session runtime/disk-cache/observation/tick modules,
 * launch_cost and the host-integration candidate dispatcher — two of
 * which had already drifted red (a stale lsof stub and a tick-lock
 * race) precisely because nothing ran them. The scripts/ python
 * unittests are the same orphan class at directory scale:
 * scripts/mac-bridge/test_*.py (the host queue, lease, failover,
 * pressure, recovery, snapshot and remote-queue bridge suites —
 * ~400 tests) and scripts/bridge/test_*.py had no verdict anywhere
 * either, and three of their cases had already drifted red (a
 * zombie-group EPERM escaping leader_failover's finally past the
 * lease release, an int()-floored runtime grant letting the worker's
 * own timeout mask the drain's deadline verdict, and a renew-window
 * race in the remote worker suite). Each
 * entry names the suite file verify-changed runs and the changed
 * paths that can break it — the suite file itself always counts as
 * an input, a deleted suite file selects nothing (there is no file
 * left to run), and a deleted input still selects it because the
 * suite is exactly the check that catches the breakage.
 * Every suite is hermetic — temp HOMEs, stubbed gh/git, fixture
 * payloads — except contrib/mac/sandbox/test-sb17-osa.sh, which stays
 * out on purpose: it is a live-environment Seatbelt acceptance probe
 * that needs the installed ~/.ashlr-runs profiles and sandbox-exec, a
 * host check rather than a suite.
 *
 * `exe` is the interpreter: 'node' resolves to process.execPath, 'bash'
 * and 'python3' spawn by name. `args` is the argv after it — node
 * suites pass their flags first, matching each suite's documented
 * invocation. `timeout` is seconds; the bounds only catch a hang —
 * the slowest suite today is the router shell suite at ~1 min.
 * `requiresTsx` marks the one suite whose runner needs the tsx loader
 * installed.
 */
const ORPHANED_TEST_SUITES = Object.freeze([
  {
    id: 'contrib-router-supervisor',
    name: 'contrib router supervisor tests',
    file: 'contrib/router/supervisor.test.ts',
    exe: 'node',
    args: ['--import', 'tsx', '--test', 'contrib/router/supervisor.test.ts'],
    timeout: 300,
    requiresTsx: true,
    // SUPERVISOR.md's documented invocation; the suite imports the
    // top-level *.ts program files — the router's documented
    // non-recursive boundary — and spawns review-worker.ts through
    // process.ts.
    inputs: [/^contrib\/router\/[^/]+\.ts$/],
  },
  {
    id: 'contrib-router-shell',
    name: 'contrib router shell tests',
    file: 'contrib/router/test/router.test.sh',
    exe: 'bash',
    args: ['contrib/router/test/router.test.sh'],
    timeout: 300,
    // Everything under contrib/router/ the bash suite exercises:
    // ashlr-router, lib/*, omlx-mac.sh, install.sh, uninstall.sh,
    // queue-writer.mjs, config.example.json, the plist templates and
    // test/ itself. Top-level .ts files stay out — the suite never
    // loads them.
    inputs: [/^contrib\/router\/(?![^/]+\.ts$)/],
  },
  {
    id: 'contrib-mac-bridge',
    name: 'contrib mac bridge tests',
    file: 'contrib/mac/bridge.test.mjs',
    exe: 'node',
    args: ['--test', 'contrib/mac/bridge.test.mjs'],
    timeout: 300,
    inputs: [/^contrib\/mac\/(?:bridge\.test\.mjs|pr-create\.sh|worktree-add\.sh)$/],
  },
  {
    id: 'contrib-mac-fable-metadata',
    name: 'contrib mac fable metadata tests',
    file: 'contrib/mac/test_fable_metadata.py',
    exe: 'python3',
    args: ['-B', 'contrib/mac/test_fable_metadata.py'],
    timeout: 120,
    // The suite AST-reads dispatchd.py's metric writer.
    inputs: [/^contrib\/mac\/(?:dispatchd\.py|test_fable_metadata\.py)$/],
  },
  {
    id: 'contrib-mac-code-mode',
    name: 'contrib mac code mode replayer tests',
    file: 'contrib/mac/test_code_mode.py',
    exe: 'python3',
    args: ['-B', 'contrib/mac/test_code_mode.py'],
    timeout: 120,
    inputs: [/^contrib\/mac\/(?:code_mode\.py|test_code_mode\.py)$/, /^contrib\/mac\/tests\/fixtures\/codemode\//],
  },
  {
    id: 'contrib-mac-launch-precheck',
    name: 'contrib mac launch precheck tests',
    file: 'contrib/mac/test_launch_precheck.py',
    exe: 'python3',
    args: ['-B', 'contrib/mac/test_launch_precheck.py'],
    timeout: 120,
    inputs: [
      /^contrib\/mac\/(?:launch_precheck\.py|test_launch_precheck\.py)$/,
      // The suite puts tests/fixtures/restock-authority first on PATH
      // for its phm stub.
      /^contrib\/mac\/tests\/fixtures\/restock-authority\//,
    ],
  },
  {
    id: 'contrib-mac-branch-gardener',
    name: 'contrib mac branch gardener tests',
    file: 'contrib/mac/test-branch-gardener.py',
    exe: 'python3',
    args: ['-B', 'contrib/mac/test-branch-gardener.py'],
    timeout: 120,
    inputs: [
      /^contrib\/mac\/(?:branch-gardener\.py|test-branch-gardener\.py|com\.ashlr\.branch-gardener\.plist\.in)$/,
    ],
  },
  {
    id: 'contrib-mac-wt-prune',
    name: 'contrib mac worktree prune tests',
    file: 'contrib/mac/test-wt-prune.py',
    exe: 'python3',
    args: ['-B', 'contrib/mac/test-wt-prune.py'],
    timeout: 120,
    inputs: [/^contrib\/mac\/(?:wt-prune\.py|wt-prune\.sh|test-wt-prune\.py|test-wt-prune\.sh)$/],
  },
  {
    id: 'contrib-mac-release-guards',
    name: 'contrib mac release autorun guard tests',
    file: 'contrib/mac/tests/test_guards.sh',
    exe: 'bash',
    args: ['contrib/mac/tests/test_guards.sh'],
    timeout: 120,
    inputs: [
      /^contrib\/mac\/(?:release-autorun\.sh|tests\/test_guards\.sh|tests\/fixtures\/release-autorun-audit-tag-1\.sh)$/,
    ],
  },
  {
    id: 'contrib-cruise',
    name: 'contrib cruise tests',
    file: 'contrib/cruise/tests/test_cruise.py',
    exe: 'python3',
    args: ['-B', 'contrib/cruise/tests/test_cruise.py'],
    timeout: 120,
    inputs: [/^contrib\/cruise\//],
  },
  {
    id: 'fleet-sync',
    name: 'fleet sync tests',
    file: 'fleet/tests/test_sync.py',
    exe: 'python3',
    args: ['-B', 'fleet/tests/test_sync.py'],
    timeout: 120,
    // The suite subprocesses fleet/sync.py against scratch manifests,
    // then validates the real fleet/manifest.json: every src exists,
    // managed .py local imports keep managed siblings, install.sh's
    // FILES list stays a subset of the managed set and the pinned
    // class assignments hold. Every manifest src today is a
    // contrib/mac machinery file, so the contrib/mac namespace —
    // minus the subtrees that hold no bin sources (the unittest
    // lane's own tests/, the Seatbelt sandbox profiles, the TS
    // memguard satellite, the staged/ and staged-pin/ workspaces) —
    // is the honest input surface. A manifest src added under an
    // excluded subtree, or outside contrib/mac entirely, is still
    // caught by the manifest.json input on the edit that adds it;
    // a later deletion of that file alone is the accepted edge.
    inputs: [
      /^fleet\/(?:sync\.py|manifest\.json|tests\/test_sync\.py)$/,
      /^contrib\/mac\/(?!tests\/|sandbox\/|memguard\/|staged\/|staged-pin\/)/,
    ],
  },
  {
    id: 'test-pr-tree-triage',
    name: 'pr tree triage tests',
    file: 'test/pr-tree-triage.test.py',
    exe: 'python3',
    args: ['-B', 'test/pr-tree-triage.test.py'],
    timeout: 120,
    // The suite drives scripts/pr-tree-triage.py through real git
    // fixtures in a temp dir — offline three-way merge evidence by
    // exact head (docs/PR-TRIAGE.md).
    inputs: [/^scripts\/pr-tree-triage\.py$/, /^test\/pr-tree-triage\.test\.py$/],
  },
  {
    id: 'test-mason-inbox-append',
    name: 'mason inbox append tests',
    file: 'test/test_mason_inbox_append.py',
    exe: 'python3',
    args: ['-B', 'test/test_mason_inbox_append.py'],
    timeout: 120,
    // The suite copies contrib/mac/mason-inbox-append and the pinned
    // approved-scrubber fixture into a temp HOME and drives the sole
    // writer through synthetic receipts — never the installed writer
    // or a live inbox.
    inputs: [
      /^contrib\/mac\/mason-inbox-append$/,
      /^test\/fixtures\/leader-inbox\/approved-scrubber\.pl$/,
      /^test\/test_mason_inbox_append\.py$/,
    ],
  },
  {
    id: 'test-mac-host-session-observation',
    name: 'host session observation tests',
    file: 'test/mac/test_host_session_observation.py',
    exe: 'python3',
    args: ['-B', 'test/mac/test_host_session_observation.py'],
    timeout: 120,
    inputs: [
      /^contrib\/mac\/host_session_observation\.py$/,
      /^test\/mac\/test_host_session_observation\.py$/,
    ],
  },
  {
    id: 'test-mac-host-session-runtime-security',
    name: 'host session runtime security tests',
    file: 'test/mac/test_host_session_runtime_security.py',
    exe: 'python3',
    args: ['-B', 'test/mac/test_host_session_runtime_security.py'],
    timeout: 120,
    // host_session_runtime imports host_session_observation, so an
    // observation change can break this suite's custody checks.
    inputs: [
      /^contrib\/mac\/(?:host_session_runtime|host_session_observation)\.py$/,
      /^test\/mac\/test_host_session_runtime_security\.py$/,
    ],
  },
  {
    id: 'test-mac-host-session-disk-cache',
    name: 'host session disk cache tests',
    file: 'test/mac/test_host_session_disk_cache.py',
    exe: 'python3',
    args: ['-B', 'test/mac/test_host_session_disk_cache.py'],
    timeout: 120,
    // The suite loads host_session_disk_cache directly and imports
    // host_session_runtime (which itself imports host_session_observation).
    inputs: [
      /^contrib\/mac\/(?:host_session_disk_cache|host_session_runtime|host_session_observation)\.py$/,
      /^test\/mac\/test_host_session_disk_cache\.py$/,
    ],
  },
  {
    id: 'test-mac-host-session-claim-lifecycle',
    name: 'host session claim lifecycle tests',
    file: 'test/mac/test_host_session_claim_lifecycle.py',
    exe: 'python3',
    args: ['-B', 'test/mac/test_host_session_claim_lifecycle.py'],
    timeout: 120,
    // The suite drives host_session_runtime and host_session_tick; the
    // tick imports runtime and disk_cache, and runtime imports
    // observation — the whole closure is an input.
    inputs: [
      /^contrib\/mac\/(?:host_session_runtime|host_session_tick|host_session_disk_cache|host_session_observation)\.py$/,
      /^test\/mac\/test_host_session_claim_lifecycle\.py$/,
    ],
  },
  {
    id: 'test-mac-launch-cost',
    name: 'launch cost tests',
    file: 'test/mac/test_launch_cost.py',
    exe: 'python3',
    args: ['-B', 'test/mac/test_launch_cost.py'],
    timeout: 120,
    // launch_cost imports host_session_runtime, which imports
    // host_session_observation.
    inputs: [
      /^contrib\/mac\/(?:launch_cost|host_session_runtime|host_session_observation)\.py$/,
      /^test\/mac\/test_launch_cost\.py$/,
    ],
  },
  {
    id: 'test-mac-native-pressure-dispatch-blocks',
    name: 'native pressure dispatch block tests',
    file: 'test/mac/test_native_pressure_dispatch_blocks.py',
    exe: 'python3',
    args: ['-B', 'test/mac/test_native_pressure_dispatch_blocks.py'],
    timeout: 120,
    // The suite AST-execs host_pressure_admission and reads
    // host-integration's candidate dispatcher and launcher; the launcher
    // branch runs under host_session_observation's _bounded.
    inputs: [
      /^contrib\/mac\/(?:host_pressure_admission|host_session_observation)\.py$/,
      /^contrib\/mac\/host-integration\/(?:dispatchd\.candidate\.py|launch\.candidate\.sh)$/,
      /^test\/mac\/test_native_pressure_dispatch_blocks\.py$/,
    ],
  },
  {
    id: 'test-mac-native-pressure-full-dispatch',
    name: 'native pressure full dispatch tests',
    file: 'test/mac/test_native_pressure_full_dispatch.py',
    exe: 'python3',
    args: ['-B', 'test/mac/test_native_pressure_full_dispatch.py'],
    timeout: 120,
    // The suite runs whole candidate-dispatcher ticks hermetically: it
    // copies all five host-session modules into a scratch bin (the tick
    // shim imports runtime and tick — runtime pulls observation,
    // tick pulls disk_cache), pressure_admission imports observation,
    // and the candidate dispatcher imports observation too.
    inputs: [
      /^contrib\/mac\/(?:host_pressure_admission|host_session_observation|host_session_runtime|host_session_disk_cache|host_session_tick)\.py$/,
      /^contrib\/mac\/host-integration\/(?:dispatchd\.candidate\.py|launch\.candidate\.sh)$/,
      /^test\/mac\/test_native_pressure_full_dispatch\.py$/,
    ],
  },
  {
    id: 'scripts-mac-bridge',
    name: 'mac bridge python tests',
    // unittest discover is the suite: every test_*.py under
    // scripts/mac-bridge is collected, so the directory — not one file —
    // is the deletion sentinel (a changed path never equals it, keeping
    // the dropped-suite guard inert for a multi-file suite).
    file: 'scripts/mac-bridge',
    exe: 'python3',
    args: ['-B', '-m', 'unittest', 'discover', '-s', 'scripts/mac-bridge', '-p', 'test_*.py'],
    timeout: 300,
    // Every path in the directory is an input: the suites import their
    // sibling modules by bare name, so a module, helper, fixture or doc
    // change can move a verdict.
    inputs: [/^scripts\/mac-bridge\//],
  },
  {
    id: 'scripts-bridge',
    name: 'scripts bridge python tests',
    file: 'scripts/bridge',
    exe: 'python3',
    args: ['-B', '-m', 'unittest', 'discover', '-s', 'scripts/bridge', '-p', 'test_*.py'],
    timeout: 180,
    inputs: [/^scripts\/bridge\//],
  },
]);

/**
 * scripts/check-verse-sync-io.mjs scans every *-api.ts under
 * src/core/verse/ plus its own regexes and allow rules, so only a route
 * file or the checker itself can move its verdict.
 */
const VERSE_ROUTE_FILE = /^src\/core\/verse\/.*-api\.ts$/;
const VERSE_SYNC_IO_CHECKER = 'scripts/check-verse-sync-io.mjs';

/**
 * The Merge Gate "Check generated files" job regenerates docs/llms.txt from
 * the docs page tree and verifies bin/ashlr's sha256 is still listed in the
 * canonical launcher digest manifest, then fails on any drift. verify-changed
 * runs the same read-only --check modes when a diff can stale either output,
 * so the verdict lands locally instead of as a red gate step. The index
 * inputs are every docs markdown page (docs/internal pages are excluded from
 * the index but still trigger the cheap check), the index source block, the
 * committed index itself, and the generator plus its page model. The digest
 * inputs are the launcher bytes, the manifest and the checker.
 */
const LLMS_INDEX_INPUT = /^docs\/(?:.*\.md|llms-source\.txt|llms\.txt)$/;
const LLMS_INDEX_GENERATOR = 'scripts/generate-docs-llms.mjs';
const LLMS_INDEX_PAGE_MODEL = 'scripts/lib/docs-pages.mjs';
const LAUNCHER_DIGEST_INPUTS = new Set([
  'bin/ashlr',
  'scripts/canonical-launcher-digests.json',
  'scripts/canonical-launcher-digests.mjs',
]);

/**
 * `node scripts/docs-sync.mjs --check --local` is the read-only drift
 * verdict for the committed generated surfaces docs-sync's
 * LOCAL_SURFACES owns: markdown-freshness (the fresh: blocks in
 * README.md, CHANGELOG.md and every docs/examples Markdown page),
 * site-freshness (the fresh: blocks in site/index.html and
 * site/ecosystem.html plus validation of every command line they show
 * against the real dispatch switch, completion verb tables, .mcp.json
 * servers, package.json facts and every --flag spelling under src/),
 * codemap (the src/ and src/core/ directory inventory inside
 * docs/CODEMAP.md), docs-llms (docs/llms.txt — the same output the
 * llmsIndexCheck above verifies through generate-docs-llms.mjs) and
 * config-reference (docs/CONFIG-REFERENCE.md from schema/config.schema.json)
 * and site-llms (site/llms.txt and site/llms-full.txt from the site tree
 * and package.json). Until now verify-changed covered only the
 * docs-llms surface: a diff that staled any of the other four — a
 * renamed or removed src flag a site page still shows, a new src or
 * src/core directory CODEMAP.md does not list, a package.json
 * version/bin/engines change the freshness blocks did not pick up, a
 * new site page llms-full.txt misses, a hand-edited generated file —
 * passed green locally and surfaced only where test/docs-sync.test.ts
 * runs, a suite selection reaches for a fraction of those inputs. The
 * check is one in-process pass over committed files (~1s, no network,
 * no subprocess — --local skips the slow cli-docs/cli-reference
 * generators, which keep their own drift suites), so the trigger
 * mirrors the union of surface inputs: the manifests and root docs the
 * freshness facts read, the docs/examples/site/src trees the
 * generators scan, and the generator scripts themselves. Deletions
 * count: removing a site page, a src directory or a freshness input
 * stales the output the same way an edit does.
 */
const DOCS_SYNC_GENERATOR = 'scripts/docs-sync.mjs';
const DOCS_SYNC_GENERATOR_FILES = new Set([
  DOCS_SYNC_GENERATOR,
  'scripts/site-freshness.mjs',
  'scripts/codemap.mjs',
  'scripts/generate-site-llms.mjs',
  'scripts/lib/docs-pages.mjs',
  'scripts/lib/config-reference.mjs',
]);
const DOCS_SYNC_INPUT_FILES = new Set([
  'package.json',
  'CHANGELOG.md',
  'README.md',
  '.mcp.json',
  'schema/config.schema.json',
]);
const affectsDocsSync = (path) =>
  path.startsWith('docs/') ||
  path.startsWith('examples/') ||
  path.startsWith('site/') ||
  path.startsWith('src/') ||
  path.startsWith('scripts/freshness/') ||
  DOCS_SYNC_GENERATOR_FILES.has(path) ||
  DOCS_SYNC_INPUT_FILES.has(path);

/**
 * capabilities/generated/ is deterministic codegen output: `phm caps
 * generate` renders every registered surface/model pair's adapter configs
 * from capabilities/registry.v1.json through src/core/caps/ (generate,
 * registry validation, schema, output writer, service). The committed tree
 * is held honest by test/caps-registry.test.ts's freshness cases, which
 * otherwise run only inside the backend suite — a diff that stales the
 * output (a registry edit, a generator change, a hand-edited adapter) used
 * to pass verify-changed green and fail later in CI. The same suite now
 * runs here when a generator input or the committed output changes, so an
 * outside agent gets the drift verdict inside the same minutes-level pass
 * instead of a queued-suite round trip. The trigger names the registry,
 * the whole caps module tree (dispatch.ts over-selects harmlessly), the
 * source imports outside that tree the generator's validation reads —
 * connectors/profile's assertMetadata, run/engine-registry's
 * BUILTIN_ENGINE_REGISTRY and run/model-catalog's KNOWN_MODELS — and every
 * file under capabilities/generated/ so a hand edit fails too. Deletions
 * count: removing the registry or a generator file stales the output the
 * same way an edit does.
 */
const CAPS_GENERATED_PREFIX = 'capabilities/generated/';
const CAPS_GENERATOR_PREFIX = 'src/core/caps/';
const CAPS_GENERATOR_INPUTS = new Set([
  'capabilities/registry.v1.json',
  'src/core/connectors/profile.ts',
  'src/core/run/engine-registry.ts',
  'src/core/run/model-catalog.ts',
]);
const CAPS_FRESHNESS_SUITE = 'test/caps-registry.test.ts';

/**
 * `npm run build` opens with `check:version`
 * (`node scripts/sync-candidate-version.mjs --check`), which re-derives
 * the candidate version from package.json and fails when any of the
 * eleven tracked metadata files drifted: package.json,
 * package-lock.json, desktop/package.json, the Tauri and Cargo
 * manifests and locks, server.json, and the three docs that carry the
 * "targets version" line. A version bump that reached only some files
 * prints a compact drift JSON and exits 1, so every CI build job goes
 * red while no vitest, typecheck or lint line names it — the
 * `(version-sync)` failure shape src/core/fleet/ci-baseline.ts parses.
 * verify-changed runs the same read-only --check when a diff can stale
 * the sync: any tracked input, or the checker itself (a checker edit
 * can change the verdict on an identical tree). Deletions count:
 * removing a metadata file fails the check exactly as it fails the
 * build. The input list mirrors the script's `files` array — keep the
 * two in step, as ci-baseline.ts's VERSION_SYNC_INPUTS does.
 */
const VERSION_SYNC_FILE = 'scripts/sync-candidate-version.mjs';
const VERSION_SYNC_INPUTS = new Set([
  'package.json', 'package-lock.json', 'desktop/package.json',
  'desktop/src-tauri/tauri.conf.json', 'desktop/src-tauri/Cargo.toml',
  'desktop/src-tauri/Cargo.lock', 'server.json',
  'desktop/README.md', 'README.md', 'docs/QUICKSTART.md',
]);

/**
 * test/doc-facts.test.ts holds the agent-facing docs to the real CLI:
 * every `phm`/`ashlr` invocation, verb and `--flag` a listed doc or site
 * page shows must exist — commands and verbs come from
 * src/cli/completions and every flag spelling is scanned across all of
 * src/ — and the companion server list must match .mcp.json while
 * documented `npm run` scripts must exist in package.json. Merge Gate's
 * docs-mode selection picks the suite up when a listed doc changes (the
 * suite names each doc path literally, so the doc-reader grep finds it)
 * and the related-test graph selects it for src/cli/completions edits,
 * but a flag whose last src/ spelling an unrelated edit removes stales a
 * documented fact that no fast check names — verify-changed's docs pass
 * ran check:docs, never this suite, so the drift surfaced only on the
 * scheduled master run. The trigger therefore mirrors the suite's inputs:
 * the doc pages (root and docs/ markdown, docs text sources, the site
 * pages and site README — asset trees stay out), the two manifests, the
 * suite itself, and every .ts/.tsx/.mjs/.js under src/ the flag scan
 * reads. Deletions count: removing a listed doc or the last spelling of
 * a documented flag fails the suite the same way an edit does.
 */
const DOC_FACTS_SUITE = 'test/doc-facts.test.ts';
const DOC_FACTS_SRC_FILE = /^src\/.*\.(?:ts|tsx|mjs|js)$/;
const affectsDocFacts = (path) =>
  (path.startsWith('docs/') && /\.(?:md|txt)$/i.test(path)) ||
  (path.startsWith('site/') && (HTML_FILE.test(path) || DOC_MARKDOWN.test(path))) ||
  (!path.includes('/') && DOC_MARKDOWN.test(path)) ||
  path === '.mcp.json' ||
  path === 'package.json' ||
  path === DOC_FACTS_SUITE ||
  DOC_FACTS_SRC_FILE.test(path);

/**
 * tools/custody is a SwiftPM package — the Secure Enclave custody helper
 * whose every signing/grant rule lives in CustodyCore and whose contract
 * tests CustodyCoreTests compiles. Its only hosted check, custody.yml,
 * deliberately never runs per-PR (it fires on master pushes and a weekly
 * cron), so until the package compile check below a custody diff got
 * `swiftc -parse` alone: syntax, no typecheck, and the contract tests
 * never even compiled. The inputs are the manifest plus the Sources/ and
 * Tests/ trees; deletions count because removing a source or test file
 * is exactly what the compile catches. Package.swift itself is also a
 * .swift file, so it still gets the per-file parse check on top.
 */
const CUSTODY_PACKAGE_INPUT = /^tools\/custody\/(?:Package\.swift|(?:Sources|Tests)\/)/;

/**
 * The suite a vitest snapshot module belongs to, by the default
 * `<dir>/__snapshots__/<suite file>.snap` layout vitest writes (no
 * snapshotResolver is configured). Returns null for snaps outside the
 * convention — a custom resolver's output or a stray file — which stay
 * syntax-check-only.
 */
function snapSuitePath(snapPath) {
  const match = /^(.*)\/__snapshots__\/(.+)\.snap$/i.exec(snapPath);
  return match === null ? null : `${match[1]}/${match[2]}`;
}

/**
 * The on-disk verdict for snap-resolved suite candidates. Selection is
 * pure path math and `existing` only ever holds changed paths, so a snap
 * naming a since-deleted suite still resolves — the run sites keep only
 * candidates with a real file, the same statSync/isFile check `existing`
 * applies to changed paths (ENOENT/ENOTDIR drop, anything else throws).
 */
export function snapSuitesOnDisk(root, paths) {
  return paths.filter((path) => {
    try {
      return statSync(resolve(root, path)).isFile();
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
      throw error;
    }
  });
}

/** Pure selection: keep deleted paths for the web decision, but never lint them. */
export function selectChangedFiles(changedPaths, existingPaths) {
  const changed = [...new Set(changedPaths)].filter(Boolean).sort();
  const existing = new Set(existingPaths);
  // Colocated backend suites — src/**/*.test.{ts,tsx} outside the web-ui and
  // raycast carve-outs — run only through a test/ file that imports them
  // (the registration-shim convention), so a change to one selects both the
  // lane guard that verifies registration and, below, the registrar suites
  // that give it a local test verdict. Deletions stay in the list: removing
  // a suite can leave a dangling registrar import the run must surface.
  const colocatedBackend = colocatedBackendTestFiles(changed);
  const snapFiles = changed.filter((path) => existing.has(path) && /\.snap$/i.test(path));
  // A snapshot module's script parse is its only grammar verdict, but the
  // __snapshots__ layout names the suite that owns it — so a changed snap
  // also selects that suite for the same changed-suite run a touched
  // .test.ts gets. Without it a hand-edited or merge-drifted snapshot that
  // still parses ships silently until the next full lane run. Selection is
  // pure path math — `existing` only ever holds changed paths, so the
  // owning suite's on-disk verdict is deferred to snapSuitesOnDisk at the
  // run sites, which drops snaps whose suite is gone; the lane-glob split
  // below and the run sites' Set dedupe cover the rest.
  const snapSuites = [...new Set(snapFiles.map(snapSuitePath).filter((path) => path !== null))];
  return {
    lintFiles: changed.filter((path) => existing.has(path) && /\.(?:[cm]?js|[cm]?ts|tsx|jsx)$/.test(path)),
    pythonFiles: changed.filter((path) => existing.has(path) && /\.py$/.test(path)),
    shellFiles: changed.filter((path) => existing.has(path) && /\.sh$/.test(path)),
    perlFiles: changed.filter((path) => existing.has(path) && /\.pl$/i.test(path)),
    powershellFiles: changed.filter((path) => existing.has(path) && POWERSHELL_FILE.test(path)),
    batsFiles: changed.filter((path) => existing.has(path) && BATS_FILE.test(path) && !path.startsWith('test/fixtures/')),
    jsonFiles: changed.filter((path) => existing.has(path) && (/\.(?:json|webmanifest)$/.test(path) || TSBUILDINFO_FILE.test(path))),
    jsonlFiles: changed.filter((path) => existing.has(path) && /\.jsonl$/.test(path)),
    encodingFiles: changed.filter((path) => existing.has(path) && /\.(?:b64|hex)$/i.test(path)),
    xmlFiles: changed.filter((path) => existing.has(path) && /\.(?:xml|plist(?:\.in)?|svg)$/.test(path)),
    webTypecheck: changed.some((path) => path.startsWith('src/web-ui/')),
    authorityDrift: changed.some(affectsAuthorityDrift),
    fleetRegistry: changed.some((path) => /^src\/cli\/fleet-[^/]*\.ts$/.test(path)),
    docsCheck: changed.some((path) => DOC_MARKDOWN.test(path) || !existing.has(path)),
    quarantineCheck: changed.some((path) => QUARANTINE_TEST_FILE.test(path) || path === QUARANTINE_LEDGER),
    rustFiles: changed.filter((path) => existing.has(path) && /\.rs$/.test(path)),
    swiftFiles: changed.filter((path) => existing.has(path) && /\.swift$/.test(path)),
    yamlFiles: changed.filter((path) => existing.has(path) && /\.(?:ya?ml|cff)$/.test(path)),
    workflowRunFiles: changed.filter((path) => existing.has(path) && WORKFLOW_RUN_FILE.test(path)),
    tomlFiles: changed.filter((path) => existing.has(path) && (/\.toml$/.test(path) || CARGO_LOCK_FILE.test(path))),
    cssFiles: changed.filter((path) => existing.has(path) && /\.css$/i.test(path)),
    snapFiles,
    // The owning suites snapSuites resolved to, split by the same lane
    // globs the changed-suite filters use — merged into the changed
    // unit/web runs below.
    snapUnitFiles: snapSuites.filter((path) => UNIT_TEST_FILE.test(path) && !NON_UNIT_TEST_FILES.has(path)),
    snapWebFiles: snapSuites.filter((path) => WEB_TEST_FILE.test(path)),
    patchFiles: changed.filter((path) => existing.has(path) && /\.(?:patch|diff)$/i.test(path)),
    htmlFiles: changed.filter((path) => existing.has(path) && HTML_FILE.test(path) && !path.startsWith('test/fixtures/')),
    seatbeltFiles: changed.filter((path) => existing.has(path) && /\.sb$/i.test(path)),
    mdcFiles: changed.filter((path) => existing.has(path) && /\.mdc$/i.test(path)),
    binaryFiles: changed.filter((path) => existing.has(path) && BINARY_ASSET_FILE.test(path) && !path.startsWith('test/fixtures/')),
    sumsFiles: changed.filter((path) => existing.has(path) && SHA256SUMS_FILE.test(path)),
    detachedScriptFiles: changed.filter((path) => existing.has(path) && DETACHED_SCRIPT_TREE.test(path) && DETACHED_SCRIPT_FILE.test(path)),
    // Dotted JS-family files join the node bucket below — see JS_FILE.
    // Deletions carry no file to parse and stay out, same as every
    // per-file list.
    jsFiles: changed.filter((path) =>
      existing.has(path) && JS_FILE.test(path) &&
      !DETACHED_SCRIPT_TREE.test(path) && !JS_SYNTAX_EXEMPT_TREE.test(path)),
    // The custody package's compile-check inputs — see
    // CUSTODY_PACKAGE_INPUT. Unlike the per-file lists above this keeps
    // deleted paths: removing a Sources/ or Tests/ file is exactly what
    // the package build catches.
    custodyPackageFiles: changed.filter((path) => CUSTODY_PACKAGE_INPUT.test(path)),
    contribTypecheck: changed.some((path) =>
      (path.startsWith(`${CONTRIB_DIR}/`) && TS_FAMILY_FILE.test(path)) ||
      path === ROUTER_SRC_BOUNDARY || SHARED_MANIFEST_FILE.test(path)),
    scriptsTypecheck: changed.some((path) =>
      (path.startsWith(`${SCRIPTS_DIR}/`) && TS_FAMILY_FILE.test(path)) ||
      SHARED_MANIFEST_FILE.test(path) || BACKEND_SRC_FILE.test(path)),
    // The backend suites are the last authored TypeScript surface no
    // check type-checked: ~6 000 .ts-family files under test/ sit outside
    // every tsconfig project, ESLint lints but cannot type-check, and
    // vitest transpiles without checking — so a type error in a test
    // ships silently until it changes runtime behavior. The whole tree
    // is too large for one file-list verdict inside the per-run budget,
    // so the check is file-scoped like the lane lints: the changed
    // .ts-family files themselves are the tsc roots and only diagnostics
    // located in them fail the run; pre-existing errors in unchanged
    // files they import print as a WARN count. Deletions carry no file
    // to check and stay out.
    testTypecheckFiles: changed.filter((path) =>
      existing.has(path) && path.startsWith('test/') && TS_FAMILY_FILE.test(path)),
    // The vitest `unit` lane's own changed suites — `.test.ts` files
    // under `test/` minus the real-I/O and serial-CPU members — are the
    // only changed test files verify-changed can execute itself: they
    // are fast, hermetic and deterministic, so a local verdict is cheap.
    // Every other suite stays with the lanes that own it (real-I/O and
    // serial-CPU with Merge Gate's sharded gate; `.test.tsx`/`.test.mts`
    // outside the unit include; `test/contracts/` `.test.mjs` with the
    // node:test contract lane). Deletions carry no file to run.
    changedUnitTestFiles: changed.filter((path) =>
      existing.has(path) && UNIT_TEST_FILE.test(path) && !NON_UNIT_TEST_FILES.has(path)),
    // The web lane's own changed suites — `.test.{ts,tsx}` under
    // `src/web-ui/` and `desktop/` — are the same kind of fast, hermetic
    // changed-suite verdict the unit step gives `test/`: vitest.config.web.ts
    // runs them under jsdom through the same test-ci wrapper with
    // `--config`. Deletions carry no file to run.
    changedWebTestFiles: changed.filter((path) =>
      existing.has(path) && WEB_TEST_FILE.test(path)),
    // The colocated backend suites themselves — see colocatedBackend above.
    // Kept unfiltered by existence so a deleted suite still resolves its
    // registrars (the dangling import is exactly what the run should catch).
    colocatedBackendSuites: colocatedBackend,
    // The orphaned suites — see ORPHANED_TEST_SUITES. A suite is
    // selected when a changed path matches one of its inputs; deleting
    // the suite file itself selects nothing (there is no file left to
    // run), while a deleted input still selects it because the suite is
    // exactly the check that catches the breakage.
    orphanSuites: ORPHANED_TEST_SUITES.filter((suite) => {
      if (changed.includes(suite.file) && !existing.has(suite.file)) return false;
      return changed.some((path) => suite.inputs.some((pattern) => pattern.test(path)));
    }),
    // examples/ (minus the self-toolchained universe-site subtree) and
    // benchmarks/ are the remaining authored TypeScript no check
    // type-checked: ESLint lints changed files but cannot type-check,
    // no vitest lane covers them, and tsx transpiles without checking.
    // The whole set is small but its members import the backend src/
    // closure, so — like test/ — the check is file-scoped: the changed
    // .ts-family files are the tsc roots and only diagnostics located
    // in them fail the run; pre-existing errors in unchanged files they
    // import print as a WARN count. Deletions carry no file to check
    // and stay out.
    examplesTypecheckFiles: changed.filter((path) =>
      existing.has(path) && TS_FAMILY_FILE.test(path) &&
      ((path.startsWith(`${EXAMPLES_DIR}/`) && !path.startsWith(EXAMPLES_OWNED_SUBTREE)) ||
       path.startsWith(`${BENCHMARKS_DIR}/`))),
    // The .ts-family files at the repository root — the vitest and
    // vite configs that drive every lane — are the last authored
    // TypeScript no check type-checked: every tsconfig project is
    // rooted at a subdirectory (src/, src/web-ui/, desktop/), the
    // tree-scoped selections above all require a directory prefix,
    // ESLint lints changed files but cannot type-check, and vitest
    // transpiles its configs without checking — so a type error in a
    // lane's own config ships silently until the lane runs. The set
    // is tiny but its members import the test/ helpers and package
    // types, so the check is file-scoped like test/'s: the changed
    // files are the tsc roots and only diagnostics located in them
    // fail the run. Deletions carry no file to check and stay out.
    rootTypecheckFiles: changed.filter((path) =>
      existing.has(path) && TS_FAMILY_FILE.test(path) && !path.includes('/')),
    realioLaneCheck: changed.some((path) => REALIO_LANE_TEST_FILE.test(path) || REALIO_LANE_INPUTS.has(path)) || colocatedBackend.length > 0,
    verseSyncIoCheck: changed.some((path) => VERSE_ROUTE_FILE.test(path) || path === VERSE_SYNC_IO_CHECKER),
    llmsIndexCheck: changed.some((path) =>
      LLMS_INDEX_INPUT.test(path) || path === LLMS_INDEX_GENERATOR || path === LLMS_INDEX_PAGE_MODEL),
    docsSyncCheck: changed.some(affectsDocsSync),
    launcherDigestCheck: changed.some((path) => LAUNCHER_DIGEST_INPUTS.has(path)),
    capsGeneratedCheck: changed.some((path) =>
      path.startsWith(CAPS_GENERATED_PREFIX) ||
      path.startsWith(CAPS_GENERATOR_PREFIX) ||
      CAPS_GENERATOR_INPUTS.has(path)),
    versionSyncCheck: changed.some((path) => VERSION_SYNC_INPUTS.has(path) || path === VERSION_SYNC_FILE),
    // Either root manifest can stale the other's packages[''] mirror —
    // the same pair `npm ci` compares before it installs. Deletions
    // count: an absent manifest fails the install the same way.
    lockfileConsistencyCheck: changed.some((path) => SHARED_MANIFEST_FILE.test(path)),
    docFactsCheck: changed.some(affectsDocFacts),
  };
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Suites that read a changed file as text have no import edge, so the
 * changed-suite lists above cannot see them — the same blind spot
 * Merge Gate's fast gate closes inside scripts/gate.mjs: git grep finds
 * test files naming the changed path (full repo path, then a basename
 * that adds few enough readers to stay a reliable signal),
 * CORPUS_GUARDS adds the suites that walk a whole tree instead of
 * naming files (docs-repo-links over the docs markdown tree and the
 * top-level *.md files, docs-fleet-links, docs-panes, schemas/registry
 * and the verse/design web walkers), and scripts/gate-text-reads.json keeps
 * curated entries for readers neither finds. verify-changed ran
 * check:docs and the doc-facts suite on a docs diff but never these
 * suites, so a broken doc link or a stale pane/design map surfaced only
 * on the hosted gate. This selection reuses gate.mjs's own
 * discoverTextReads/corpusGuardTests/loadTextReads so the local verdict
 * picks the same suites Merge Gate's related selection does;
 * package.json and the lockfile stay out of the grep needles for the
 * same reason gate drops them — a version or script edit cannot change
 * what a test reads. The result splits by lane exactly like the
 * changed-suite lists: existing test/*.test.ts files minus the real-I/O
 * and serial-CPU members join the unit step, existing src/web-ui
 * .test.{ts,tsx} files join the web step, and anything else (a deleted
 * suite, a .test.mjs contract, a desktop-only shape) stays with Merge
 * Gate. Dist-bound suites — the ones importing the require-built-dist
 * helper, which Merge Gate's ci-fast-select detects with the same marker
 * and defers to the post-build lane — cannot pass here because
 * verify-changed never builds dist/, so they stay with Merge Gate too.
 * `grep`, `read`, `curated`, `exists` and `distBound` are injectable for
 * tests.
 */
export function selectTextReaderTests(changed, deps = {}) {
  const files = [...new Set(changed)].filter(Boolean).sort();
  const curated = deps.curated ?? loadTextReads();
  const discoverable = files.filter(
    (file) => !['package.json', 'package-lock.json'].includes(basename(file)),
  );
  const discovered = discoverTextReads(discoverable, { grep: deps.grep, read: deps.read });
  const textReads = { ...curated };
  for (const [file, tests] of Object.entries(discovered)) {
    textReads[file] = [...new Set([...(textReads[file] ?? []), ...tests])].sort();
  }
  const exists = deps.exists ?? ((path) => existsSync(resolve(repoRoot, path)));
  const distBound = deps.distBound ?? ((path) => {
    try {
      return /require-built-dist/.test(readFileSync(resolve(repoRoot, path), 'utf8'));
    } catch {
      // needsDist's sparse-checkout fallback treats an unreadable test as
      // dist-bound: it stays out of the local run for Merge Gate.
      return true;
    }
  });
  const candidates = new Set(corpusGuardTests(files));
  for (const file of files) {
    for (const test of textReads[file] ?? []) candidates.add(test);
  }
  const unit = [];
  const web = [];
  for (const file of [...candidates].sort()) {
    if (!exists(file) || distBound(file)) continue;
    if (UNIT_TEST_FILE.test(file) && !NON_UNIT_TEST_FILES.has(file)) unit.push(file);
    else if (WEB_TEST_FILE.test(file)) web.push(file);
  }
  return { unit, web };
}

/**
 * Merge Gate's related-test selection for the changed sources, minus the
 * dependency graph verify-changed does not build locally: ci-fast-select's
 * no-graph path — stem-name matches (`<stem>.test.ts` suites beside each
 * changed source's name) plus direct test-file importers found by git
 * grep, the same set preflight-fixer runs. Until this selection existed a
 * changed `src/`, `test/` helper or `desktop/` source got a typecheck but
 * no behavioral verdict locally — its suites ran only on the hosted
 * gate. The result keeps ci-fast-select's own lane split and deferrals:
 * real-I/O, serial-CPU and dist-bound suites stay in `deferred` for the
 * lanes that own them (verify-changed never builds `dist/`), the
 * `.github/tests` and repo `*.test.mjs` picks (`node`) stay with the
 * contract selections this script already runs, and only existing
 * unit-lane and web-lane vitest suites come back. The git-grep path
 * covers direct importers only — transitive reach and the smoke set stay
 * with Merge Gate — so the count is a floor, not the gate's full
 * closure. `select` and `exists` are injectable for tests; a selection
 * error propagates so the caller can warn and continue — the
 * changed-file checks stand on their own.
 */
export function selectRelatedImportTests(changed, deps = {}) {
  const paths = [...new Set(changed)].filter(Boolean);
  if (paths.length === 0) return { unit: [], web: [], deferred: 0 };
  const select = deps.select ?? ((paths) => selectRelated({ cwd: repoRoot, paths }));
  const selected = select(paths);
  const exists = deps.exists ?? ((path) => existsSync(resolve(repoRoot, path)));
  const unit = [];
  const web = [];
  for (const file of selected.tests ?? []) {
    if (UNIT_TEST_FILE.test(file) && !NON_UNIT_TEST_FILES.has(file) && exists(file)) unit.push(file);
  }
  for (const file of selected.web ?? []) {
    if (WEB_TEST_FILE.test(file) && exists(file)) web.push(file);
  }
  return { unit, web, deferred: (selected.deferred ?? []).length };
}

/**
 * Extensionless executables carry their language in the shebang, not the
 * filename, so the extension rules above never see them: `bin/ashlr` (node),
 * `contrib/mac/metrics-outcomes` (python3) and `contrib/router/ashlr-router`
 * (bash) all escaped every syntax check. Classify the interpreter from the
 * first line; `env` forwards its own options (`-S`, `VAR=value`) before the
 * real command. Only interpreters with a matching grammar step classify —
 * python, node, perl, the POSIX shells `bash -n` parses (sh/bash/dash), and
 * the TypeScript runners (tsx, ts-node[-esm], vite-node, bun, deno) whose
 * files the bundled typescript parser checks. zsh, ksh and friends return
 * null and stay unchecked, exactly as before.
 *
 * env options that take a separate argument (`-u NAME`, `-C DIR`,
 * `--unset NAME`, `--chdir DIR`, `--argv0 ARG`) consume the following token,
 * so without the skip the argument itself would be mistaken for the command
 * and a `#!/usr/bin/env -u FOO node` script would classify to nothing and
 * escape its syntax check. Attached forms (`-uFOO`, `--unset=FOO`) already
 * arrive as one `-` token; `-S`'s payload is the command line itself, so it
 * stays a plain option skip.
 *
 * Package-executor shebangs (`npx`, `bunx` — the `env -S npx tsx` pattern
 * the repo's own examples use) exec a package binary, not an interpreter:
 * the first positional token after the executor's own flags is the real
 * command, classified by the same table (`npx tsx` -> typescript,
 * `npx -y node` -> node, `npx cowsay` -> null). Executor options that take
 * a separate argument are skipped the same way env's are; `-c`/`--call`
 * turns the payload into a shell string whose command is unknowable from
 * the shebang, so it returns null rather than guessing. npm/pnpm/yarn exec
 * and dlx subcommands carry their own flag grammars and stay unclassified.
 */
const ENV_ARG_OPTIONS = new Set(['-u', '-C', '--unset', '--chdir', '--argv0']);

/** Runners whose scripts are TypeScript (or the JS subset the TS parser accepts). */
const TS_SCRIPT_RUNNERS = new Set(['tsx', 'ts-node', 'ts-node-esm', 'vite-node', 'bun', 'deno']);
/** Package executors whose first positional token is the command to classify. */
const PACKAGE_SCRIPT_RUNNERS = new Set(['npx', 'bunx']);
/** npx/bunx options consuming the following token; attached `-pfoo`/`--package=x` forms stay one `-` token. `-c`/`--call` bail earlier — the payload is a shell string, not a runnable name. */
const PACKAGE_RUNNER_ARG_OPTIONS = new Set([
  '-p', '--package', '--node-options', '--npm', '--registry', '--userconfig',
]);

/** Classify an interpreter basename to its grammar bucket, or null when no check covers it. */
function interpreterKind(base) {
  if (/^python(?:\d+(?:\.\d+)*)?$/.test(base)) return 'python';
  if (/^node(?:js)?(?:\d+(?:\.\d+)*)?$/.test(base)) return 'node';
  if (/^perl(?:\d+(?:\.\d+)*)?$/.test(base)) return 'perl';
  if (['sh', 'bash', 'dash'].includes(base)) return 'shell';
  if (TS_SCRIPT_RUNNERS.has(base)) return 'typescript';
  return null;
}

/** First positional token after a package executor's own options — its flags, `-c`/`--call` bail and `@version` specs handled. */
function packageRunnerCommand(tokens, index) {
  let i = index + 1;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token === '-c' || token === '--call') return null;
    if (token.startsWith('-')) {
      i += PACKAGE_RUNNER_ARG_OPTIONS.has(token) ? 2 : 1;
      continue;
    }
    break;
  }
  const command = tokens[i];
  if (command === undefined) return null;
  // A scoped spec's bin name lives in the package's manifest, not the spec —
  // `@scope/tsx` need not exec anything named tsx, so it stays unclassified.
  if (command.startsWith('@')) return null;
  // `tsx@4` names the same runner as `tsx`.
  const base = (command.split('/').pop() ?? '').replace(/@[^@/]+$/, '');
  return base === '' ? null : base;
}

export function shebangInterpreter(firstLine) {
  if (typeof firstLine !== 'string' || !firstLine.startsWith('#!')) return null;
  const tokens = firstLine.slice(2).trim().split(/\s+/).filter(Boolean);
  let index = 0;
  let command = tokens[index] ?? '';
  if (/(^|\/)env$/.test(command)) {
    index += 1;
    while (index < tokens.length) {
      const token = tokens[index];
      if (token.startsWith('-')) {
        index += ENV_ARG_OPTIONS.has(token) ? 2 : 1;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) { index += 1; continue; }
      break;
    }
    command = tokens[index] ?? '';
  }
  const base = command.split('/').pop() ?? '';
  const kind = interpreterKind(base);
  if (kind !== null) return kind;
  if (PACKAGE_SCRIPT_RUNNERS.has(base)) {
    const runner = packageRunnerCommand(tokens, index);
    return runner === null ? null : interpreterKind(runner);
  }
  return null;
}

/** First line of a repo file, capped at 4 KiB so binary blobs never load whole. */
export function readFirstLine(root, path) {
  const fd = openSync(resolve(root, path), 'r');
  try {
    const buffer = Buffer.alloc(4096);
    return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8').split('\n', 1)[0] ?? '';
  } finally {
    closeSync(fd);
  }
}

/**
 * Bucket changed, existing files whose basename carries no dot by shebang
 * interpreter. Dotted names are already covered by the extension rules (or
 * are documents, data and dotfiles this check must not misread), deleted
 * paths never reach the reader, and an unreadable first line classifies to
 * nothing rather than failing the run.
 */
export function selectShebangScripts(changedPaths, existingPaths, readLine) {
  const existing = new Set(existingPaths);
  const buckets = { python: [], shell: [], node: [], perl: [], typescript: [] };
  for (const path of [...new Set(changedPaths)].filter(Boolean).sort()) {
    if (!existing.has(path) || path.split('/').pop().includes('.')) continue;
    let kind = null;
    try {
      kind = shebangInterpreter(readLine(path));
    } catch { /* unreadable file: nothing to classify */ }
    if (kind) buckets[kind].push(path);
  }
  return buckets;
}

const GITHUB_SCRIPT_FILE = /^\.github\/scripts\/([^/]+)\.mjs$/;
const GITHUB_NODE_TEST_FILE = /^\.github\/tests\/([^/]+)\.test\.mjs$/;
const GITHUB_NODE_TEST_DIR = '.github/tests/';
const GITHUB_SUITE_SPEC = /['"`]((?:\.\.\/)+)([A-Za-z0-9_-]+)\/([^'"`]*)['"`]/g;
const GITHUB_LOCAL_SPEC = /['"`](\.\/[^'"`]+)['"`]/g;
const GITHUB_MODULE_SPEC = /['"`]((?:\.{1,2}\/)[^'"`]+)['"`]/g;
const GITHUB_MODULE_PATH = /^(?:\.github\/tests\/.+\.mjs|\.github\/scripts\/[^/]+\.mjs|scripts\/(?:[^/]+\/)*[^/]+\.mjs)$/;

/**
 * Repo paths one `.github/tests` suite source names through relative
 * specifiers. One `../` climbs into `.github/`, so every subtree there —
 * `scripts/`, `workflows/`, `path-filters/` — is contract surface; two `../`
 * reach the repo root, where only `scripts/` stays indexed (`src/`, `test/`
 * and friends are vitest's import-graph domain, and suite strings naming
 * them are mostly fixture payloads). `../scripts/<path>` resolves to
 * `.github/scripts/<path>` and `../../scripts/<path>` to `scripts/<path>`
 * (every contract suite is a top-level `.github/tests/*.test.mjs`). A
 * specifier that ends at the directory or interpolates a name
 * (`../workflows/${name}`) resolves to a trailing-slash directory key: the
 * suite reads whatever the directory holds, so githubContractSuites matches
 * it against every ancestor of a changed path. A specifier that climbs past
 * the repo root is skipped rather than guessed.
 */
export function githubSuiteScriptRefs(suite, text) {
  const refs = new Set();
  const dir = suite.slice(0, suite.lastIndexOf('/'));
  for (const m of text.matchAll(GITHUB_SUITE_SPEC)) {
    const depth = m[1].split('../').length - 1;
    const segs = dir.split('/');
    let escaped = false;
    for (let i = 0; i < depth; i++) {
      if (segs.length === 0) { escaped = true; break; }
      segs.pop();
    }
    if (escaped) continue;
    if (segs.length === 0 && m[2] !== 'scripts') continue;
    const rest = m[3] === '' || m[3].includes('${') ? `${m[2]}/` : `${m[2]}/${m[3]}`;
    refs.add(segs.length === 0 ? rest : `${segs.join('/')}/${rest}`);
  }
  return refs;
}

/**
 * Resolve one `./`/`../` specifier against its source file's directory to a
 * repo path, or null when it climbs past the repo root. `.` and empty
 * segments collapse; a trailing slash or a `${}` interpolation resolves to
 * the containing directory's trailing-slash key — the same directory-scan
 * convention githubSuiteScriptRefs uses, so a module that reads
 * `../workflows/` or interpolates a name covers every file under it.
 */
function contractRefTarget(sourcePath, spec) {
  const segs = sourcePath.split('/').slice(0, -1);
  let named = false;
  for (const seg of spec.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (segs.length === 0) return null;
      segs.pop();
      continue;
    }
    if (seg.includes('${')) return segs.length === 0 ? null : `${segs.join('/')}/`;
    named = true;
    segs.push(seg);
  }
  // A specifier of only dots and slashes ('./', '../', '../../') is a
  // prefix constant like startsWith('./'), not a path — it names no file
  // or directory, so it covers nothing.
  if (!named) return null;
  const joined = segs.join('/');
  if (!joined) return null;
  return spec.endsWith('/') ? `${joined}/` : joined;
}

/**
 * Repo paths one `.github/tests` suite source names through `./`
 * specifiers — the suite-local modules under `.github/tests/` itself:
 * `helpers/` fixture builders and `fixtures/` payloads no `../` rule can
 * name. Resolution is the same generous text match as
 * githubSuiteScriptRefs: a specifier inside a comment or fixture string
 * still selects (a wasted run), while a missed edge would skip real
 * coverage.
 */
export function githubSuiteLocalRefs(suite, text) {
  const refs = new Set();
  for (const m of text.matchAll(GITHUB_LOCAL_SPEC)) {
    const target = contractRefTarget(suite, m[1]);
    if (target) refs.add(target);
  }
  return refs;
}

/**
 * Repo paths one contract module source names through any relative
 * specifier. Unlike the suite rule there is no root restriction: helpers,
 * fixtures and scripts are real modules, so `../../scripts/x.mjs`,
 * `../../../scripts/x.mjs` and `../../test/config/x.mjs` specifiers are
 * genuine dependency edges, not fixture payloads.
 */
export function githubModuleRefs(path, text) {
  const refs = new Set();
  for (const m of text.matchAll(GITHUB_MODULE_SPEC)) {
    const target = contractRefTarget(path, m[1]);
    if (target) refs.add(target);
  }
  return refs;
}

/**
 * repo path -> the `.github/tests` suites that cover it (a trailing-slash
 * key means a suite reads that whole directory). `sources` is the caller's
 * snapshot of contract-domain `.mjs` files — the top-level
 * `.github/tests/*.test.mjs` suites plus the module sources
 * GITHUB_MODULE_PATH admits (`.github/tests` helper/fixture modules,
 * `.github/scripts/*.mjs`, the `scripts/` tree's `.mjs` files);
 * `readSource` returns a file's text or null when unreadable.
 *
 * Coverage is transitive: a suite's own `../` and `./` specifiers seed its
 * edges, every reached module contributes its own relative specifiers, and
 * the suite is indexed under every path the walk touches. That is what
 * gives a change to a shared contract module — `.github/scripts/ci-changed-
 * paths.mjs`, which no suite names directly but ci-fast-select, ci-fast-
 * inputs and ci-os-paths all import — the same suite verdicts its importers
 * would get, and what gives `.github/tests/helpers/*` and `fixtures/*`
 * changes the verdicts of the suites importing them. Several contract
 * suites are grab-bags — ci-os-gates.test.mjs alone exercises five
 * `.github/scripts` files, none of which has a `<stem>.test.mjs` — so the
 * stem rule alone leaves a script change with no suite verdict. Text
 * matching is deliberately generous: a specifier inside a comment or
 * fixture string still selects the suite (a wasted run), while a missed
 * edge would skip real coverage. Only suite roots emit index entries;
 * module sources that no suite reaches contribute nothing.
 */
export function githubSuiteScriptIndex(sources, readSource) {
  const edges = new Map();
  const suites = [];
  for (const source of sources) {
    const suite = GITHUB_NODE_TEST_FILE.test(source);
    if (!suite && !GITHUB_MODULE_PATH.test(source)) continue;
    const text = readSource(source);
    if (typeof text !== 'string') continue;
    edges.set(source, suite
      ? new Set([...githubSuiteScriptRefs(source, text), ...githubSuiteLocalRefs(source, text)])
      : githubModuleRefs(source, text));
    if (suite) suites.push(source);
  }
  const index = new Map();
  const cover = (target, suite) => {
    const list = index.get(target) ?? [];
    if (!list.includes(suite)) list.push(suite);
    index.set(target, list);
  };
  for (const suite of suites) {
    const covered = new Set([suite]);
    const stack = [...(edges.get(suite) ?? [])];
    while (stack.length > 0) {
      const node = stack.pop();
      if (covered.has(node)) continue;
      covered.add(node);
      cover(node, suite);
      for (const next of edges.get(node) ?? []) {
        if (!covered.has(next)) stack.push(next);
      }
    }
  }
  return index;
}

/**
 * Every contract-domain `.mjs` source the dependents index scans:
 * `.github/tests` suites and their helper/fixture modules, the flat
 * `.github/scripts` contract scripts and the `scripts/**` modules a suite
 * or script can reach — the same set Merge Gate's fast gate enumerates for
 * githubScriptDependents. `githubSuiteScriptIndex` keeps only the paths its
 * suite/module classifiers admit, so over-listing here is harmless.
 */
function listContractModuleSources(root) {
  const sources = [];
  for (const dir of ['.github/tests', '.github/scripts', 'scripts']) {
    const base = join(root, dir);
    let names;
    try {
      names = readdirSync(base, { recursive: true });
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.mjs')) continue;
      const rel = `${dir}/${name.split(sep).join('/')}`;
      try {
        if (statSync(join(base, name)).isFile()) sources.push(rel);
      } catch { /* the entry vanished between listing and stat */ }
    }
  }
  return sources.sort();
}

/**
 * The node:test contract suites covering the changed `.github/` files,
 * mirroring the stem rule Merge Gate's fast gate applies in
 * .github/scripts/ci-fast-select.mjs `domainTests`: a changed
 * `.github/scripts/<stem>.mjs` selects `.github/tests/<stem>.test.mjs`
 * when that suite exists, a changed top-level suite selects itself, and —
 * when the caller supplies `scriptDependents` from githubSuiteScriptIndex —
 * a changed `.github/` file or repo `scripts/` path also selects every suite
 * covering it, directly or through the contract modules it imports (or
 * whose directory scan covers it), closing
 * the grab-bag gap the stem rule leaves. verify-changed linted the file
 * but never ran the suite, so a contract
 * break surfaced only after push on the hosted gate — an outside agent's
 * local loop had no verdict for the exact check Merge Gate enforces. The
 * `fileExists` predicate is injected so the selection stays pure; a
 * missing suite selects nothing and a deleted suite or script still maps
 * (the surviving side's suite is exactly what CI would run).
 */
export function githubContractSuites(changedPaths, fileExists, scriptDependents = null) {
  const suites = new Set();
  for (const path of [...new Set(changedPaths)].filter(Boolean).sort()) {
    const script = GITHUB_SCRIPT_FILE.exec(path);
    if (script) {
      const suite = `${GITHUB_NODE_TEST_DIR}${script[1]}.test.mjs`;
      if (fileExists(suite)) suites.add(suite);
    } else if (GITHUB_NODE_TEST_FILE.test(path) && fileExists(path)) {
      suites.add(path);
    }
    const dependents = (key) => {
      for (const suite of scriptDependents?.get(key) ?? []) {
        if (fileExists(suite)) suites.add(suite);
      }
    };
    dependents(path);
    // A suite that reads a whole directory ('../workflows/') or interpolates
    // a name registers under a trailing-slash key; match it against every
    // ancestor of the changed path.
    const segs = path.split('/');
    for (let i = segs.length - 1; i > 0; i--) dependents(`${segs.slice(0, i).join('/')}/`);
  }
  return [...suites].sort();
}

/**
 * Repo `*.test.mjs` node:test suites that guard the script trees but live
 * outside the .github/tests stem mapping: scripts/** beside the scripts,
 * tests/** and test/** (test/contracts/ stays out — it is the opt-in
 * Secrets contract lane whose integration suite refuses to run without
 * PHANTOM_CONTRACT_BIN). Vitest collects only test/**, the .github
 * contract mapping covers only .github/, and no stem convention ties a
 * suite to one script, so without this selection the suites are orphans:
 * written and passing, run by nothing — a script regression would reach
 * master with no local or hosted verdict. Any change under scripts/ or
 * .github/scripts/, or to a suite file itself, selects every suite present
 * on disk; Merge Gate's fast gate applies the same rule in domainTests.
 * `SCRIPT_PARSE_SUITE` is the exception: when that file is on disk it is
 * selected for every diff, so a script that does not parse fails here even
 * when the diff never touches scripts/. `suites` is the caller's snapshot
 * of the eligible `*.test.mjs` paths that exist on disk.
 */
const REPO_NODE_SUITE = /^(?:scripts\/(?:[^/]+\/)*[^/]+|tests\/(?:[^/]+\/)*[^/]+|test\/(?!contracts\/)(?:[^/]+\/)*[^/]+)\.test\.mjs$/;

/** node --check of every tracked scripts/*.js and *.mjs. Keep in step with ci-fast-select. */
export const SCRIPT_PARSE_SUITE = 'test/scripts-parse-check.test.mjs';

export function repoNodeTestSuites(changedPaths, suites) {
  const changed = new Set(changedPaths.filter(Boolean));
  const eligible = [...new Set(suites)].filter((path) => REPO_NODE_SUITE.test(path));
  if (eligible.length === 0) return [];
  const touched = [...changed].some((path) =>
    path.startsWith('scripts/') || path.startsWith('.github/scripts/') || REPO_NODE_SUITE.test(path));
  const selected = touched ? eligible.sort() : [];
  if (!eligible.includes(SCRIPT_PARSE_SUITE) || selected.includes(SCRIPT_PARSE_SUITE)) return selected;
  return [...selected, SCRIPT_PARSE_SUITE].sort();
}

/** Eligible repo `*.test.mjs` paths present on disk (posix-separated), for repoNodeTestSuites. */
function listRepoNodeTestSuites(root) {
  const suites = [];
  for (const dir of ['scripts', 'tests', 'test']) {
    const base = join(root, dir);
    let names;
    try {
      names = readdirSync(base, { recursive: true });
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.test.mjs')) continue;
      const rel = `${dir}/${name.split(sep).join('/')}`;
      if (!REPO_NODE_SUITE.test(rel)) continue;
      try {
        if (statSync(join(base, name)).isFile()) suites.push(rel);
      } catch { /* the entry vanished between listing and stat */ }
    }
  }
  return suites.sort();
}

/**
 * The unit-lane test/ suites that register the changed colocated backend
 * suites. A colocated suite — a .test.{ts,tsx} under src/ outside the
 * web-ui and raycast carve-outs — is collected by vitest only through an
 * import, so a change to one gets the same local verdict its registrar
 * would have
 * gotten had the registrar file itself changed. The import index is
 * colocatedSuiteImporters, the same resolution
 * check-realio-lane-membership's unregistered-colocated guard applies, so
 * the two checks can never disagree about what "registered" means.
 * `testSources` is every .test.ts file under test/ as { path, text }.
 * Registrars sitting in the real-I/O or serial-CPU lanes stay
 * Merge-Gate-only, exactly like their own changed-file verdicts, and a
 * colocated suite with no unit registrar contributes nothing — the lane
 * guard owns the unregistered case. Deleted suites resolve too: a removed
 * suite can leave a dangling registrar import the run should surface.
 */
export function colocatedUnitRegistrars(colocatedPaths, testSources) {
  if (colocatedPaths.length === 0) return [];
  const registrars = new Set();
  for (const importers of colocatedSuiteImporters(colocatedPaths, testSources).values()) {
    for (const path of importers) {
      if (UNIT_TEST_FILE.test(path) && !NON_UNIT_TEST_FILES.has(path)) registrars.add(path);
    }
  }
  return [...registrars].sort();
}

/**
 * Every .test.ts file under test/ as { path, text } — the registration
 * candidates colocatedUnitRegistrars resolves imports against. Same set
 * check-realio-lane-membership scans for its spawn-marker verdict (all
 * depths, test/fixtures included): only a collected .test.ts suite can
 * carry a live import.
 */
function listTestSuiteSources(root) {
  const testDir = join(root, 'test');
  let names;
  try {
    names = readdirSync(testDir, { recursive: true });
  } catch {
    return [];
  }
  const sources = [];
  for (const name of names) {
    if (!name.endsWith('.test.ts')) continue;
    const full = join(testDir, name);
    try {
      if (!statSync(full).isFile()) continue;
      sources.push({ path: `test/${name.split(sep).join('/')}`, text: readFileSync(full, 'utf8') });
    } catch { /* the entry vanished between listing and read */ }
  }
  return sources;
}

/**
 * Merge Gate runs the drift tests on the queue tree (master plus every PR ahead), not on a PR
 * head. A branch that is green alone can still drift once it meets what landed on master since
 * its merge-base. True when master moved a drift-relevant path since the merge-base.
 */
export function masterMovedAuthorityDrift(root, exec = execFileSync) {
  const git = (...args) => exec('git', args, { cwd: root, encoding: 'utf8' });
  const base = git('merge-base', 'HEAD', 'origin/master').trim();
  return git('diff', '--name-only', '--no-renames', '-z', base, 'origin/master', '--').split('\0').filter(Boolean).some(affectsAuthorityDrift);
}

/**
 * Materialize origin/master with this branch's changed files laid over it (including dirty and
 * untracked edits, and deletions), so the drift tests can run on the tree the queue will build.
 * Returns the temp directory; the caller removes it.
 */
export function materializeMasterOverlay(root, changed, exec = execFileSync) {
  const dir = mkdtempSync(join(tmpdir(), 'phantom-drift-'));
  try {
    const archive = exec('git', ['archive', 'origin/master'], { cwd: root, maxBuffer: 1 << 30 });
    exec('tar', ['-x', '-C', dir], { input: archive, maxBuffer: 1 << 30 });
    for (const path of changed) {
      const from = resolve(root, path);
      const to = resolve(dir, path);
      if (existsSync(from) && statSync(from).isFile()) {
        mkdirSync(dirname(to), { recursive: true });
        copyFileSync(from, to);
      } else {
        rmSync(to, { force: true });
      }
    }
    symlinkSync(resolve(root, 'node_modules'), join(dir, 'node_modules'), 'dir');
    return dir;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

const TEST_DECLARATION = /\b(?:it|test|describe|bench)(?:\s*\(|\s*\.\s*(?:each\b|skip\s*\())/;
const MAX_IMPORT_DEPTH = 6;

/** Strip comments so doc text cannot satisfy or spoof a declaration/import scan. */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, '');
}

/**
 * Candidate files for a relative specifier, mirroring NodeNext resolution:
 * `./suite.js` names `suite.ts` on disk, an extensionless specifier tries the
 * source extensions, and a directory specifier tries index modules.
 */
function localImportCandidates(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier);
  const stem = base.replace(/\.[cm]?[jt]sx?$/, '');
  const candidates = [];
  if (stem !== base) {
    for (const ext of ['.ts', '.tsx', '.mts', '.cts']) candidates.push(stem + ext);
    candidates.push(base);
  } else {
    for (const ext of ['.ts', '.tsx', '.js', '.mjs', '.mts', '.cts']) candidates.push(base + ext);
    for (const ext of ['.ts', '.tsx', '.js', '.mjs']) candidates.push(join(base, `index${ext}`));
  }
  return [...new Set(candidates)];
}

/** First readable candidate for a relative specifier, or null when none resolves. */
function loadLocalImport(fromFile, specifier, read) {
  for (const candidate of localImportCandidates(fromFile, specifier)) {
    try {
      return { path: candidate, code: stripComments(read(candidate)) };
    } catch { /* try the next candidate */ }
  }
  return null;
}

/**
 * A module counts as declaring tests when its own code does or when a relative
 * import chain reaches one that does. Depth and visited caps keep import cycles
 * finite, and unreadable or unresolvable imports contribute nothing.
 */
function moduleTreeDeclaresTests(code, fromFile, read, seen, depth) {
  if (TEST_DECLARATION.test(code)) return true;
  if (depth >= MAX_IMPORT_DEPTH) return false;
  for (const specifier of relativeImportSpecifiers(code)) {
    const loaded = loadLocalImport(fromFile, specifier, read);
    if (loaded !== null && !seen.has(loaded.path)) {
      seen.add(loaded.path);
      if (moduleTreeDeclaresTests(loaded.code, loaded.path, read, seen, depth + 1)) return true;
    }
  }
  return false;
}

/**
 * Identify changed test files that cannot run a test: no local declaration and
 * no relative import chain reaching one. Import-only `test/` wrappers that
 * register colocated `src/` suites count as non-empty only when the imported
 * module tree declares tests. Unreadable files are left to other checks.
 */
export function emptyChangedTests(existingChangedPaths, read = (p) => readFileSync(p, 'utf8')) {
  return existingChangedPaths.filter((path) => {
    if (!/\.test\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/.test(path)) return false;
    try {
      const file = resolve(path);
      return !moduleTreeDeclaresTests(stripComments(read(file)), file, read, new Set([file]), 0);
    } catch {
      return false;
    }
  });
}

/**
 * Paths the conflict-marker scan must not read: test/fixtures payloads are
 * inputs that legitimately embed marker text — a fixture simulating a
 * conflicted merge is valid test data, not a leftover resolution. Every
 * other changed file still on disk is a candidate; binary and oversized
 * files are filtered by content in the runner, not by name here.
 */
const CONFLICT_SCAN_EXEMPT = /^test\/fixtures\//;

/**
 * Bucket changed, existing files the conflict-marker scan reads. Unlike the
 * extension buckets this is content-scoped — every changed file is a
 * candidate because a leftover marker breaks grammars the per-type checks
 * never see (markdown, TSV, HTML, extensionless data) and hides inside the
 * strings, comments and template literals the typed checks do parse.
 * Deleted paths and fixture payloads stay out; the rest pass through sorted.
 */
export function selectConflictScanFiles(changedPaths, existingPaths) {
  const existing = new Set(existingPaths);
  return [...new Set(changedPaths)].filter(Boolean).sort()
    .filter((path) => existing.has(path) && !CONFLICT_SCAN_EXEMPT.test(path));
}

/**
 * Editor and patch leftovers whose trailing token claims no grammar: the
 * file's real extension already named its type, so ESLint, every syntax
 * bucket and the test collectors all skip the name — a committed
 * `foo.test.ts-E` sits beside the live suite vitest never sees, and
 * `docs/CLI-REFERENCE.md.backup` beside the doc it copies. The class:
 * `.orig`/`.rej` from patch(1) and merge tools, `.bak`/`.backup`/`.save`
 * editor copies, vim `.swp`/`.swo`/`.swn` swaps, `.tmp`/`.temp`/`.old`
 * scratch renames, a trailing `~`, the `<ext>-<letter><digits>` tag
 * (`foo.ts-E`, `foo.md-W2`), and the `.pre-<word>` snapshot suffix agents
 * leave behind when they freeze a file before editing it
 * (`docs/CLI-REFERENCE.md.pre-mods` sat committed and unreferenced —
 * invisible to the markdown checks its `.md` twin gets). `git ls-files`
 * shows the class is otherwise
 * empty in this repo, and .gitignore's lone `*.bak` rule cannot stop a
 * force-added or bridge-committed file. `test/fixtures/` payloads are
 * exempt — a fixture may legitimately carry a `.orig`/`.rej` name as tool
 * input — and deletions pass: removing a stray is the fix, not the
 * offense. The `-[a-z]` clause requires a dotted extension before it, so
 * extensionless names like `plan-E` stay untouched, and the `pre-` clause
 * needs the literal dash plus a trailing word, so names like `foo.prepare`
 * or `foo.premium` stay untouched.
 */
const STRAY_BACKUP_FILE = /(?:\.(?:orig|rej|bak|backup|save|swp|swo|swn|tmp|temp|old|pre-[a-z][a-z0-9-]*)|~|\.[^/.]+-[a-z]\d*)$/i;
const STRAY_BACKUP_EXEMPT = /^test\/fixtures\//;

/**
 * Bucket changed, existing files whose names are editor/patch leftovers.
 * Name-scoped like selectConflictScanFiles: every changed path still on
 * disk is a candidate, deduped and sorted.
 */
export function strayBackupFiles(changedPaths, existingPaths) {
  const existing = new Set(existingPaths);
  return [...new Set(changedPaths)].filter(Boolean).sort()
    .filter((path) => existing.has(path) && !STRAY_BACKUP_EXEMPT.test(path) && STRAY_BACKUP_FILE.test(path));
}

/**
 * Git writes unresolved-conflict markers at column 0 only: `<<<<<<<` and
 * `>>>>>>>` (each optionally carrying a label) plus the diff3 `|||||||`
 * base marker. `=======` is deliberately absent — a seven-equals line is a
 * legal setext heading, and every real conflict already carries the
 * angle/pipe markers. Runs longer than seven characters match too: eight
 * `<` is marker-shaped, never legitimate syntax.
 */
const CONFLICT_MARKER_LINE = /^(?:<{7}|>{7}|\|{7})/;

/**
 * Marker hits in `text` as `{ line, marker }` pairs — 1-based line number
 * plus the seven-character token only, never the label a branch name could
 * ride on. Only column 0 counts: git never indents its markers, and an
 * indented marker inside a docstring, block scalar or code sample is
 * content, not a resolution leftover. A leading BOM is stripped so the
 * first line still scans.
 */
export function conflictMarkers(text) {
  if (typeof text !== 'string') return [];
  const hits = [];
  const lines = text.replace(/^\uFEFF/, '').split('\n');
  for (const [index, line] of lines.entries()) {
    const marker = line.match(CONFLICT_MARKER_LINE)?.[0];
    if (marker) hits.push({ line: index + 1, marker: marker.slice(0, 7) });
  }
  return hits;
}

/**
 * Scan changed files for leftover git merge-conflict markers — the one
 * breakage class no per-type syntax check reliably polices, since markers
 * hide inside strings, comments and template literals the typed parsers
 * accept, and land untouched in file types with no grammar at all
 * (markdown, TSV, HTML, extensionless data). Binary files — a NUL byte in
 * the first 8 KiB, the same sniff git applies — and files over 64 MiB of
 * bulk data are skipped: they carry no line grammar a marker could
 * corrupt. Every scannable file is read whole as UTF-8; each marker line
 * reports `path:line: <marker>` capped at eight hits per file like the
 * JSONL check. Like the JSON checks there is no preflight or SKIP path; an
 * unreadable file fails closed.
 */
export function runConflictMarkerCheck(root, files, read = readFileSync) {
  const failures = [];
  for (const path of files) {
    const full = resolve(root, path);
    let data;
    try {
      if (statSync(full).size > 64 * 1024 * 1024) continue;
      data = read(full);
    } catch (error) {
      failures.push(`${path}: ${error.message}`);
      continue;
    }
    const buffer = Buffer.isBuffer(data) ? data
      : ArrayBuffer.isView(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
      : Buffer.from(String(data), 'utf8');
    if (buffer.subarray(0, 8192).includes(0)) continue;
    const hits = conflictMarkers(buffer.toString('utf8'));
    for (const hit of hits.slice(0, 8)) failures.push(`${path}:${hit.line}: ${hit.marker}`);
    if (hits.length > 8) failures.push(`${path}: ${hits.length - 8} more marker lines`);
  }
  if (failures.length) {
    for (const failure of failures) console.error(`FAIL conflict marker check: ${failure}`);
    return false;
  }
  console.log('PASS conflict marker check');
  return true;
}

/** Merge-base of HEAD and origin/master — the diff anchor base-scoped checks share. */
export function masterMergeBase(root, exec = execFileSync) {
  return exec('git', ['merge-base', 'HEAD', 'origin/master'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

/**
 * Merge-base recovery for clones that never fetched enough history. A
 * single-branch clone has no `origin/master` ref at all, and a shallow clone
 * of a topic branch keeps a grafted boundary that shares no commit with
 * master until both sides deepen — either way `git merge-base` fails and the
 * run would degrade to checking only uncommitted work. The heal fetches only
 * what the merge-base needs: the master tracking ref (written explicitly so
 * narrow configured refspecs cannot skip it), then staged `--deepen` of the
 * remote branches on HEAD's truncated ancestry. Returns the base sha, or null
 * when the clone still cannot reach one — unrelated histories, an unreachable
 * remote, or a fork point deeper than the last stage all degrade to the
 * caller's status-mode fallback exactly as before.
 */
/** Refspec that always writes the master tracking ref, whatever the clone's configured refspec. */
const HEAL_MASTER_REF = '+refs/heads/master:refs/remotes/origin/master';
/** First deepen is absolute commits-from-tip; it must exceed the clone's current depth to extend, never shorten. */
const HEAL_MIN_DEPTH = 400;
const HEAL_MAX_DEPTH = 12000;
const HEAL_GROWTH = 5;
const HEAL_STAGES = 3;
/** Bound on each heal fetch; a stalled remote must not hang verification for long. */
const HEAL_FETCH_TIMEOUT_MS = 180_000;
/** Remote branches one heal may deepen alongside master; keeps a pathological ref set bounded. */
const HEAL_MAX_REFSPECS = 8;

/** One git probe for the heal: trimmed stdout, or null on any failure (non-zero exit, timeout, spawn error). */
function healGit(exec, root, args) {
  try {
    const out = exec('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const trimmed = typeof out === 'string' ? out.trim() : '';
    return trimmed === '' ? null : trimmed;
  } catch {
    return null;
  }
}

/**
 * One heal fetch. Fetch progress stays on stderr so a slow deepen is visible;
 * returns 'ok', 'fail' or 'timeout' so the caller can stop spending time on a
 * remote that already proved it cannot answer in time.
 */
function healFetch(exec, root, args) {
  try {
    exec('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: HEAL_FETCH_TIMEOUT_MS });
    return 'ok';
  } catch (err) {
    const killed = !!err && typeof err === 'object'
      && (err.killed === true || err.code === 'ETIMEDOUT' || err.signal === 'SIGTERM' || err.signal === 'SIGKILL');
    return killed ? 'timeout' : 'fail';
  }
}

/**
 * Branch names on origin whose history carries HEAD's truncated ancestry:
 * HEAD's upstream when it points at origin, then the remote branches
 * containing each shallow boundary commit reachable from HEAD (the grafted
 * tips `git rev-list --max-parents=0` exposes). Master is excluded — the
 * caller always adds it — and the list stays capped so a many-branch clone
 * cannot turn the heal into a whole-repo fetch.
 */
function healBranchNames(root, exec) {
  const names = [];
  const seen = new Set(['master']);
  const push = (name) => {
    if (name && !seen.has(name) && names.length < HEAL_MAX_REFSPECS - 1) {
      seen.add(name);
      names.push(name);
    }
  };
  const upstream = healGit(exec, root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  if (upstream !== null && upstream.startsWith('origin/')) push(upstream.slice('origin/'.length));
  const bases = (healGit(exec, root, ['rev-list', '--max-parents=0', 'HEAD']) ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^[0-9a-f]{40}$/.test(line))
    .slice(0, 4);
  for (const sha of bases) {
    const containing = healGit(exec, root, ['branch', '-r', '--contains', sha]) ?? '';
    for (const line of containing.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('origin/') || trimmed.includes(' -> ')) continue;
      push(trimmed.slice('origin/'.length));
    }
  }
  return names;
}

/**
 * Attempt to reach a merge-base the clone never fetched: ensure the master
 * tracking ref exists, then in a shallow clone deepen master plus the remote
 * branches on HEAD's ancestry in growing absolute-depth stages until the fork
 * point is reachable. Never throws; every failure degrades to null so the
 * caller falls back to status mode.
 */
export function healedMergeBase(root, exec = execFileSync) {
  try {
    const shallow = healGit(exec, root, ['rev-parse', '--is-shallow-repository']) === 'true';
    const hasMaster = healGit(exec, root, ['rev-parse', '--verify', '--quiet', 'origin/master^{commit}']) !== null;
    if (!shallow && hasMaster) return null;
    if (!shallow) {
      // A complete clone missing only the tracking ref — the single-branch case.
      if (healFetch(exec, root, ['fetch', '--no-tags', 'origin', HEAL_MASTER_REF]) === 'timeout') return null;
      return healGit(exec, root, ['merge-base', 'HEAD', 'origin/master']);
    }
    const refspecs = [HEAL_MASTER_REF, ...healBranchNames(root, exec).map((name) => `+refs/heads/${name}:refs/remotes/origin/${name}`)];
    // --deepen is absolute commits-from-tip and can shorten a ref already
    // deeper than the requested depth, so stage one must clear the deepest
    // known side — HEAD's chain and master's — not just HEAD's.
    const depthNow = Math.max(
      Number.parseInt(healGit(exec, root, ['rev-list', '--count', 'HEAD']) ?? '0', 10) || 0,
      hasMaster ? Number.parseInt(healGit(exec, root, ['rev-list', '--count', 'origin/master']) ?? '0', 10) || 0 : 0,
    );
    let depth = Math.max(HEAL_MIN_DEPTH, depthNow + HEAL_MIN_DEPTH);
    for (let stage = 0; stage < HEAL_STAGES; stage += 1) {
      const fetched = healFetch(exec, root, ['fetch', '--no-tags', `--deepen=${depth}`, 'origin', ...refspecs]);
      const base = healGit(exec, root, ['merge-base', 'HEAD', 'origin/master']);
      if (base !== null) return base;
      if (fetched === 'timeout') return null;
      const next = Math.min(depth * HEAL_GROWTH, HEAL_MAX_DEPTH);
      if (next === depth) return null;
      depth = next;
    }
    return null;
  } catch {
    return null;
  }
}

/** Without shared history, verify only this worker's index and working tree. */
export function verificationBase(root, exec = execFileSync) {
  try {
    return { base: masterMergeBase(root, exec), mode: 'merge-base' };
  } catch {
    const healed = healedMergeBase(root, exec);
    if (healed !== null) return { base: healed, mode: 'merge-base' };
    const git = (...args) => exec('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return { base: git('rev-parse', '--verify', 'HEAD^{commit}'), mode: 'status' };
  }
}

/** Include committed changes, index/worktree edits, deletions and untracked files. */
export function collectChangedPaths(root, comparison = verificationBase(root)) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const { base, mode } = comparison;
  // NUL delimiters preserve whitespace/newlines; disabling renames includes both sides.
  if (mode !== 'merge-base') return [...new Set([
    ...git('status', '--porcelain', '--no-renames', '--untracked-files=all', '-z').split('\0').filter(Boolean).map((entry) => entry.slice(3)),
    ...git('diff', '--name-only', '--no-renames', '-z', 'HEAD', '--').split('\0'),
  ].filter(Boolean))];
  return [
    ...git('diff', '--name-only', '--no-renames', '-z', base, 'HEAD', '--').split('\0'),
    ...git('diff', '--cached', '--name-only', '--no-renames', '-z', '--').split('\0'),
    ...git('diff', '--name-only', '--no-renames', '-z', '--').split('\0'),
    ...git('ls-files', '--others', '--exclude-standard', '-z').split('\0'),
  ].filter(Boolean);
}

/** Select projects conservatively for source, validation tooling and shared compiler inputs. */
export function typecheckProjects(changed) {
  const shared = changed.some((path) => SHARED_MANIFEST_FILE.test(path));
  return {
    backend: shared || changed.some((path) => /^(?:tsconfig[^/]*\.json$|src\/(?!web-ui\/|raycast\/)|test\/|scripts\/)/.test(path)),
    web: shared || changed.some((path) => path.startsWith('src/web-ui/')),
    // desktop/tsconfig.json extends src/web-ui/tsconfig.json, so the base
    // config and shared dependency manifests select it too — the same rule
    // scripts/typecheck-fast.mjs applies.
    desktop: shared || changed.some((path) => path.startsWith('desktop/') || path === 'src/web-ui/tsconfig.json'),
  };
}

/** Explicit worktree-local caches stay separate even when node_modules is shared. */
export function typecheckArgs(root, config = 'tsconfig.json') {
  const project = config === 'tsconfig.json' ? 'backend' : config === 'desktop/tsconfig.json' ? 'desktop' : 'web';
  return ['--noEmit', '-p', config, '--incremental', '--tsBuildInfoFile', resolve(root, '.ashlr-gate/verify', `${project}.tsbuildinfo`)];
}

/** Preflight check that a local eslint install is complete. */
export function eslintPreflight(root, exists = existsSync) {
  const binPath = resolve(root, 'node_modules/eslint/bin/eslint.js');
  const libPath = resolve(root, 'node_modules/eslint/lib/cli.js');
  if (exists(binPath) && exists(libPath)) {
    return { ok: true };
  }
  if (!exists(binPath)) {
    return { ok: false, reason: 'node_modules/eslint/bin/eslint.js is absent; run npm ci to restore it' };
  }
  return { ok: false, reason: 'node_modules/eslint/lib/cli.js is absent; run npm ci to restore it' };
}

/** Preflight check that the documentation checker's markdown parser is installed. */
export function docsCheckPreflight(root, exists = existsSync) {
  if (exists(resolve(root, 'node_modules/marked/package.json'))) {
    return { ok: true };
  }
  return { ok: false, reason: 'node_modules/marked/package.json is absent; run npm ci to restore it' };
}

/**
 * Preflight check that the hermetic vitest runner's binary is installed —
 * the same `node_modules/vitest/vitest.mjs` scripts/test-ci.mjs spawns.
 * An incomplete install must skip the changed-unit-test run, never fail
 * it: the typecheck and lint steps already report the same missing tree.
 */
export function vitestPreflight(root, exists = existsSync) {
  if (exists(resolve(root, 'node_modules/vitest/vitest.mjs'))) {
    return { ok: true };
  }
  return { ok: false, reason: 'node_modules/vitest/vitest.mjs is absent; run npm ci to restore it' };
}

/**
 * Preflight check that the tsx loader the contrib/router supervisor
 * suite runs under (`node --import tsx --test`, the invocation
 * SUPERVISOR.md documents) is installed. An incomplete install must
 * skip the suite, never fail it: the typecheck and lint steps already
 * report the same missing tree, and no hosted lane runs the suite, so
 * the SKIP line says so.
 */
export function tsxPreflight(root, exists = existsSync) {
  if (exists(resolve(root, 'node_modules/tsx/package.json'))) {
    return { ok: true };
  }
  return { ok: false, reason: 'node_modules/tsx is absent; run npm ci to restore it' };
}

/** Probe for a working python3; the fleet's dispatcher and bridge tooling are Python. */
export function pythonPreflight(spawn = spawnSync, subject = 'changed .py files') {
  const probe = spawn('python3', ['--version'], { encoding: 'utf8', timeout: 15000 });
  if (probe.error || probe.signal || probe.status !== 0) {
    return { ok: false, reason: `python3 is unavailable or did not run; ${subject} cannot be syntax-checked locally` };
  }
  return { ok: true };
}

// compile() applies the same grammar step py_compile performs, without writing
// __pycache__ bytecode into the tree. One interpreter run covers the batch and
// the first SyntaxError fails the check.
const PYTHON_SYNTAX_CHECK = 'import sys\nfor path in sys.argv[1:]:\n    compile(open(path, "rb").read(), path, "exec")\n';

/** Syntax-check changed .py files; returns false on any interpreter or compile failure. */
export function runPythonSyntaxCheck(root, files, spawn = spawnSync) {
  const result = spawn('python3', ['-c', PYTHON_SYNTAX_CHECK, ...files], {
    cwd: root, encoding: 'utf8', timeout: 120000,
  });
  if (result.status !== 0) {
    if (result.stdout) console.log(result.stdout.trimEnd());
    if (result.stderr) console.error(result.stderr.trimEnd());
    if (result.error) console.error(result.error.message);
    console.log('FAIL python syntax check');
    return false;
  }
  console.log('PASS python syntax check');
  return true;
}

/** Probe for a working bash; the fleet's shell tooling is bash/sh and queuegen gates jobs on `bash -n`. */
export function shellPreflight(spawn = spawnSync) {
  const probe = spawn('bash', ['--version'], { encoding: 'utf8', timeout: 15000 });
  if (probe.error || probe.signal || probe.status !== 0) {
    return { ok: false, reason: 'bash is unavailable or did not run; changed .sh files cannot be syntax-checked locally' };
  }
  return { ok: true };
}

// bash -n parses one script per invocation, so a single wrapper run walks the
// batch and the first parse failure fails the check, matching the Python
// compile loop. `#!/bin/sh` scripts parse under bash's grammar — the same
// `bash -n` acceptance command queuegen assigns to shell jobs.
const SHELL_SYNTAX_CHECK = 'for f in "$@"; do bash -n "$f" || exit 1; done';

/** Syntax-check changed .sh files with bash -n; returns false on any parse failure. */
export function runShellSyntaxCheck(root, files, spawn = spawnSync) {
  const result = spawn('bash', ['-c', SHELL_SYNTAX_CHECK, 'bash', ...files], {
    cwd: root, encoding: 'utf8', timeout: 120000,
  });
  if (result.status !== 0) {
    if (result.stdout) console.log(result.stdout.trimEnd());
    if (result.stderr) console.error(result.stderr.trimEnd());
    if (result.error) console.error(result.error.message);
    console.log('FAIL shell syntax check');
    return false;
  }
  console.log('PASS shell syntax check');
  return true;
}

/** Probe for a working perl; the secret-shape gate scrub.pl and its fixtures are Perl. */
export function perlPreflight(spawn = spawnSync, subject = 'changed .pl files') {
  const probe = spawn('perl', ['--version'], { encoding: 'utf8', timeout: 15000 });
  if (probe.error || probe.signal || probe.status !== 0) {
    return { ok: false, reason: `perl is unavailable or did not run; ${subject} cannot be syntax-checked locally` };
  }
  return { ok: true };
}

/**
 * `perl -c` is the compile-only grammar step CI's secret-shape job already
 * relies on when it runs scrub.pl: it parses and compiles the script —
 * BEGIN-time `use` statements run, the main body never does — and exits
 * non-zero on a syntax error. One spawn per file keeps the diagnostic
 * pointed at the failing path, and the `./` prefix keeps a dash-leading
 * filename from parsing as perl switches, the same convention the patch
 * check uses for `git apply`.
 */
export function runPerlSyntaxCheck(root, files, spawn = spawnSync) {
  for (const path of files) {
    const result = spawn('perl', ['-c', `./${path}`], {
      cwd: root, encoding: 'utf8', timeout: 120000,
    });
    if (result.error || result.signal || result.status !== 0) {
      if (result.stdout) console.log(result.stdout.trimEnd());
      if (result.stderr) console.error(result.stderr.trimEnd());
      if (result.error) console.error(result.error.message);
      console.log(`FAIL perl syntax check: ${path}`);
      return false;
    }
  }
  console.log('PASS perl syntax check');
  return true;
}

/**
 * Probe for a working PowerShell host: pwsh (PowerShell 7+, cross-platform)
 * first, then Windows PowerShell 5.1's powershell.exe — the interpreter
 * names differ per platform and only one may exist. `-NoProfile
 * -NonInteractive -Command "exit 0"` is the lightest invocation both
 * accept; a host that errors, is killed or exits non-zero does not count.
 * The returned exe feeds runPowerShellSyntaxCheck so the same host that
 * answered the probe parses the files.
 */
export function powershellPreflight(spawn = spawnSync, subject = 'changed PowerShell files') {
  for (const exe of ['pwsh', 'powershell']) {
    const probe = spawn(exe, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { encoding: 'utf8', timeout: 15000 });
    if (!probe.error && !probe.signal && probe.status === 0) return { ok: true, exe };
  }
  return { ok: false, reason: `pwsh/powershell is unavailable or did not run; ${subject} cannot be syntax-checked locally` };
}

/**
 * Parse changed .ps1/.psm1/.psd1 files with the PowerShell language
 * parser — [System.Management.Automation.Language.Parser]::ParseFile is
 * the grammar step the host itself applies, and it parses without
 * executing the script (unlike `powershell -File`, which would run
 * install.ps1's body). The target path travels in PHANTOM_VERIFY_PS1_FILE
 * rather than argv: an environment variable carries any repo path
 * verbatim on both hosts, where $args marshalling after -Command differs
 * between pwsh and powershell.exe. Parse errors print
 * `path:line:column: message` on stderr and exit 1; a missing env var
 * exits 2 so an arg-passing surprise fails closed instead of vacuously
 * passing an unparsed batch. One spawn per file keeps the diagnostic
 * pointed at the failing path, matching the perl and node checks.
 */
const POWERSHELL_SYNTAX_CHECK = [
  '$path = $env:PHANTOM_VERIFY_PS1_FILE',
  'if (-not $path) { exit 2 }',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$tokens = $null',
  '$errors = $null',
  'try {',
  '  [void][System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errors)',
  '} catch {',
  '  [Console]::Error.WriteLine($_.Exception.Message)',
  '  exit 1',
  '}',
  '$failed = $false',
  'if ($null -ne $errors) {',
  '  foreach ($parseError in $errors) {',
  '    [Console]::Error.WriteLine((\'{0}:{1}:{2}: {3}\' -f $parseError.Extent.File, $parseError.Extent.StartLineNumber, $parseError.Extent.StartColumnNumber, $parseError.Message))',
  '    $failed = $true',
  '  }',
  '}',
  'if ($failed) { exit 1 }',
  'exit 0',
].join('\n');

/** Syntax-check changed PowerShell files with Language.Parser.ParseFile; returns false on any parse failure. */
export function runPowerShellSyntaxCheck(root, files, exe = 'pwsh', spawn = spawnSync) {
  for (const path of files) {
    const result = spawn(exe, ['-NoProfile', '-NonInteractive', '-Command', POWERSHELL_SYNTAX_CHECK], {
      cwd: root, encoding: 'utf8', timeout: 120000,
      env: { ...process.env, PHANTOM_VERIFY_PS1_FILE: resolve(root, path) },
    });
    if (result.error || result.signal || result.status !== 0) {
      if (result.stdout) console.log(result.stdout.trimEnd());
      if (result.stderr) console.error(result.stderr.trimEnd());
      if (result.error) console.error(result.error.message);
      console.log(`FAIL powershell syntax check: ${path}`);
      return false;
    }
  }
  console.log('PASS powershell syntax check');
  return true;
}

/**
 * `node --check` is the grammar step for the repo's JavaScript: the
 * extensionless node launchers like bin/ashlr (classified by shebang)
 * and the dotted .js/.mjs/.cjs files selection.jsFiles gathers. It
 * parses without executing — Node's own parser applies the module
 * grammar the file's package scope resolves, so ESM syntax in an
 * ambiguous .js still verifies the way Node will run it. One spawn per
 * file keeps the diagnostic pointed at the failing path; the check runs
 * under node itself, so no interpreter preflight or SKIP path exists —
 * the verdict survives an incomplete install that would SKIP eslint.
 */
export function runNodeSyntaxCheck(root, files, spawn = spawnSync) {
  for (const path of files) {
    const result = spawn(process.execPath, ['--check', path], {
      cwd: root, encoding: 'utf8', timeout: 120000,
    });
    if (result.error || result.signal || result.status !== 0) {
      if (result.stdout) console.log(result.stdout.trimEnd());
      if (result.stderr) console.error(result.stderr.trimEnd());
      if (result.error) console.error(result.error.message);
      console.log(`FAIL node syntax check: ${path}`);
      return false;
    }
  }
  console.log('PASS node syntax check');
  return true;
}

/**
 * bats-preprocess locations relative to an install root, matching the
 * upstream/Homebrew `libexec/bats-core/` layout and distro `lib/bats-core/`
 * repackaging. The preprocessor sources `$BATS_ROOT/$BATS_LIBDIR/bats-core/
 * common.bash`, so the returned root is always the ancestor that owns the
 * `lib/bats-core/` library tree.
 */
const BATS_PREPROCESS_LOCATIONS = [
  'libexec/bats-core/bats-preprocess',
  'lib/bats-core/bats-preprocess',
];

/**
 * Locate bats' file-to-bash preprocessor beside the `bats` binary on PATH.
 * Install layouts differ (Homebrew's versioned Cellar path behind a bin/
 * symlink, a source checkout's libexec/, a distro lib/), so the search
 * realpaths the PATH entry and walks its ancestors for either documented
 * location; the nearest ancestor wins. Returns { path, root } or null when
 * no candidate exists — the caller reports that as SKIP, never a failure.
 */
export function batsPreprocessPath(pathEnv = process.env.PATH) {
  for (const dir of String(pathEnv ?? '').split(delimiter)) {
    if (dir === '') continue;
    const entry = join(dir, 'bats');
    try {
      if (!statSync(entry).isFile()) continue;
    } catch {
      continue;
    }
    let resolved;
    try {
      resolved = realpathSync(entry);
    } catch {
      resolved = entry;
    }
    let ancestor = dirname(resolved);
    for (let depth = 0; depth < 8; depth += 1) {
      for (const location of BATS_PREPROCESS_LOCATIONS) {
        const candidate = join(ancestor, location);
        try {
          if (statSync(candidate).isFile()) return { path: candidate, root: ancestor };
        } catch { /* keep walking ancestors */ }
      }
      const parent = dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
  }
  return null;
}

/**
 * Probe for a working bats and its preprocessor. `bats --version` proves the
 * runner exists; batsPreprocessPath proves the parse-only transform the
 * check needs is installed beside it. Either absence prints SKIP.
 */
export function batsPreflight(spawn = spawnSync, pathEnv = process.env.PATH) {
  const probe = spawn('bats', ['--version'], { encoding: 'utf8', timeout: 15000 });
  if (probe.error || probe.signal || probe.status !== 0) {
    return { ok: false, reason: 'bats is unavailable or did not run; changed .bats files cannot be syntax-checked locally' };
  }
  const preprocess = batsPreprocessPath(pathEnv);
  if (preprocess === null) {
    return { ok: false, reason: 'bats is installed but bats-preprocess was not found beside it; changed .bats files cannot be syntax-checked locally' };
  }
  return { ok: true, preprocess };
}

/**
 * Syntax-check changed .bats files by running bats' own preprocessor — a
 * pure text transform that never executes the suite — and parsing the
 * emitted bash with `bash -n`. One file at a time keeps the diagnostic
 * pointed at the failing path, matching the perl/node/powershell checks.
 * BATS_ROOT/BATS_LIBDIR point the preprocessor at the library tree beside
 * the resolved install, and CHECK_BATS_COMMENT_COMMANDS applies the same
 * tag validation bats-exec-file enables, so an invalid `# bats test_tags=`
 * comment fails exactly as it would under `bats` itself.
 */
export function runBatsSyntaxCheck(root, files, preprocess, spawn = spawnSync) {
  for (const path of files) {
    // bash runs the preprocessor explicitly: the script is bash by contract
    // (bats itself cannot run without it) and this never depends on the
    // install's exec bits.
    const transformed = spawn('bash', [preprocess.path, `./${path}`], {
      cwd: root, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, BATS_ROOT: preprocess.root, BATS_LIBDIR: 'lib', CHECK_BATS_COMMENT_COMMANDS: '1' },
    });
    if (transformed.error || transformed.signal || transformed.status !== 0) {
      if (transformed.stdout) console.log(transformed.stdout.trimEnd());
      if (transformed.stderr) console.error(transformed.stderr.trimEnd());
      if (transformed.error) console.error(transformed.error.message);
      console.log(`FAIL bats syntax check: ${path}`);
      return false;
    }
    const parsed = spawn('bash', ['-n'], {
      cwd: root, encoding: 'utf8', timeout: 120000, input: transformed.stdout,
    });
    if (parsed.error || parsed.signal || parsed.status !== 0) {
      if (parsed.stdout) console.log(parsed.stdout.trimEnd());
      if (parsed.stderr) console.error(parsed.stderr.trimEnd());
      if (parsed.error) console.error(parsed.error.message);
      console.log(`FAIL bats syntax check: ${path}`);
      return false;
    }
  }
  console.log('PASS bats syntax check');
  return true;
}

/**
 * Reduce JSONC text to the strict JSON JSON.parse reads: drop a leading
 * BOM, line and block comments, and commas that only precede a closing
 * brace or bracket. String literals — escapes included — pass through
 * verbatim, so "http://x" and ",}" inside quotes survive. A comma is
 * dropped only when the last significant character emitted is not one of
 * `{`, `[`, `:` or `,` itself, so `[,]`, `{,}` and `[1,,]` still fail
 * instead of being silently repaired into valid JSON. Parse-error
 * positions in the result refer to the normalized text, which stays
 * line-aligned because comments are removed without touching newlines.
 */
export function normalizeJsonc(text) {
  const source = typeof text === 'string' ? text : String(text);
  // Pass 1: strip a leading BOM and every comment, copying string
  // literals whole so comment markers inside them are never seen.
  let stripped = '';
  let i = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  const n = source.length;
  while (i < n) {
    const c = source[i];
    if (c === '"') {
      let j = i + 1;
      while (j < n) {
        const d = source[j];
        if (d === '\\') { j += 2; continue; }
        if (d === '"') { j += 1; break; }
        j += 1;
      }
      stripped += source.slice(i, j);
      i = j;
      continue;
    }
    if (c === '/' && source[i + 1] === '/') {
      const newline = source.indexOf('\n', i + 2);
      i = newline === -1 ? n : newline;
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    stripped += c;
    i += 1;
  }
  // Pass 2: drop trailing commas — a comma whose next non-space character
  // closes the container AND which follows a completed value.
  let out = '';
  let lastSignificant = '';
  i = 0;
  const m = stripped.length;
  while (i < m) {
    const c = stripped[i];
    if (c === '"') {
      let j = i + 1;
      while (j < m) {
        const d = stripped[j];
        if (d === '\\') { j += 2; continue; }
        if (d === '"') { j += 1; break; }
        j += 1;
      }
      out += stripped.slice(i, j);
      lastSignificant = '"';
      i = j;
      continue;
    }
    if (c === ',') {
      let j = i + 1;
      while (j < m && /\s/.test(stripped[j])) j += 1;
      if ((stripped[j] === '}' || stripped[j] === ']') && !'{[,:'.includes(lastSignificant)) {
        i += 1;
        continue;
      }
    }
    out += c;
    if (!/\s/.test(c)) lastSignificant = c;
    i += 1;
  }
  return out;
}

/**
 * Strict-parse changed .json, .webmanifest and .tsbuildinfo files with
 * JSON.parse — the same grammar tscCachePaths already applies to
 * tsconfig.json and sync-plan's checkSyntax applies to fleet machinery,
 * the grammar the Web App Manifest spec requires of
 * `application/manifest+json`, and the format every TypeScript
 * incremental-build record is written in — so a failure is a real break
 * for package.json, manifests, schemas, registries, the PWA manifest the
 * web UI ships and tracked build-info files like
 * src/web-ui/tsconfig.minimal.tsbuildinfo. Files whose own tool parses
 * JSON-with-comments instead — tsconfig and jsconfig files, deno.json,
 * .vscode *.json and *.code-snippets (JSONC_TOLERANT_FILE) — are normalized by
 * normalizeJsonc first, so a legal comment or trailing comma in one of
 * those configs no longer fails a file tsc or the editor accepts. No
 * external interpreter is needed, so unlike the Python and shell checks
 * there is no preflight or SKIP path; every failing path is named with
 * its parse error.
 */
export function runJsonSyntaxCheck(root, files, read = readFileSync) {
  const failures = [];
  for (const path of files) {
    try {
      const text = read(resolve(root, path), 'utf8');
      JSON.parse(JSONC_TOLERANT_FILE.test(path) ? normalizeJsonc(text) : text);
    } catch (error) {
      failures.push(`${path}: ${error.message}`);
    }
  }
  if (failures.length) {
    for (const failure of failures) console.error(`FAIL json syntax check: ${failure}`);
    return false;
  }
  console.log('PASS json syntax check');
  return true;
}

/**
 * Strict-parse changed .jsonl files one line at a time with JSON.parse — the
 * line-delimited JSON grammar every jobs ledger, fixture corpus, benchmark
 * record and bridge-evidence file in the repo is written in, and the grammar
 * each ledger's own readers apply per line. A line must be one complete JSON
 * value; blank lines — including the empty tail a trailing newline leaves —
 * carry no record and are skipped, matching how the ledgers' readers filter
 * them. Any JSON value parses (the grammar admits scalars and arrays, not
 * only objects). Like the .json check there is no preflight or SKIP path;
 * each failing path is named with its 1-based line number and parse error,
 * capped at eight errors per file so one corrupt ledger cannot flood the log.
 */
export function runJsonlSyntaxCheck(root, files, read = readFileSync) {
  const failures = [];
  for (const path of files) {
    let text;
    try {
      text = read(resolve(root, path), 'utf8');
    } catch (error) {
      failures.push(`${path}: ${error.message}`);
      continue;
    }
    let reported = 0;
    let extra = 0;
    for (const [index, line] of text.split('\n').entries()) {
      if (!line.trim()) continue;
      try {
        JSON.parse(line);
      } catch (error) {
        if (reported < 8) {
          failures.push(`${path}:${index + 1}: ${error.message}`);
          reported += 1;
        } else {
          extra += 1;
        }
      }
    }
    if (extra) failures.push(`${path}: ${extra} more malformed line${extra === 1 ? '' : 's'}`);
  }
  if (failures.length) {
    for (const failure of failures) console.error(`FAIL jsonl syntax check: ${failure}`);
    return false;
  }
  console.log('PASS jsonl syntax check');
  return true;
}

/**
 * The dependency sections package-lock.json's root entry mirrors from
 * package.json — npm writes packages[''].<section> verbatim when it
 * records the manifest, so a name→specifier map compare is the same
 * consistency verdict `npm ci` renders before it installs.
 */
const LOCK_DEP_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
/** Drift lines printed before the remainder collapses to a count. */
const LOCK_DRIFT_MAX_LINES = 12;

function isJsonObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * One dependency section's manifest↔lock mirror compare. `pkg`/`lock`
 * are the raw section values (undefined when absent — an absent section
 * declares nothing). Every asymmetry is drift `npm ci` rejects: a spec
 * the manifest declares that the lock root does not record, a spec the
 * lock root records that the manifest no longer declares, or the same
 * name pinned to different specifiers on the two sides.
 */
function depSectionDrift(failures, section, pkgValue, lockValue) {
  const specs = (value, side) => {
    if (value === undefined) return new Map();
    if (!isJsonObject(value)) {
      failures.push(`${side} ${section} is not an object`);
      return null;
    }
    const map = new Map();
    for (const [name, spec] of Object.entries(value)) {
      if (typeof spec !== 'string') {
        failures.push(`${side} ${section}.${name} spec is not a string`);
        return null;
      }
      map.set(name, spec);
    }
    return map;
  };
  const pkgSpecs = specs(pkgValue, 'package.json');
  const lockSpecs = specs(lockValue, "package-lock.json packages['']");
  if (pkgSpecs === null || lockSpecs === null) return;
  for (const [name, spec] of pkgSpecs) {
    if (!lockSpecs.has(name)) failures.push(`${section}.${name} declared in package.json but absent from the lock root`);
    else if (lockSpecs.get(name) !== spec) failures.push(`${section}.${name} spec drift: package.json "${spec}" vs lock "${lockSpecs.get(name)}"`);
  }
  for (const name of lockSpecs.keys()) {
    if (!pkgSpecs.has(name)) failures.push(`${section}.${name} recorded in the lock root but absent from package.json`);
  }
}

/**
 * bundleDependencies/bundledDependencies are name lists, not spec
 * maps — npm records them on the lock root as `bundleDependencies`.
 * Compared as sorted name sets so ordering never false-fails; the
 * pkg side accepts either spelling (they are aliases).
 */
function bundleDrift(failures, pkgValue, lockValue) {
  const names = (value, side) => {
    if (value === undefined) return new Set();
    if (!Array.isArray(value) || value.some((name) => typeof name !== 'string')) {
      failures.push(`${side} bundleDependencies is not a string array`);
      return null;
    }
    return new Set(value);
  };
  const pkgNames = names(pkgValue ?? undefined, 'package.json');
  const lockNames = names(lockValue, "package-lock.json packages['']");
  if (pkgNames === null || lockNames === null) return;
  for (const name of pkgNames) {
    if (!lockNames.has(name)) failures.push(`bundleDependencies.${name} declared in package.json but absent from the lock root`);
  }
  for (const name of lockNames) {
    if (!pkgNames.has(name)) failures.push(`bundleDependencies.${name} recorded in the lock root but absent from package.json`);
  }
}

/**
 * package.json ↔ package-lock.json dependency consistency — the install
 * verdict `npm ci` renders ("your package.json and package-lock.json
 * are in sync") that no grammar step covered: the .json check proves
 * each file parses, and the version-sync check compares version
 * fields, but a dependency edit that never ran `npm install` leaves
 * the lock's packages[''] mirror stale and passes every local check
 * green until CI's first `npm ci` fails — or worse, an `npm install`
 * elsewhere silently resolves the drift. The lock root mirrors the
 * manifest's declared specifiers verbatim, so the check is a pure
 * JSON compare of the two files' name→spec maps (plus the
 * bundleDependencies name list) — no npm invocation, no network, no
 * node_modules read. It runs when either manifest changes (or is
 * deleted — an absent manifest fails `npm ci` the same way). A
 * missing or unparseable file, a lock with no packages[''] object,
 * or a non-string spec is drift too: the check fails closed rather
 * than skip, matching every sibling verdict. Locked resolved versions
 * and integrity hashes are npm's own bookkeeping — only the declared
 * specifiers are compared, so a lock regenerated by any npm version
 * passes.
 */
export function runLockfileConsistencyCheck(root, read = readFileSync) {
  const failures = [];
  const load = (path) => {
    try {
      return { doc: JSON.parse(read(resolve(root, path), 'utf8')) };
    } catch (error) {
      return { error: `${path}: ${error instanceof Error ? error.message : String(error)}` };
    }
  };
  const pkg = load('package.json');
  const lock = load('package-lock.json');
  if (pkg.error !== undefined) failures.push(pkg.error);
  if (lock.error !== undefined) failures.push(lock.error);
  if (failures.length === 0) {
    if (!isJsonObject(pkg.doc)) {
      failures.push('package.json: root is not a JSON object');
    } else {
      const rootEntry = isJsonObject(lock.doc) && isJsonObject(lock.doc.packages) ? lock.doc.packages[''] : undefined;
      if (!isJsonObject(rootEntry)) {
        failures.push("package-lock.json: packages[''] root entry is missing or not an object");
      } else {
        for (const section of LOCK_DEP_SECTIONS) {
          depSectionDrift(failures, section, pkg.doc[section], rootEntry[section]);
        }
        bundleDrift(failures, pkg.doc.bundleDependencies ?? pkg.doc.bundledDependencies, rootEntry.bundleDependencies);
      }
    }
  }
  if (failures.length) {
    for (const failure of failures.slice(0, LOCK_DRIFT_MAX_LINES)) {
      console.error(`FAIL lockfile consistency check: ${failure}`);
    }
    if (failures.length > LOCK_DRIFT_MAX_LINES) {
      console.error(`FAIL lockfile consistency check: … and ${failures.length - LOCK_DRIFT_MAX_LINES} more drift(s)`);
    }
    return false;
  }
  console.log('PASS lockfile consistency check');
  return true;
}

/**
 * The .b64 payload — ASCII whitespace removed, since Node's base64
 * decoder skips it and the corpus wraps long payloads across lines —
 * must be canonical base64: the fixture readers Buffer.from(...,
 * 'base64') the file and the strictest assert the decode re-encodes to
 * the same text, so a payload that only decodes leniently — stray
 * characters the decoder skips, missing padding, non-canonical trailing
 * bits — fails the same way here. Each violated rule is named; an empty
 * payload is a failure too (the file carries no record).
 */
function base64PayloadFailure(compact) {
  if (compact === '') return 'the payload is empty';
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return 'contains characters outside the canonical base64 alphabet';
  if (compact.length % 4 !== 0) return 'length is not a multiple of 4 characters';
  if (Buffer.from(compact, 'base64').toString('base64') !== compact) {
    return 'does not round-trip: decoding and re-encoding changes the text';
  }
  return null;
}

/**
 * The trimmed .hex payload must be an even-length run of hexadecimal
 * digits — the whole-byte encoding Buffer.from(..., 'hex') readers apply.
 * Node's hex decoder stops silently at the first non-hex pair, so an
 * invalid character or an odd length would decode to truncated bytes
 * without any reader error; the grammar check fails it here instead.
 * What the bytes mean (the current fixtures are UTF-8 JSON) is the
 * consumer's contract, not the file format's, so it stays unchecked.
 */
function hexPayloadFailure(compact) {
  if (compact === '') return 'the payload is empty';
  if (!/^[0-9a-fA-F]+$/.test(compact)) return 'contains characters outside the hexadecimal alphabet';
  if (compact.length % 2 !== 0) return 'length is odd — hex encodes whole bytes';
  return null;
}

/**
 * Encoded-payload check for changed .b64 and .hex files — the repo's
 * encoded fixture corpora (.b64 payloads under test/fixtures and the
 * workplan receipt fixtures), the only structured file types no other
 * grammar step reads. .b64 holds base64 text, line-wrapped where long —
 * the decoder skips ASCII whitespace, so the check strips it and then
 * requires the canonical form (the decode re-encodes to itself). .hex
 * holds a contiguous even-length hexadecimal run — the hex decoder
 * stops at the first non-hex byte, so whitespace there is corruption,
 * not wrapping. Like the .jsonl check there is no preflight or SKIP
 * path; the check needs no external tool. Each failing path is named
 * with the rule it broke.
 */
export function runEncodedPayloadCheck(root, files, read = readFileSync) {
  const failures = [];
  for (const path of files) {
    let text;
    try {
      text = read(resolve(root, path), 'utf8');
    } catch (error) {
      failures.push(`${path}: ${error.message}`);
      continue;
    }
    if (/\.b64$/i.test(path)) {
      const failure = base64PayloadFailure(text.replace(/[ \t\r\n\f\v]+/g, ''));
      if (failure !== null) failures.push(`${path}: ${failure}`);
    } else {
      const failure = hexPayloadFailure(text.trim());
      if (failure !== null) failures.push(`${path}: ${failure}`);
    }
  }
  if (failures.length) {
    for (const failure of failures) console.error(`FAIL encoded payload check: ${failure}`);
    return false;
  }
  console.log('PASS encoded payload check');
  return true;
}

/**
 * One sha256sum record line: an optional GNU escape backslash (the marker
 * `sha256sum` prefixes a line with when the filename carries a newline or
 * backslash), exactly 64 hexadecimal digest characters — the width
 * SHA256SUMS pins — one space, the mode character (' ' text, '*' binary),
 * then a filename that holds at least one non-whitespace character. Case
 * is free on the digest: `shasum -c` accepts upper and lower hex alike,
 * so the check does too rather than enforce a canonical form no consumer
 * requires. A line that is blank or starts with '#' is not a record at
 * all — the staging manifests annotate their pins with `##` comments and
 * blank separators, and neither is record-shaped, so both are skipped
 * the way the .jsonl check skips blank lines. Every other line must be a
 * record: a pasted short digest, a dropped mode character, a stray word
 * or a truncated tail all break the grammar the `-c` consumers parse.
 */
const SHA256SUMS_RECORD = /^\\?[0-9a-fA-F]{64} [ *]\s*\S/;

/**
 * Checksum-manifest grammar check for changed SHA256SUMS files — the only
 * structured file type whose name carries no extension the per-type rules
 * read. Like the .jsonl check there is no preflight or SKIP path; the
 * grammar is parsed in-process. Each non-blank, non-comment line must be
 * a sha256sum record; a file with no records at all is a failure too —
 * an empty or comments-only manifest pins nothing. Existence and digest
 * correctness of the referenced files are deliberately NOT checked:
 * manifests legitimately name files outside the diff (and the staging
 * notes reference paths relative to roots other than their own), so a
 * `-c`-style verdict would fail files whose records are well-formed.
 */
export function runSumsManifestCheck(root, files, read = readFileSync) {
  const failures = [];
  for (const path of files) {
    let text;
    try {
      text = read(resolve(root, path), 'utf8');
    } catch (error) {
      failures.push(`${path}: ${error.message}`);
      continue;
    }
    let records = 0;
    let reported = 0;
    let extra = 0;
    for (const [index, line] of text.split('\n').entries()) {
      if (!line.trim() || /^\s*#/.test(line)) continue;
      if (SHA256SUMS_RECORD.test(line)) {
        records += 1;
        continue;
      }
      if (reported < 8) {
        failures.push(`${path}:${index + 1}: not a sha256sum record — expected "<64-hex-digest> <mode><filename>"`);
        reported += 1;
      } else {
        extra += 1;
      }
    }
    if (records === 0) failures.push(`${path}: carries no checksum records`);
    if (extra) failures.push(`${path}: ${extra} more malformed line${extra === 1 ? '' : 's'}`);
  }
  if (failures.length) {
    for (const failure of failures) console.error(`FAIL sums manifest check: ${failure}`);
    return false;
  }
  console.log('PASS sums manifest check');
  return true;
}

// ElementTree is the well-formedness grammar plutil, site generators and
// SVG renderers all enforce on XML-family files: one interpreter run covers
// the batch and the first parse error fails the check. A .plist has three
// encodings and only the XML one starts with "<" (after an optional BOM or
// whitespace), so binary and OpenStep ASCII plists — comments and all —
// skip the parser instead of failing it; a .xml or .svg that is not XML at
// all must parse. A .plist.in launchd template is always XML text — its
// __PLACEHOLDER__ values only substitute inside elements — so it parses
// unconditionally (the .plist suffix sniff does not match it). Named HTML
// entities like &nbsp; are undefined in XML and fail; that strictness is
// deliberate — the file is malformed XML even where browsers render it
// leniently.
const XML_SYNTAX_CHECK = `import sys
import xml.etree.ElementTree as ET

for path in sys.argv[1:]:
    if path.lower().endswith(".plist"):
        with open(path, "rb") as fh:
            head = fh.read(512).lstrip()
        if head.startswith(b"\\xef\\xbb\\xbf"):
            head = head[3:].lstrip()
        if head and not head.startswith(b"<"):
            continue
    try:
        ET.parse(path)
    except Exception as exc:
        print(f"{path}: {exc}", file=sys.stderr)
        sys.exit(1)
`;

/** Syntax-check changed XML-family files (.xml, .plist, .plist.in, .svg); false on any interpreter or parse failure. */
export function runXmlSyntaxCheck(root, files, spawn = spawnSync) {
  const result = spawn('python3', ['-c', XML_SYNTAX_CHECK, ...files], {
    cwd: root, encoding: 'utf8', timeout: 120000,
  });
  if (result.status !== 0) {
    if (result.stdout) console.log(result.stdout.trimEnd());
    if (result.stderr) console.error(result.stderr.trimEnd());
    if (result.error) console.error(result.error.message);
    console.log('FAIL xml syntax check');
    return false;
  }
  console.log('PASS xml syntax check');
  return true;
}

/** Probe for a working rustfmt; the Tauri desktop broker under desktop/src-tauri is Rust. */
export function rustPreflight(spawn = spawnSync) {
  const probe = spawn('rustfmt', ['--version'], { encoding: 'utf8', timeout: 15000 });
  if (probe.error || probe.signal || probe.status !== 0) {
    return { ok: false, reason: 'rustfmt is unavailable or did not run; changed .rs files cannot be syntax-checked locally' };
  }
  return { ok: true };
}

// rustfmt parses the whole file before it emits anything, so --emit stdout is
// a pure syntax check: it writes nothing back, enforces no formatting, and
// fails only on parse errors. skip_children keeps a crate-root file from
// descending into its out-of-line modules. Edition 2021 matches
// desktop/src-tauri/Cargo.toml and the CI rustfmt invocation. Stdout is
// discarded — the formatted text can be large and is never a diagnostic.
const RUSTFMT_SYNTAX_ARGS = ['--edition', '2021', '--config', 'skip_children=true', '--emit', 'stdout'];

/** Syntax-check changed .rs files with rustfmt's parser; returns false on any parse failure. */
export function runRustSyntaxCheck(root, files, spawn = spawnSync) {
  for (const path of files) {
    const result = spawn('rustfmt', [...RUSTFMT_SYNTAX_ARGS, path], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], timeout: 120000,
    });
    if (result.error || result.signal || result.status !== 0) {
      if (result.stderr) console.error(String(result.stderr).trimEnd());
      if (result.error) console.error(result.error.message);
      console.log(`FAIL rust syntax check: ${path}`);
      return false;
    }
  }
  console.log('PASS rust syntax check');
  return true;
}

/** Probe for a working swiftc; tools/custody and tools/desktop-operator are Swift. */
export function swiftPreflight(spawn = spawnSync) {
  const probe = spawn('swiftc', ['--version'], { encoding: 'utf8', timeout: 15000 });
  if (probe.error || probe.signal || probe.status !== 0) {
    return { ok: false, reason: 'swiftc is unavailable or did not run; changed .swift files cannot be syntax-checked locally' };
  }
  return { ok: true };
}

// `swiftc -parse` runs only the parser stage: no type checking, no module
// resolution, no output files — the same grammar step `swift build` applies
// first, so a failure here is a failure there. One spawn per file keeps the
// diagnostic pointed at the failing path, matching the node check.
export function runSwiftSyntaxCheck(root, files, spawn = spawnSync) {
  for (const path of files) {
    const result = spawn('swiftc', ['-parse', path], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], timeout: 120000,
    });
    if (result.error || result.signal || result.status !== 0) {
      if (result.stderr) console.error(String(result.stderr).trimEnd());
      if (result.error) console.error(result.error.message);
      console.log(`FAIL swift syntax check: ${path}`);
      return false;
    }
  }
  console.log('PASS swift syntax check');
  return true;
}

/**
 * Preflight for the custody package compile check. Three honest gates,
 * each a SKIP rather than a FAIL because none is the diff's fault:
 * the package links Security, LocalAuthentication, CryptoKit and IOKit
 * and declares `platforms: [.macOS(.v13)]`, so it can only build on
 * macOS; `tools/custody/Package.swift` must exist (a diff that removed
 * the manifest leaves no package to check); and the `swift` driver —
 * not just swiftc — must run, since `swift build` is the command.
 */
export function custodyPackagePreflight(root, spawn = spawnSync, platform = process.platform, exists = existsSync) {
  if (platform !== 'darwin') {
    return { ok: false, reason: 'the custody package links macOS-only frameworks (Security, LocalAuthentication, CryptoKit, IOKit) and builds only on macOS' };
  }
  if (!exists(join(root, 'tools/custody/Package.swift'))) {
    return { ok: false, reason: 'tools/custody/Package.swift is absent; there is no package to compile-check' };
  }
  const probe = spawn('swift', ['--version'], { encoding: 'utf8', timeout: 15000 });
  if (probe.error || probe.signal || probe.status !== 0) {
    return { ok: false, reason: 'the swift toolchain is unavailable or did not run; the custody package cannot be compile-checked locally' };
  }
  return { ok: true };
}

// The whole package plus its test bundle: CustodyCore (every rule that
// decides what may be signed or handed out), CustodySecurity (the
// metadata-only ACL adapter), the ashlr-custody executable and
// CustodyCoreTests — the same compile custody.yml's `swift test` lane
// performs before it runs the tests. Executing the tests stays with
// that lane: the suite asserts live Keychain/Security framework
// behavior whose verdict differs by host OS and SDK
// (ReauthorizationPlatformTests check real ACL semantics), so a local
// `swift test` would fail diffs for pre-existing environmental drift —
// while this compile is deterministic for a given toolchain.
const CUSTODY_PACKAGE_BUILD_ARGS = ['build', '--package-path', 'tools/custody', '--build-tests'];
const CUSTODY_PACKAGE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Compile the custody package and its test bundle; returns false on any
 * build failure. Output stays buffered — a pass prints only the PASS
 * line like every other check, and a failure surfaces SwiftPM's own
 * diagnostics so the `error:` lines name the file and line.
 */
export function runCustodyPackageCheck(root, spawn = spawnSync) {
  const result = spawn('swift', CUSTODY_PACKAGE_BUILD_ARGS, {
    cwd: root, encoding: 'utf8', timeout: CUSTODY_PACKAGE_TIMEOUT_MS, killSignal: 'SIGKILL',
  });
  if (result.error || result.signal || result.status !== 0) {
    if (result.error?.code === 'ETIMEDOUT') {
      console.log(`FAIL custody package compile check timed out after ${CUSTODY_PACKAGE_TIMEOUT_MS / 1000}s`);
    } else {
      if (result.stderr) console.error(String(result.stderr).trimEnd());
      if (result.error) console.error(result.error.message);
      console.log('FAIL custody package compile check');
    }
    return false;
  }
  console.log('PASS custody package compile check');
  return true;
}

/**
 * .yaml/.yml, .cff and .toml files — GitHub workflows, dependabot, codecov,
 * socket, the pnpm workspace and lock manifests, agent-network, lexicon
 * and cliff configs, CITATION.cff, Cargo.toml — are consumed by parsers a
 * text diff can never prove. `yaml` and `smol-toml` are already bundled
 * dependencies, so the grammar steps use the same parsers the codebase
 * itself ships, but they run in a child node process: a top-level import
 * here would keep this script from loading at all when node_modules is
 * absent, while the preflight reports that case as SKIP like the ESLint
 * and docs checks.
 * Bare specifiers resolve against the spawned cwd (the repo root), which
 * is where npm ci and install:worktree place the packages.
 */
export function parserPackagePreflight(root, pkg, exists = existsSync) {
  if (exists(resolve(root, 'node_modules', pkg, 'package.json'))) {
    return { ok: true };
  }
  return { ok: false, reason: `node_modules/${pkg}/package.json is absent; run npm ci to restore it` };
}

// Both child scripts walk argv files, parse each with the bundled parser,
// print `path: <first diagnostic line>` per failure and exit 1 on any.
// yaml's parseAllDocuments checks every document of a multi-document file
// and treats duplicate keys as errors — the same rejections GitHub's
// workflow parser and pnpm apply; its diagnostics already carry
// "at line L, column C". Default-import + destructure keeps the import
// working whether the package resolves to its ESM or CJS build. smol-toml
// errors expose line/column fields its message omits, so the toml script
// appends them. Each file reports at most 8 yaml errors.
const YAML_SYNTAX_CHECK = `import { readFileSync } from 'node:fs';
import pkg from 'yaml';
const { parseAllDocuments } = pkg;
const firstLine = (error) => String(error && error.message ? error.message : error).split('\\n')[0];
let failed = false;
for (const path of process.argv.slice(1)) {
  const errors = [];
  try {
    for (const doc of parseAllDocuments(readFileSync(path, 'utf8'))) errors.push(...doc.errors);
  } catch (error) {
    errors.push(error);
  }
  for (const error of errors.slice(0, 8)) console.error(path + ': ' + firstLine(error));
  if (errors.length > 8) console.error(path + ': ' + (errors.length - 8) + ' more errors');
  if (errors.length) failed = true;
}
process.exit(failed ? 1 : 0);
`;

/** Syntax-check changed .yaml/.yml/.cff files with the bundled yaml parser; false on any parse failure. */
export function runYamlSyntaxCheck(root, files, spawn = spawnSync) {
  const result = spawn(process.execPath, ['--input-type=module', '-e', YAML_SYNTAX_CHECK, ...files], {
    cwd: root, encoding: 'utf8', timeout: 120000,
  });
  if (result.status !== 0) {
    if (result.stdout) console.log(result.stdout.trimEnd());
    if (result.stderr) console.error(result.stderr.trimEnd());
    if (result.error) console.error(result.error.message);
    console.log('FAIL yaml syntax check');
    return false;
  }
  console.log('PASS yaml syntax check');
  return true;
}

/**
 * Changed workflow and composite-action YAML gets its `run:` blocks parsed
 * under the shell the runner resolves — the yaml grammar check proves the
 * file parses but says nothing about the shell payloads inside, so a
 * malformed `run:` script only surfaced as a red hosted run. The child
 * script owns extraction, shell resolution and the `bash -n` /
 * Language.Parser.ParseFile verdicts, printing FAIL lines per broken block
 * and SKIP notes for steps whose shell cannot be proven locally; this
 * wrapper relays its report like the realio lane check does.
 */
export function runWorkflowRunCheck(root, files, spawn = spawnSync) {
  const result = spawn(process.execPath, ['scripts/workflow-run-check.mjs', ...files], {
    cwd: root, encoding: 'utf8', timeout: 300000, maxBuffer: 16 * 1024 * 1024,
  });
  if (result.stdout) console.log(result.stdout.trimEnd());
  if (result.stderr) console.error(result.stderr.trimEnd());
  if (result.error) console.error(result.error.message);
  if (result.status !== 0) {
    console.log('FAIL workflow run-block check');
    return false;
  }
  return true;
}

/**
 * `.mdc` files are agent rule files (Cursor rules under .cursor/rules/)
 * whose optional YAML frontmatter — the `---` fenced block the rule
 * loader reads for description/globs/alwaysApply — no other gate step
 * parses: eslint's JS/TS globs, the markdown docs check's curated list and
 * every tsconfig skip them, and the markdown body itself has no grammar
 * worth a step. A file that opens with a `---` line promises frontmatter:
 * an unterminated fence or a block the yaml parser rejects fails here,
 * the same rejection the loader's own YAML read applies. Files without a
 * leading fence are plain markdown and pass untouched. The child shares
 * the yaml package and its SKIP preflight with the .yaml/.yml/.cff check.
 */
const MDC_SYNTAX_CHECK = `import { readFileSync } from 'node:fs';
import pkg from 'yaml';
const { parseAllDocuments } = pkg;
const firstLine = (error) => String(error && error.message ? error.message : error).split('\\n')[0];
const FENCE = /^---[ \\t]*$/;
const CLOSE = /^(?:---|\\.\\.\\.)[ \\t]*$/;
let failed = false;
for (const path of process.argv.slice(1)) {
  const errors = [];
  try {
    const lines = readFileSync(path, 'utf8').replace(/^\\uFEFF/, '').split('\\n').map((line) => line.replace(/\\r$/, ''));
    if (FENCE.test(lines[0] ?? '')) {
      let close = -1;
      for (let index = 1; index < lines.length; index += 1) {
        if (CLOSE.test(lines[index] ?? '')) { close = index; break; }
      }
      if (close === -1) {
        errors.push(new Error('unterminated frontmatter fence'));
      } else {
        const frontmatter = lines.slice(1, close).join('\\n');
        for (const doc of parseAllDocuments(frontmatter)) errors.push(...doc.errors);
      }
    }
  } catch (error) {
    errors.push(error);
  }
  for (const error of errors.slice(0, 8)) console.error(path + ': ' + firstLine(error));
  if (errors.length > 8) console.error(path + ': ' + (errors.length - 8) + ' more errors');
  if (errors.length) failed = true;
}
process.exit(failed ? 1 : 0);
`;

/** Syntax-check changed .mdc agent-rule files' YAML frontmatter; false on any parse failure. */
export function runMdcSyntaxCheck(root, files, spawn = spawnSync) {
  const result = spawn(process.execPath, ['--input-type=module', '-e', MDC_SYNTAX_CHECK, ...files], {
    cwd: root, encoding: 'utf8', timeout: 120000,
  });
  if (result.status !== 0) {
    if (result.stdout) console.log(result.stdout.trimEnd());
    if (result.stderr) console.error(result.stderr.trimEnd());
    if (result.error) console.error(result.error.message);
    console.log('FAIL mdc frontmatter syntax check');
    return false;
  }
  console.log('PASS mdc frontmatter syntax check');
  return true;
}

const TOML_SYNTAX_CHECK = `import { readFileSync } from 'node:fs';
import pkg from 'smol-toml';
const { parse } = pkg;
let failed = false;
for (const path of process.argv.slice(1)) {
  try {
    parse(readFileSync(path, 'utf8'));
  } catch (error) {
    const message = String(error && error.message ? error.message : error).split('\\n')[0];
    const pos = error && Number.isInteger(error.line) ? ' at line ' + error.line + ', column ' + error.column : '';
    console.error(path + ': ' + message + pos);
    failed = true;
  }
}
process.exit(failed ? 1 : 0);
`;

/** Syntax-check changed .toml files and Cargo.lock manifests with the bundled smol-toml parser; false on any parse failure. */
export function runTomlSyntaxCheck(root, files, spawn = spawnSync) {
  const result = spawn(process.execPath, ['--input-type=module', '-e', TOML_SYNTAX_CHECK, ...files], {
    cwd: root, encoding: 'utf8', timeout: 120000,
  });
  if (result.status !== 0) {
    if (result.stdout) console.log(result.stdout.trimEnd());
    if (result.stderr) console.error(result.stderr.trimEnd());
    if (result.error) console.error(result.error.message);
    console.log('FAIL toml syntax check');
    return false;
  }
  console.log('PASS toml syntax check');
  return true;
}

/**
 * The CSS grammar step uses lightningcss — the parser Vite bundles for the
 * web-ui build — resolved through vite's own dependency closure. pnpm keeps
 * transitive packages out of the root node_modules, so the check anchors
 * require resolution at vite's real manifest path rather than probing
 * node_modules/lightningcss directly; npm's flat layout resolves the same
 * way. esbuild's CSS parser was rejected for this step: it recovers from
 * nearly every malformed construct and would only ever catch an
 * unterminated comment, while lightningcss enforces the grammar vite
 * applies (errorRecovery stays off, so the first real error fails).
 */
export function cssParserPreflight(root, exists = existsSync) {
  const viteManifest = resolve(root, 'node_modules/vite/package.json');
  if (!exists(viteManifest)) {
    return { ok: false, reason: 'node_modules/vite/package.json is absent; run npm ci to restore it' };
  }
  try {
    createRequire(realpathSync(viteManifest)).resolve('lightningcss');
  } catch {
    return { ok: false, reason: 'lightningcss is not resolvable through the installed vite; run npm ci to restore it' };
  }
  return { ok: true };
}

// The child resolves lightningcss the same way the preflight does — through
// vite's real (un-symlinked) manifest — so pnpm's transitive layout and npm's
// flat layout both work. Each file reports its first parse error as
// `path:line:column: message` and the run exits 1 when any file fails.
const CSS_SYNTAX_CHECK = `import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
const req = createRequire(realpathSync(resolve('node_modules/vite/package.json')));
const { transform } = req('lightningcss');
let failed = false;
for (const path of process.argv.slice(1)) {
  try {
    await transform({ filename: path, code: readFileSync(path), errorRecovery: false });
  } catch (error) {
    const loc = error && error.loc && Number.isInteger(error.loc.line)
      ? ':' + error.loc.line + ':' + error.loc.column
      : '';
    const message = String(error && error.message ? error.message : error).split('\\n')[0];
    console.error(path + loc + ': ' + message);
    failed = true;
  }
}
process.exit(failed ? 1 : 0);
`;

/** Syntax-check changed .css files with the vite-bundled lightningcss parser; false on any parse failure. */
export function runCssSyntaxCheck(root, files, spawn = spawnSync) {
  const result = spawn(process.execPath, ['--input-type=module', '-e', CSS_SYNTAX_CHECK, ...files], {
    cwd: root, encoding: 'utf8', timeout: 120000,
  });
  if (result.status !== 0) {
    if (result.stdout) console.log(result.stdout.trimEnd());
    if (result.stderr) console.error(result.stderr.trimEnd());
    if (result.error) console.error(result.error.message);
    console.log('FAIL css syntax check');
    return false;
  }
  console.log('PASS css syntax check');
  return true;
}

/**
 * Vitest `.snap` snapshot modules are `exports[`name`] = <serialized>;`
 * statement lists — JavaScript that eslint's lintFiles glob and the
 * tsconfig include both skip, so a hand edit or a merge-conflict marker
 * survives until vitest loads the suite. `node --check` refuses the unknown
 * extension, but node's script parser is available in-process through
 * `vm.Script`, so like the JSON check there is no preflight or SKIP path.
 * The error stack's first line already carries `path:line`. A parseable
 * snapshot can still be semantically stale, so selectChangedFiles also
 * resolves each `__snapshots__` module to its owning suite and the
 * changed unit/web suite runs give that suite the verdict a touched
 * `.test.ts` gets.
 */
export function runSnapSyntaxCheck(root, files, read = readFileSync) {
  const failures = [];
  for (const path of files) {
    try {
      new Script(read(resolve(root, path), 'utf8'), { filename: path });
    } catch (error) {
      const stack = typeof error?.stack === 'string' ? error.stack.split('\n') : [];
      const where = stack[0]?.startsWith(`${path}:`) ? stack[0].slice(path.length) : '';
      failures.push(`${path}${where}: ${error.message}`);
    }
  }
  if (failures.length) {
    for (const failure of failures) console.error(`FAIL snap syntax check: ${failure}`);
    return false;
  }
  console.log('PASS snap syntax check');
  return true;
}

/**
 * `.sb` files are macOS Seatbelt (SBPL) sandbox profiles — the GATES-v3
 * confinement boundary the fleet lanes run under (contrib/mac/
 * host-integration/*.sb, contrib/mac/sandbox/*.sb). sandbox-exec compiles a
 * profile at launch; a truncated or garbled one fails inside the launcher,
 * far from the edit that broke it, and no other gate step reads the
 * grammar: eslint's JS/TS globs, every tsconfig include, the shebang
 * buckets and the per-extension parsers all skip it. The language is
 * s-expressions — `(version 1)`, `(allow file-read* (subpath "..."))`,
 * `(deny ...)`, `(define (wp n) ...)`, `(require-all ...)`, regex literals
 * `#"..."` and `;` comments — so the grammar step here is a structural
 * parse: balanced parentheses, terminated string and regex literals, and
 * every top-level form a proper list headed by an atom. Operation names
 * and filter semantics stay unchecked on purpose — SBPL grows new
 * operations and a whitelist would reject valid future profiles; what
 * sandbox-exec's own reader rejects first is exactly what this catches.
 * Like the snap check the parse runs in-process, so there is no preflight
 * or SKIP path.
 */
const SEATBELT_MAX_DEPTH = 1000;

/** First structural error in SBPL text as {line, column, message}, or null. Never throws. */
function seatbeltSyntaxError(text) {
  const tokens = [];
  let i = 0;
  let line = 1;
  let column = 1;
  const length = text.length;
  const space = (c) => c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v' || c === '\n';
  while (i < length) {
    const ch = text[i];
    if (ch === '\n') { line += 1; column = 1; i += 1; continue; }
    if (space(ch)) { column += 1; i += 1; continue; }
    if (ch === ';') {
      while (i < length && text[i] !== '\n') { i += 1; column += 1; }
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ kind: ch, line, column });
      i += 1; column += 1;
      continue;
    }
    const startLine = line;
    const startColumn = column;
    const quoted = ch === '"' ? 'string' : ch === '#' && text[i + 1] === '"' ? 'regex' : null;
    if (quoted !== null) {
      i += quoted === 'regex' ? 2 : 1;
      column += quoted === 'regex' ? 2 : 1;
      let closed = false;
      while (i < length) {
        const c = text[i];
        if (c === '\\') {
          i += 1; column += 1;
          if (i < length) {
            if (text[i] === '\n') { line += 1; column = 1; i += 1; }
            else { i += 1; column += 1; }
          }
          continue;
        }
        if (c === '"') { i += 1; column += 1; closed = true; break; }
        if (c === '\n') { line += 1; column = 1; i += 1; continue; }
        i += 1; column += 1;
      }
      if (!closed) return { line: startLine, column: startColumn, message: `unterminated ${quoted} literal` };
      tokens.push({ kind: quoted, line: startLine, column: startColumn });
      continue;
    }
    while (i < length) {
      const c = text[i];
      if (space(c) || c === '(' || c === ')' || c === ';' || c === '"') break;
      i += 1; column += 1;
    }
    tokens.push({ kind: 'atom', line: startLine, column: startColumn });
  }
  let pos = 0;
  const parse = (depth) => {
    if (depth > SEATBELT_MAX_DEPTH) {
      const tok = tokens[pos];
      return { error: { line: tok ? tok.line : line, column: tok ? tok.column : column, message: `nesting deeper than ${SEATBELT_MAX_DEPTH} levels` } };
    }
    const tok = tokens[pos];
    if (!tok || tok.kind !== '(') {
      if (tok && tok.kind === ')') return { error: { line: tok.line, column: tok.column, message: 'unexpected )' } };
      if (tok) pos += 1;
      return {};
    }
    const open = tok;
    pos += 1;
    const head = tokens[pos];
    if (!head) return { error: { line: open.line, column: open.column, message: 'unclosed list' } };
    if (head.kind === ')') { pos += 1; return {}; }
    if (head.kind !== 'atom') return { error: { line: head.line, column: head.column, message: 'list head must be an atom' } };
    pos += 1;
    while (pos < tokens.length && tokens[pos].kind !== ')') {
      const element = parse(depth + 1);
      if (element.error) return element;
    }
    if (pos >= tokens.length) return { error: { line: open.line, column: open.column, message: 'unclosed list' } };
    pos += 1;
    return {};
  };
  while (pos < tokens.length) {
    if (tokens[pos].kind !== '(') {
      const tok = tokens[pos];
      return { line: tok.line, column: tok.column, message: 'top-level form must be a list' };
    }
    const form = parse(0);
    if (form.error) return form.error;
  }
  return null;
}

/** Syntax-check changed .sb Seatbelt profiles; false on the first structural error per file. */
export function runSeatbeltSyntaxCheck(root, files, read = readFileSync) {
  const failures = [];
  for (const path of files) {
    let text;
    try {
      text = read(resolve(root, path), 'utf8');
    } catch (error) {
      failures.push(`${path}: unreadable (${String(error && error.message ? error.message : error).split('\n')[0]})`);
      continue;
    }
    const error = seatbeltSyntaxError(text);
    if (error) failures.push(`${path}:${error.line}:${error.column}: ${error.message}`);
  }
  if (failures.length) {
    for (const failure of failures) console.error(`FAIL seatbelt syntax check: ${failure}`);
    return false;
  }
  console.log('PASS seatbelt syntax check');
  return true;
}

/**
 * Binary asset containers, parsed in-process like the JSON and snap
 * checks — there is no preflight and no SKIP path. Each validator reads
 * only the container grammar its format's own readers enforce, so a
 * truncated download, a botched binary merge or a hand-edited header
 * fails here instead of shipping a broken image, icon or font:
 *
 *  - PNG: signature, then every chunk's length, type letters, bounds and
 *    CRC-32 (zlib.crc32 over type+data, the check every decoder runs).
 *    IHDR must lead with sane dimensions and a legal bit-depth/color-type
 *    pair, and IEND must close the file — trailing bytes after it are a
 *    spec violation, not a tolerated quirk.
 *  - JPEG: SOI, then the marker walk — standalone markers (TEM, RSTn,
 *    SOI) carry no length, every other marker's segment must fit, SOS
 *    hands off to entropy data where FF00 is a stuffed data byte,
 *    FFD0-FFD7 restart markers are skipped, and the scan ends at EOI
 *    or hands the next real marker (DNL, a further SOS) back to the
 *    outer walk.
 *  - WebP: RIFF header, declared RIFF size equal to the file, and the
 *    chunk walk with RIFF's even-byte padding rule.
 *  - ICO/CUR: little-endian ICONDIR, per-entry offset+length bounds, and
 *    each payload identified as PNG (recursively validated) or a DIB
 *    header size.
 *  - ICNS: 'icns' magic, declared file length equal to the file, and the
 *    back-to-back element walk (element data is not padded).
 *  - TTF/OTF/TTC: sfnt version, table-directory bounds, every table's
 *    offset+length inside the file, and the head table's magicNumber —
 *    the integrity field font tools maintain (checkSumAdjustment is
 *    deliberately not enforced: subsetters legitimately leave it stale
 *    and no shipped consumer reads it). TTC recurses per member font.
 *  - WOFF: header length, table-directory bounds and per-table
 *    offset+stored-length bounds.
 *  - WOFF2: header length, the variable-length table directory (flags,
 *    known-tag index or arbitrary tag, UIntBase128 origLength and
 *    transformLength with the spec's leading-zero, 5-byte and 32-bit
 *    limits, duplicate tags and the loca transformLength==0 rule), then
 *    the brotli stream decompressing to exactly the directory's
 *    uncompressed total — the same check fontTools' reader applies.
 *  - gzip: zlib's own inflate, which validates the header, deflate body
 *    and trailing CRC-32/ISIZE.
 */
const BINARY_U16 = (b, o) => b.readUInt16BE(o);
const BINARY_U16LE = (b, o) => b.readUInt16LE(o);
const BINARY_U32 = (b, o) => b.readUInt32BE(o);
const BINARY_U32LE = (b, o) => b.readUInt32LE(o);
const BINARY_CHUNK_TYPE = /^[A-Za-z][A-Z][A-Za-z]{2}$/;

function binaryPngError(b) {
  if (b.length < 8 || BINARY_U32(b, 0) !== 0x89504e47 || BINARY_U32(b, 4) !== 0x0d0a1a0a) return 'bad signature';
  let off = 8;
  let first = true;
  let sawIend = false;
  while (off < b.length) {
    if (off + 8 > b.length) return `truncated chunk header at ${off}`;
    const len = BINARY_U32(b, off);
    const type = b.toString('latin1', off + 4, off + 8);
    if (!BINARY_CHUNK_TYPE.test(type)) return `bad chunk type at ${off}`;
    if (off + 12 + len > b.length) return `truncated ${type} chunk at ${off}`;
    const dataStart = off + 8;
    if ((crc32(b.subarray(off + 4, dataStart + len)) >>> 0) !== BINARY_U32(b, dataStart + len)) {
      return `CRC mismatch in ${type} chunk at ${off}`;
    }
    if (first) {
      first = false;
      if (type !== 'IHDR' || len !== 13) return 'first chunk is not IHDR(13)';
      const w = BINARY_U32(b, dataStart);
      const h = BINARY_U32(b, dataStart + 4);
      if (w === 0 || h === 0) return 'IHDR zero dimension';
      const bitDepth = b[dataStart + 8];
      const colorType = b[dataStart + 9];
      const compression = b[dataStart + 10];
      const filter = b[dataStart + 11];
      const interlace = b[dataStart + 12];
      const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
      if (!(depths[colorType] ?? []).includes(bitDepth)) return `IHDR bit depth ${bitDepth} illegal for color type ${colorType}`;
      if (compression !== 0) return 'IHDR compression method not 0';
      if (filter !== 0) return 'IHDR filter method not 0';
      if (interlace !== 0 && interlace !== 1) return 'IHDR bad interlace method';
    }
    if (type === 'IEND' && len !== 0) return 'IEND carries data';
    off += 12 + len;
    if (type === 'IEND') { sawIend = true; break; }
  }
  if (!sawIend) return 'missing IEND';
  if (off !== b.length) return `trailing ${b.length - off} bytes after IEND`;
  return null;
}

function binaryJpegError(b) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return 'missing SOI';
  let off = 2;
  while (off < b.length) {
    if (b[off] !== 0xff) return `expected marker at ${off}`;
    while (off < b.length && b[off] === 0xff) off += 1;
    if (off >= b.length) return 'truncated marker';
    const marker = b[off++];
    if (marker === 0xd9) return null;
    if (marker === 0x00) return 'FF00 stuffed byte outside scan data';
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (off + 2 > b.length) return 'truncated segment length';
    const len = BINARY_U16(b, off);
    if (len < 2) return `bad segment length ${len} for marker FF${marker.toString(16)}`;
    if (off + len > b.length) return `truncated segment FF${marker.toString(16)} at ${off}`;
    if (marker !== 0xda) { off += len; continue; }
    // SOS: skip the header, then entropy data until EOI or the next marker.
    off += len;
    while (off < b.length) {
      if (b[off] !== 0xff) { off += 1; continue; }
      const ffStart = off;
      while (off < b.length && b[off] === 0xff) off += 1;
      if (off >= b.length) return 'truncated marker run in scan data';
      const m = b[off++];
      if (m === 0x00) continue;
      if (m === 0xd9) return null;
      if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) continue;
      off = ffStart;
      break;
    }
    if (off >= b.length) return 'scan data ran to EOF without EOI';
  }
  return 'no EOI found';
}

function binaryWebpError(b) {
  if (b.length < 12 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WEBP') return 'bad RIFF/WEBP header';
  if (BINARY_U32LE(b, 4) + 8 !== b.length) return `RIFF size ${BINARY_U32LE(b, 4)}+8 != file ${b.length}`;
  let off = 12;
  let chunks = 0;
  while (off < b.length) {
    if (off + 8 > b.length) return `truncated chunk header at ${off}`;
    const fourcc = b.toString('latin1', off, off + 4);
    const size = BINARY_U32LE(b, off + 4);
    const padded = size + (size & 1);
    if (off + 8 + padded > b.length) return `truncated ${fourcc} chunk at ${off}`;
    off += 8 + padded;
    chunks += 1;
  }
  if (chunks === 0) return 'no chunks';
  return null;
}

const BINARY_DIB_HEADER_SIZES = new Set([12, 40, 52, 56, 64, 108, 124]);

function binaryIcoError(b) {
  if (b.length < 6) return 'too small';
  const type = BINARY_U16LE(b, 2);
  const count = BINARY_U16LE(b, 4);
  if (BINARY_U16LE(b, 0) !== 0) return `reserved field ${BINARY_U16LE(b, 0)} != 0`;
  if (type !== 1 && type !== 2) return `type ${type} is neither icon nor cursor`;
  if (b.length < 6 + count * 16) return 'truncated directory';
  for (let i = 0; i < count; i += 1) {
    const e = 6 + i * 16;
    const bytesInRes = BINARY_U32LE(b, e + 8);
    const offset = BINARY_U32LE(b, e + 12);
    if (bytesInRes === 0) return `entry ${i} empty`;
    if (offset + bytesInRes > b.length) return `entry ${i} out of bounds`;
    const payload = b.subarray(offset, offset + bytesInRes);
    const isPng = payload.length >= 8 && BINARY_U32(payload, 0) === 0x89504e47 && BINARY_U32(payload, 4) === 0x0d0a1a0a;
    if (isPng) {
      const pngError = binaryPngError(payload);
      if (pngError) return `entry ${i}: ${pngError}`;
      continue;
    }
    const dibSize = payload.length >= 4 ? BINARY_U32(payload, 0) : 0;
    if (!BINARY_DIB_HEADER_SIZES.has(dibSize)) return `entry ${i} payload is neither PNG nor DIB`;
  }
  return null;
}

function binaryIcnsError(b) {
  if (b.length < 8 || b.toString('latin1', 0, 4) !== 'icns') return 'bad magic';
  if (BINARY_U32(b, 4) !== b.length) return `length field ${BINARY_U32(b, 4)} != file ${b.length}`;
  let off = 8;
  while (off < b.length) {
    if (off + 8 > b.length) return `truncated element header at ${off}`;
    const len = BINARY_U32(b, off + 4);
    if (len < 8 || off + len > b.length) return `bad element length ${len} at ${off}`;
    off += len;
  }
  return null;
}

function binarySfntError(b, base = 0) {
  if (base + 12 > b.length) return 'too small for sfnt';
  const tag = b.toString('latin1', base, base + 4);
  if (tag === 'ttcf') {
    const version = BINARY_U32(b, base + 4);
    if (version !== 0x00010000 && version !== 0x00020000) return `bad ttcf version ${version}`;
    const numFonts = BINARY_U32(b, base + 8);
    if (base + 12 + numFonts * 4 > b.length) return 'ttcf directory out of bounds';
    for (let i = 0; i < numFonts; i += 1) {
      const off = BINARY_U32(b, base + 12 + i * 4);
      if (off >= b.length) return `ttcf font ${i} offset out of bounds`;
      const error = binarySfntError(b, off);
      if (error) return `ttcf font ${i}: ${error}`;
    }
    return null;
  }
  const magic = BINARY_U32(b, base);
  if (!(magic === 0x00010000 || tag === 'OTTO' || tag === 'true' || tag === 'typ1')) return `bad sfnt version ${JSON.stringify(tag)}`;
  const numTables = BINARY_U16(b, base + 4);
  const dirEnd = base + 12 + numTables * 16;
  if (dirEnd > b.length) return `table directory (${numTables} tables) out of bounds`;
  let headOffset = -1;
  let headLength = 0;
  for (let i = 0; i < numTables; i += 1) {
    const r = base + 12 + i * 16;
    const tableTag = b.toString('latin1', r, r + 4);
    const offset = BINARY_U32(b, r + 8);
    const length = BINARY_U32(b, r + 12);
    if (offset + length > b.length) return `table ${tableTag} out of bounds (${offset}+${length} > ${b.length})`;
    if (tableTag === 'head') { headOffset = offset; headLength = length; }
  }
  if (headOffset >= 0) {
    if (headLength < 54 || headOffset + 54 > b.length) return 'head table truncated';
    if (BINARY_U32(b, headOffset + 12) !== 0x5f0f3cf5) return 'head magicNumber mismatch';
  }
  return null;
}

function binaryWoffError(b) {
  if (b.length < 44) return 'too small for WOFF';
  if (b.toString('latin1', 0, 4) !== 'wOFF') return 'bad magic';
  if (BINARY_U32(b, 8) !== b.length) return `length field ${BINARY_U32(b, 8)} != file ${b.length}`;
  const numTables = BINARY_U16(b, 12);
  if (BINARY_U32(b, 16) === 0) return 'totalSfntSize 0';
  const dirEnd = 44 + numTables * 20;
  if (dirEnd > b.length) return 'table directory out of bounds';
  for (let i = 0; i < numTables; i += 1) {
    const r = 44 + i * 20;
    const offset = BINARY_U32(b, r + 4);
    const compLength = BINARY_U32(b, r + 8);
    const origLength = BINARY_U32(b, r + 12);
    if (offset + compLength > b.length) return `table ${b.toString('latin1', r, r + 4)} out of bounds`;
    if (origLength === 0 && compLength !== 0) return `table ${b.toString('latin1', r, r + 4)} origLength 0 with compLength ${compLength}`;
  }
  return null;
}

/** WOFF2 known-tags table (spec order; flags bits 0-5 index it, 0x3F means an arbitrary tag follows). */
const WOFF2_KNOWN_TAGS = [
  'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm',
  'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT', 'EBLC', 'gasp', 'hdmx', 'kern',
  'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC',
  'JSTF', 'MATH', 'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar',
  'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar', 'gvar', 'hsty',
  'just', 'lcar', 'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf', 'Silf', 'Glat',
  'Gloc', 'Feat', 'Sill',
];

/** UIntBase128 per the WOFF2 spec: 1-5 bytes, high bit continues, no leading 0x80, at most 2^32-1. */
function binaryWoff2Base128(b, pos) {
  if (pos >= b.length) return { error: 'truncated base128' };
  if (b[pos] === 0x80) return { error: 'base128 leading zeros' };
  let result = 0;
  for (let i = 0; i < 5; i += 1) {
    if (pos + i >= b.length) return { error: 'truncated base128' };
    const code = b[pos + i];
    if (result & 0xfe000000) return { error: 'base128 exceeds 2^32-1' };
    result = (result << 7) | (code & 0x7f);
    if ((code & 0x80) === 0) return { value: result >>> 0, next: pos + i + 1 };
  }
  return { error: 'base128 longer than 5 bytes' };
}

function binaryWoff2Error(b) {
  if (b.length < 48) return 'too small for WOFF2';
  if (b.toString('latin1', 0, 4) !== 'wOF2') return 'bad magic';
  if (BINARY_U32(b, 8) !== b.length) return `length field ${BINARY_U32(b, 8)} != file ${b.length}`;
  const numTables = BINARY_U16(b, 12);
  if (BINARY_U16(b, 14) !== 0) return `reserved field ${BINARY_U16(b, 14)} != 0`;
  const totalSfnt = BINARY_U32(b, 16);
  const totalCompressed = BINARY_U32(b, 20);
  const metaOffset = BINARY_U32(b, 28);
  const metaLength = BINARY_U32(b, 32);
  const privOffset = BINARY_U32(b, 40);
  const privLength = BINARY_U32(b, 44);
  if (totalSfnt === 0) return 'totalSfntSize 0';
  // The variable-length table directory sits between the 48-byte header and
  // the brotli stream; its per-entry transform lengths sum to the exact
  // decompressed size, the check fontTools' reader applies.
  let pos = 48;
  let uncompressedSize = 0;
  const seen = new Set();
  for (let i = 0; i < numTables; i += 1) {
    if (pos >= b.length) return `table ${i} directory truncated`;
    const flags = b[pos++];
    const knownIndex = flags & 0x3f;
    let tag;
    if (knownIndex === 0x3f) {
      if (pos + 4 > b.length) return `table ${i} tag truncated`;
      tag = b.toString('latin1', pos, pos + 4);
      pos += 4;
    } else {
      tag = WOFF2_KNOWN_TAGS[knownIndex];
    }
    if (seen.has(tag)) return `duplicate table ${tag}`;
    seen.add(tag);
    const orig = binaryWoff2Base128(b, pos);
    if (orig.error) return `table ${tag} origLength: ${orig.error}`;
    pos = orig.next;
    const transformVersion = flags >> 6;
    const transformed = tag === 'glyf' || tag === 'loca' ? transformVersion !== 3 : transformVersion !== 0;
    let entryLength = orig.value;
    if (transformed) {
      const tlen = binaryWoff2Base128(b, pos);
      if (tlen.error) return `table ${tag} transformLength: ${tlen.error}`;
      pos = tlen.next;
      entryLength = tlen.value;
      if (tag === 'loca' && entryLength !== 0) return "'loca' transformLength must be 0";
    }
    uncompressedSize += entryLength;
    if (!Number.isSafeInteger(uncompressedSize)) return 'uncompressed size overflow';
  }
  if (pos + totalCompressed > b.length) return `compressed font data ${totalCompressed} out of bounds`;
  for (const [name, offset, length] of [['meta', metaOffset, metaLength], ['priv', privOffset, privLength]]) {
    if (length > 0 && (offset === 0 || offset + length > b.length)) return `${name} block out of bounds`;
  }
  try {
    const out = brotliDecompressSync(b.subarray(pos, pos + totalCompressed));
    if (out.length !== uncompressedSize) return `brotli stream decodes to ${out.length} bytes, directory total ${uncompressedSize}`;
  } catch (error) {
    return `brotli decompress failed: ${error.message}`;
  }
  return null;
}

function binaryGzipError(b) {
  try {
    gunzipSync(b);
    return null;
  } catch (error) {
    return `gunzip failed: ${error.message}`;
  }
}

const BINARY_ASSET_CHECKERS = [
  [/\.png$/i, binaryPngError],
  [/\.jpe?g$/i, binaryJpegError],
  [/\.webp$/i, binaryWebpError],
  [/\.ico$/i, binaryIcoError],
  [/\.cur$/i, binaryIcoError],
  [/\.icns$/i, binaryIcnsError],
  [/\.(?:ttf|otf|ttc)$/i, (b) => binarySfntError(b)],
  [/\.woff$/i, binaryWoffError],
  [/\.woff2$/i, binaryWoff2Error],
  [/\.gz$/i, binaryGzipError],
];

/** First structural error in a binary asset as a string, or null; never throws. */
export function binaryAssetError(data, path) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const lower = path.toLowerCase();
  const checker = BINARY_ASSET_CHECKERS.find(([pattern]) => pattern.test(lower))?.[1];
  if (!checker) return `no checker for ${path}`;
  try {
    return checker(buf);
  } catch (error) {
    return `parser error: ${error.message}`;
  }
}

/** Syntax-check changed binary assets; false with one FAIL line per corrupt file. */
export function runBinaryAssetCheck(root, files, read = readFileSync) {
  const failures = [];
  for (const path of files) {
    try {
      const error = binaryAssetError(read(resolve(root, path)), path);
      if (error) failures.push(`${path}: ${error}`);
    } catch (error) {
      failures.push(`${path}: unreadable: ${error.message}`);
    }
  }
  if (failures.length) {
    for (const failure of failures) console.error(`FAIL binary asset check: ${failure}`);
    return false;
  }
  console.log('PASS binary asset check');
  return true;
}

/**
 * `.patch` and `.diff` files are unified diffs consumed by `git apply` —
 * host-integration candidates, staged dispatcher changes, strategy
 * proposals and evidence exports all fail only when someone tries to
 * apply them, long after the diff review that produced them. `git apply
 * --stat` is the grammar step: it parses every file header and hunk
 * without needing the target tree (`--check` would wrongly demand the
 * patch apply cleanly in this checkout, which staged proposals against
 * other revisions never do), and it rejects non-patch input and corrupt
 * hunks alike. One spawn per file keeps the diagnostic pointed at the
 * failing path, matching the node, rust and swift checks; stdout is
 * discarded like rustfmt's formatted text. `--allow-empty` is
 * deliberately absent: it would accept any non-patch text as an empty
 * patch set. Git is already required to collect the changed set, so like
 * the JSON and snap checks there is no preflight or SKIP path. Paths are
 * `./`-prefixed because `git apply` has no `--` separator — a
 * `-`-leading filename must never read as an option.
 */
export function runPatchSyntaxCheck(root, files, spawn = spawnSync) {
  for (const path of files) {
    const result = spawn('git', ['apply', '--stat', `./${path}`], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], timeout: 120000,
    });
    if (result.error || result.signal || result.status !== 0) {
      if (result.stderr) console.error(String(result.stderr).trimEnd());
      if (result.error) console.error(result.error.message);
      console.log(`FAIL patch syntax check: ${path}`);
      return false;
    }
  }
  console.log('PASS patch syntax check');
  return true;
}

/** Preflight check that the HTML parser used for embedded payloads is installed. */
export function htmlPayloadPreflight(root, exists = existsSync) {
  return parserPackagePreflight(root, 'jsdom', exists);
}

/**
 * Changed .html/.htm files are parsed by the bundled jsdom package — the same
 * spec-compliant HTML5 parser browsers apply — and every embedded payload is
 * checked under the grammar its consumer enforces. Classic and module
 * <script> bodies go through node:vm's Script and SourceTextModule, the
 * exact parse goals the HTML standard assigns them (the child runs with
 * --experimental-vm-modules so the module constructor exists on Node 22);
 * JSON script types (importmap, speculationrules, application/json and any
 * +json suffix such as ld+json) go through JSON.parse; <style> rules go
 * through the same lightningcss transform the .css check uses, resolved
 * through vite's dependency closure and skipped with a WARN when it cannot
 * be resolved. External src scripts, inert type values, empty bodies and
 * scripts inside <noscript> (inert markup, never executed) are skipped;
 * <template> content is walked because cloned payloads do execute. Each
 * file reports at most 8 payload errors.
 */
const HTML_PAYLOAD_CHECK = `import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { Script, SourceTextModule } from 'node:vm';
import jsdomPkg from 'jsdom';
const JSDOM = jsdomPkg.JSDOM ?? jsdomPkg.default?.JSDOM;

// The HTML standard's "JavaScript MIME type essence match" list: the only
// type values that make a classic script executable. Parameters after ';'
// are ignored, matching the essence comparison.
const JS_MIME = new Set([
  'application/ecmascript', 'application/javascript', 'application/x-ecmascript',
  'application/x-javascript', 'text/ecmascript', 'text/javascript',
  'text/javascript1.0', 'text/javascript1.1', 'text/javascript1.2',
  'text/javascript1.3', 'text/javascript1.4', 'text/javascript1.5',
  'text/jscript', 'text/livescript', 'text/x-ecmascript', 'text/x-javascript',
]);

function payloadKind(type) {
  const t = String(type ?? '').split(';', 1)[0].trim().toLowerCase();
  if (t === '' || JS_MIME.has(t)) return 'script';
  if (t === 'module') return 'module';
  if (t === 'importmap' || t === 'speculationrules' || t === 'application/json' || t.endsWith('+json')) return 'json';
  return null;
}

// querySelectorAll does not descend into <template> content, but payloads
// cloned out of a template do execute, so template fragments are walked too.
function* payloadElements(root) {
  for (const el of root.querySelectorAll('script, style')) yield el;
  for (const t of root.querySelectorAll('template')) yield* payloadElements(t.content);
}

let transform = null;
try {
  const req = createRequire(realpathSync(resolve('node_modules/vite/package.json')));
  transform = req('lightningcss').transform;
} catch { /* style payloads warn-skip below */ }

const firstLine = (error) => String(error && error.message ? error.message : error).split('\\n')[0];

function scriptError(error, path, label, n, kind) {
  const stack = typeof error?.stack === 'string' ? error.stack.split('\\n') : [];
  const where = stack[0] && stack[0].startsWith(label + ':') ? ' line ' + stack[0].slice(label.length + 1) : '';
  return path + ' ' + kind + ' block ' + n + where + ': ' + firstLine(error);
}

let failed = false;
for (const path of process.argv.slice(1)) {
  const errors = [];
  let doc = null;
  try {
    doc = new JSDOM(readFileSync(path, 'utf8'), { url: 'https://verify.invalid/' }).window.document;
  } catch (error) {
    errors.push(path + ': ' + firstLine(error));
  }
  if (doc) {
    let scriptN = 0, moduleN = 0, jsonN = 0, styleN = 0, styleWarned = false;
    for (const el of payloadElements(doc)) {
      const code = el.textContent ?? '';
      if (!code.trim()) continue;
      if (el.tagName.toLowerCase() === 'style') {
        styleN += 1;
        if (!transform) {
          if (!styleWarned) {
            console.log('WARN ' + path + ': style payloads skipped, lightningcss is not resolvable through vite');
            styleWarned = true;
          }
          continue;
        }
        try {
          await transform({ filename: path + '#style-' + styleN, code: new TextEncoder().encode(code), errorRecovery: false });
        } catch (error) {
          const loc = error && error.loc && Number.isInteger(error.loc.line)
            ? error.loc.line + ':' + error.loc.column
            : '';
          errors.push(path + ' style block ' + styleN + (loc ? ' at ' + loc : '') + ': ' + firstLine(error));
        }
        continue;
      }
      if (el.hasAttribute('src') || el.closest('noscript')) continue;
      const kind = payloadKind(el.getAttribute('type'));
      if (kind === null) continue;
      const n = kind === 'json' ? ++jsonN : kind === 'module' ? ++moduleN : ++scriptN;
      const label = path + '#' + kind + '-' + n;
      try {
        if (kind === 'json') JSON.parse(code);
        else if (kind === 'module') new SourceTextModule(code, { identifier: label });
        else new Script(code, { filename: label });
      } catch (error) {
        errors.push(scriptError(error, path, label, n, kind === 'json' ? 'json' : kind === 'module' ? 'module script' : 'script'));
      }
    }
  }
  for (const e of errors.slice(0, 8)) console.error(e);
  if (errors.length > 8) console.error(path + ': ' + (errors.length - 8) + ' more payload errors');
  if (errors.length) failed = true;
}
process.exit(failed ? 1 : 0);
`;

/** Parse embedded <script>, JSON-script and <style> payloads in changed html files; false on any payload error. */
export function runHtmlPayloadCheck(root, files, spawn = spawnSync) {
  const result = spawn(process.execPath, ['--no-warnings', '--experimental-vm-modules', '--input-type=module', '-e', HTML_PAYLOAD_CHECK, ...files], {
    cwd: root, encoding: 'utf8', timeout: 120000,
  });
  if (result.status !== 0) {
    if (result.stdout) console.log(result.stdout.trimEnd());
    if (result.stderr) console.error(result.stderr.trimEnd());
    if (result.error) console.error(result.error.message);
    console.log('FAIL html payload syntax check');
    return false;
  }
  console.log('PASS html payload syntax check');
  return true;
}

/**
 * Scripts under src/raycast and examples/universe-site are authored code no
 * other check reads: eslint.config.js ignores both trees (each owns its
 * toolchain), no root tsconfig includes them, and the dotted basenames never
 * reach the shebang buckets. Their consumers are each tree's own tsc, node
 * and vite, so the grammar step here is the TypeScript parser itself — the
 * same parse `tsc --noEmit` and the bundlers apply, minus type resolution
 * the absent per-tree node_modules could never satisfy. `typescript` is a
 * bundled devDependency parsed in a child node process like the yaml/toml
 * checks, so the preflight reports SKIP when node_modules is absent.
 * createSourceFile + parseDiagnostics is a pure parse — no emit, so
 * declaration files and every script extension ([cm]?[jt]sx?) report only
 * real syntax errors; each file reports at most 8 diagnostics.
 */
const DETACHED_SCRIPT_CHECK = `import { readFileSync } from 'node:fs';
import pkg from 'typescript';
const ts = pkg;
const kindOf = (path) => {
  const ext = path.toLowerCase().match(/\\.([cm]?[jt]sx?)$/)?.[1] ?? '';
  if (ext === 'tsx') return ts.ScriptKind.TSX;
  if (ext === 'jsx') return ts.ScriptKind.JSX;
  if (ext.includes('j')) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
};
let failed = false;
for (const path of process.argv.slice(1)) {
  const errors = [];
  try {
    const sf = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.ESNext, true, kindOf(path));
    for (const d of sf.parseDiagnostics ?? []) {
      const pos = typeof d.start === 'number' ? sf.getLineAndCharacterOfPosition(d.start) : null;
      const where = pos ? ':' + (pos.line + 1) + ':' + (pos.character + 1) : '';
      errors.push(path + where + ': ' + ts.flattenDiagnosticMessageText(d.messageText, ' '));
    }
  } catch (error) {
    errors.push(path + ': ' + String(error && error.message ? error.message : error).split('\\n')[0]);
  }
  for (const e of errors.slice(0, 8)) console.error(e);
  if (errors.length > 8) console.error(path + ': ' + (errors.length - 8) + ' more errors');
  if (errors.length) failed = true;
}
process.exit(failed ? 1 : 0);
`;

/**
 * Parse changed scripts with the bundled typescript parser; false on any
 * parse failure. `label` names the check in the PASS/FAIL summary lines —
 * the detached-tree spec and the extensionless TypeScript-shebang bucket
 * share this one child script and differ only in which files they select.
 */
export function runDetachedScriptCheck(root, files, spawn = spawnSync, label = 'detached script syntax check') {
  const result = spawn(process.execPath, ['--input-type=module', '-e', DETACHED_SCRIPT_CHECK, ...files], {
    cwd: root, encoding: 'utf8', timeout: 120000,
  });
  if (result.status !== 0) {
    if (result.stdout) console.log(result.stdout.trimEnd());
    if (result.stderr) console.error(result.stderr.trimEnd());
    if (result.error) console.error(result.error.message);
    console.log(`FAIL ${label}`);
    return false;
  }
  console.log(`PASS ${label}`);
  return true;
}

/**
 * The contrib/router program files, sorted for a deterministic command
 * line. SUPERVISOR.md documents a non-recursive `contrib/router/*.ts`
 * file-list tsc run; lib/ holds shell helpers and router_io.cjs (a spawned
 * subprocess payload, never imported) and test/ a bash suite, so top-level
 * *.ts is the whole TypeScript program boundary. An absent or unreadable
 * tree yields an empty list — the caller skips rather than fails.
 */
export function contribRouterProgramFiles(root, readdir = readdirSync) {
  let entries;
  try {
    entries = readdir(resolve(root, CONTRIB_ROUTER_DIR), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && ROUTER_PROGRAM_FILE.test(entry.name))
    .map((entry) => `${CONTRIB_ROUTER_DIR}/${entry.name}`)
    .sort();
}

/**
 * Every .ts-family file under contrib/ outside the router subtree, sorted
 * for a deterministic command line. The router keeps its documented
 * non-recursive boundary, so the walk prunes the whole contrib/router/
 * subtree rather than re-admitting nested files the boundary excludes;
 * node_modules is pruned the same way — vendored trees are never program
 * roots. An absent or unreadable directory yields an empty list for that
 * branch — the caller skips rather than fails.
 */
export function contribSatelliteProgramFiles(root, readdir = readdirSync) {
  const files = [];
  const walk = (rel) => {
    let entries;
    try {
      entries = readdir(resolve(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || child === CONTRIB_ROUTER_DIR) continue;
        walk(child);
      } else if (entry.isFile() && TS_FAMILY_FILE.test(entry.name)) {
        files.push(child);
      }
    }
  };
  walk(CONTRIB_DIR);
  return files.sort();
}

/**
 * The whole contrib TypeScript program: the router's documented
 * top-level *.ts boundary plus every other .ts-family file under
 * contrib/. Sorted and deduplicated for a deterministic command line, so
 * one tsc run can never split the program's verdict.
 */
export function contribProgramFiles(root, readdir = readdirSync) {
  return [...new Set([
    ...contribRouterProgramFiles(root, readdir),
    ...contribSatelliteProgramFiles(root, readdir),
  ])].sort();
}

/**
 * The file-list typecheck argv the contrib and scripts checks share —
 * one source for the synchronous runners and the parallel orchestrator
 * so the two paths can never drift on the flags that are the contract.
 */
export function fileListTypecheckArgs(files) {
  return ['--max-old-space-size=4096', 'node_modules/typescript/bin/tsc', '--noEmit',
    '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--target', 'ES2022',
    '--strict', '--skipLibCheck', ...files];
}

/**
 * Type-check a file-list program in one tsc run with the flags the
 * contrib and scripts checks share — file-list mode ignores
 * tsconfig.json, so the flags are the contract, and tsc follows each
 * program's src/ imports on its own. Diagnostics already carry
 * path:line. The child gets a generous heap: the scripts src import
 * closure is a few thousand files, which the default ceiling clips
 * under load. The caller holds a typecheck slot like the project
 * checks — a compiler is a compiler on a shared machine.
 */
function runFileListTypecheck(root, files, spawn, label) {
  const result = spawn(process.execPath, fileListTypecheckArgs(files), {
    cwd: root, encoding: 'utf8', timeout: 300000, killSignal: 'SIGKILL' });
  const report = fileListTypecheckReport(result, label);
  printCheckEntries(report.entries);
  return report.ok;
}

/**
 * Type-check the whole contrib program in one tsc run with the flags
 * SUPERVISOR.md documents — file-list mode ignores tsconfig.json, so the
 * flags are the contract, and tsc follows the program's
 * ../../src/core/authority/protected-paths.js import into src/ on its own.
 * Diagnostics already carry path:line. The child gets a generous heap: the
 * src import closure peaks near 1.5 GB, which the default ceiling clips
 * under load. The caller holds a typecheck slot like the project checks —
 * a compiler is a compiler on a shared machine.
 */
export function runContribTypecheck(root, files, spawn = spawnSync) {
  return runFileListTypecheck(root, files, spawn, 'contrib');
}

/**
 * Every .ts-family file under scripts/, sorted for a deterministic
 * command line. scripts/ has no documented non-recursive boundary like
 * contrib/router's, so the walk covers the whole tree at any depth;
 * node_modules is pruned — vendored trees are never program roots. An
 * absent or unreadable directory yields an empty list — the caller
 * skips rather than fails.
 */
export function scriptsProgramFiles(root, readdir = readdirSync) {
  const files = [];
  const walk = (rel) => {
    let entries;
    try {
      entries = readdir(resolve(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue;
        walk(child);
      } else if (entry.isFile() && TS_FAMILY_FILE.test(entry.name)) {
        files.push(child);
      }
    }
  };
  walk(SCRIPTS_DIR);
  return files.sort();
}

/**
 * Type-check the whole scripts program in one tsc run — the same
 * file-list invocation runContribTypecheck documents, because both
 * trees execute under tsx/node which transpiles without checking types
 * and no tsconfig project covers either. tsc follows the program's
 * src/ imports on its own; the scripts closure is a few thousand files,
 * so the shared 4 GB heap ceiling applies here too.
 */
export function runScriptsTypecheck(root, files, spawn = spawnSync) {
  return runFileListTypecheck(root, files, spawn, 'scripts');
}

/**
 * Ambient `any` declarations for the untyped JavaScript modules the
 * file-scoped checks' trees import — operational .mjs/.js scripts
 * under scripts/ and test/helpers, and any .mjs/.cjs an example or
 * benchmark reaches, that no tsconfig project or sibling .d.mts
 * covers. vitest and tsx transpile without checking, so those imports
 * are legal today; under tsc strict each one is a TS7016 "could not
 * find a declaration file" error that says nothing about the file's
 * own correctness. Declaring the wildcards any is the honest type —
 * the modules genuinely carry none — and file resolution still wins
 * for every specifier that does resolve to a .ts source, so src/
 * imports keep their real types. The file is always a program root in
 * the file-scoped checks, never a diagnostic target.
 */
const TEST_TYPECHECK_SHIM = 'test/untyped-js-imports.d.ts';

/** One tsc diagnostic line: `path(line,col): error|warning TSnnnn: …`. */
const TSC_DIAGNOSTIC_LINE = /^([^\s].*?)\((\d+),(\d+)\): (?:error|warning) TS\d+/;

/** Repo-relative diagnostic path normalization for changed-file matching. */
function normalizeTscPath(path) {
  return path.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * The file-scoped typecheck argv the test, examples and root checks
 * share — file-list mode ignores tsconfig.json, so the flags are the
 * contract, and the untyped-JS shim is always a program root. One
 * source for the synchronous runners and the parallel orchestrator.
 */
export function fileScopedTypecheckArgs(files, shim = TEST_TYPECHECK_SHIM) {
  return ['--max-old-space-size=4096', 'node_modules/typescript/bin/tsc', '--noEmit',
    '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--target', 'ES2022',
    '--strict', '--skipLibCheck', '--esModuleInterop', '--jsx', 'react-jsx',
    ...new Set([shim, ...files])];
}

/**
 * Split a file-scoped tsc run's diagnostics into the changed files' own
 * errors, pre-existing errors in unchanged files and unparseable error
 * lines. tsc prints diagnostic paths relative to cwd — repo paths stay
 * repo-relative, anything else can come back with `..` segments or
 * absolute — so both sides resolve against root before comparing.
 */
export function classifyScopedTypecheckDiagnostics(root, output, files) {
  const changed = new Set(files.map((path) => resolve(root, path)));
  const ownDiagnostics = [];
  const otherDiagnostics = [];
  let unparsedErrors = 0;
  for (const line of output.split('\n')) {
    const match = line.match(TSC_DIAGNOSTIC_LINE);
    if (!match) {
      if (/\berror\b/.test(line)) unparsedErrors++;
      continue;
    }
    (changed.has(resolve(root, match[1])) ? ownDiagnostics : otherDiagnostics).push(line);
  }
  return { ownDiagnostics, otherDiagnostics, unparsedErrors };
}

/**
 * Type-check changed TypeScript files outside every tsconfig project —
 * backend test files, examples and benchmarks, and the repository-root
 * configs — in one file-scoped tsc
 * run: the same file-list invocation the contrib and scripts checks
 * share, plus --esModuleInterop (the backend tsconfig sets it and the
 * suites and examples rely on default-import interop), --jsx react-jsx
 * and the untyped-JS shim root. Unlike those whole-program checks the
 * verdict is file-scoped: tsc still follows each file's imports into
 * src/ and sibling helpers, but only diagnostics located in the changed
 * files themselves fail the run — the same changed-file boundary the
 * lane lints apply. Diagnostics in unchanged files are pre-existing
 * debt the diff did not introduce; they print as a bounded WARN count
 * instead of failing, and are caught when their own file changes. A
 * non-zero tsc result with no parseable diagnostics at all
 * (compiler-level failure, spawn error, signal) still fails.
 */
function runFileScopedTypecheck(root, files, spawn, label, shim) {
  const result = spawn(process.execPath, fileScopedTypecheckArgs(files, shim),
    { cwd: root, encoding: 'utf8', timeout: 300000, killSignal: 'SIGKILL' });
  const report = scopedTypecheckReport(root, result, files, label);
  printCheckEntries(report.entries);
  return report.ok;
}

/**
 * Type-check the changed backend test files — the file-scoped verdict
 * runFileScopedTypecheck documents, with the test tree's shim root.
 */
export function runTestTypecheck(root, files, spawn = spawnSync) {
  return runFileScopedTypecheck(root, files, spawn, 'test', TEST_TYPECHECK_SHIM);
}

/**
 * Type-check the changed examples/ and benchmarks/ files — the same
 * file-scoped verdict and shim root: the untyped-.mjs/.cjs ambient
 * declarations are the honest type for those imports in these trees
 * too, and file resolution still wins for every specifier that
 * resolves to a .ts source.
 */
export function runExamplesTypecheck(root, files, spawn = spawnSync) {
  return runFileScopedTypecheck(root, files, spawn, 'examples', TEST_TYPECHECK_SHIM);
}

/**
 * Type-check the changed .ts-family files at the repository root — the
 * vitest/vite configs every lane loads — with the same file-scoped
 * verdict and shim root: their test/config/*.mjs imports are the same
 * untyped modules the shim declares for the other trees.
 */
export function runRootTypecheck(root, files, spawn = spawnSync) {
  return runFileScopedTypecheck(root, files, spawn, 'root', TEST_TYPECHECK_SHIM);
}

/** Shared root for the typecheck cache and slots; worktrees resolve to the git common dir. */
export function tscSharedRoot(root, env = process.env, exec = execFileSync) {
  return env.PHANTOM_TSC_CACHE_DIR
    || resolve(root, exec('git', ['rev-parse', '--git-common-dir'], { cwd: root, encoding: 'utf8' }).trim(), 'phantom-tsc-cache');
}

/** Resolve the local and shared incremental build-info paths for this checkout. */
export function tscCachePaths(root, env = process.env, exec = execFileSync) {
  const config = readFileSync(resolve(root, 'tsconfig.json'));
  const lock = readFileSync(resolve(root, 'package-lock.json'));
  const hash = createHash('sha256').update(String(lock.length)).update(':').update(lock).update(config).digest('hex');
  return { local: typecheckArgs(root).at(-1), shared: resolve(root, tscSharedRoot(root, env, exec), `${hash}.tsbuildinfo`) };
}

/** Slot dirs sit beside the cache so PHANTOM_TSC_CACHE_DIR relocates the whole shared root. */
export function tscSlotsDir(root, env = process.env, exec = execFileSync) {
  return resolve(root, tscSharedRoot(root, env, exec), '..', 'phantom-tsc-slots');
}

/** Machine-wide cap on concurrent typechecks; PHANTOM_TSC_SLOTS overrides the default of 3. */
export function tscSlotCount(env = process.env) {
  const raw = env.PHANTOM_TSC_SLOTS;
  if (raw === undefined || raw === '') return 3;
  const count = Number(raw);
  if (!Number.isInteger(count) || count < 1 || count > 64) {
    throw new Error('PHANTOM_TSC_SLOTS must be an integer from 1 to 64');
  }
  return count;
}

/** A pid with no process is gone; EPERM means it lives under another user. */
export function tscSlotHolderAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function sleepSync(milliseconds) {
  if (milliseconds > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

/**
 * Free slotPath when its holder is gone: a dead recorded pid, or a dir whose
 * pid file never appeared (holder died between mkdir and write) past a grace
 * window for an in-progress acquire. Returns true when the slot was removed.
 */
export function reclaimStaleTscSlot(slotPath, deps = {}) {
  const {
    read = readFileSync, stat = statSync, rm = rmSync,
    alive = tscSlotHolderAlive, now = Date.now, graceMs = 30_000,
  } = deps;
  const pidPath = join(slotPath, 'pid');
  let text;
  try {
    text = read(pidPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    text = null;
  }
  const holder = text === null ? NaN : Number.parseInt(text, 10);
  if (Number.isInteger(holder) && holder > 0) {
    if (alive(holder)) return false;
    rm(slotPath, { recursive: true, force: true });
    return true;
  }
  let marker;
  try {
    marker = (text === null ? stat(slotPath) : stat(pidPath)).mtimeMs;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (now() - marker < graceMs) return false;
  rm(slotPath, { recursive: true, force: true });
  return true;
}

/**
 * Take one of `count` machine-wide slots via atomic mkdir, writing the holder
 * pid inside. Polls until a slot frees or `maxWaitMs` elapses (returns null).
 * The returned handle releases once; callers must invoke release() — or use
 * withTscSlot, which also covers timeout and signal exits.
 */
export function acquireTscSlot(slotsDir, options = {}) {
  const {
    count = 3,
    pid = process.pid,
    maxWaitMs = 900_000,
    pollMs = 250,
    mkdir = mkdirSync,
    rm = rmSync,
    write = writeFileSync,
    reclaim = reclaimStaleTscSlot,
    sleep = sleepSync,
    now = Date.now,
  } = options;
  mkdir(slotsDir, { recursive: true });
  const deadline = now() + maxWaitMs;
  for (;;) {
    let reclaimed = false;
    for (let index = 0; index < count; index += 1) {
      const slotPath = join(slotsDir, `slot-${index}`);
      try {
        mkdir(slotPath);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (reclaim(slotPath)) reclaimed = true;
        continue;
      }
      try {
        write(join(slotPath, 'pid'), `${pid}\n`);
      } catch (error) {
        rm(slotPath, { recursive: true, force: true });
        throw error;
      }
      let released = false;
      return {
        index,
        path: slotPath,
        release: () => {
          if (released) return;
          released = true;
          rm(slotPath, { recursive: true, force: true });
        },
      };
    }
    if (reclaimed) continue;
    const remaining = deadline - now();
    if (remaining <= 0) return null;
    sleep(Math.min(pollMs, remaining));
  }
}

/**
 * Run body() while holding a typecheck slot. The slot is freed on success,
 * thrown failure, and on 'exit'/SIGINT/SIGTERM/SIGHUP so a killed typecheck
 * can never leak a slot. Returns { acquired: false } when no slot freed
 * within the wait bound, otherwise { acquired: true, result }.
 */
export function withTscSlot(slotsDir, options, body) {
  const slot = acquireTscSlot(slotsDir, options);
  if (slot === null) return { acquired: false };
  const release = () => {
    try {
      slot.release();
    } catch { /* release must never throw during exit */ }
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const handlers = signals.map((signal) => {
    const handler = () => {
      release();
      process.kill(process.pid, signal);
    };
    process.once(signal, handler);
    return [signal, handler];
  });
  process.on('exit', release);
  try {
    return { acquired: true, result: body(slot) };
  } finally {
    process.off('exit', release);
    for (const [signal, handler] of handlers) process.off(signal, handler);
    release();
  }
}

/** Copy through a unique sibling so readers never see a partially written cache. */
export function copyBuildInfo(source, destination) {
  mkdirSync(dirname(destination), { recursive: true });
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  try {
    copyFileSync(source, temporary);
    renameSync(temporary, destination);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * The native-first diagnostic verdict shared by the synchronous runner
 * and the parallel orchestrator: true on a clean run, false on a real
 * diagnostic exit or a timeout (never retried), null on a crash that
 * falls back to tsc.
 */
export function nativeTypecheckVerdict(result) {
  if (result.error?.code === 'ETIMEDOUT') return false;
  if (result.error || result.signal || result.status === null || result.status > 2) return null;
  return result.status === 0;
}

/** Native diagnostics (exit 1/2) are final; only crashes use the JS compiler. */
export function runNativeTypecheck(root, timeout, spawn = spawnSync, exists = existsSync, config = 'tsconfig.json') {
  const binary = resolve(root, 'node_modules/.bin/tsgo');
  if (!exists(binary)) return null;
  const result = spawn(binary, typecheckArgs(root, config), {
    cwd: root, stdio: 'inherit', timeout: timeout * 1000, killSignal: 'SIGKILL',
  });
  const verdict = nativeTypecheckVerdict(result);
  if (verdict === null) console.warn('Native compiler crashed; falling back to tsc');
  return verdict;
}

/** Run one tsconfig project with the backend's native-first diagnostic policy. */
function runProjectTypecheck(root, timeout, run, config, label, spawn, exists) {
  const native = runNativeTypecheck(root, timeout, spawn, exists, config);
  if (native === null) return run(`${label} typecheck`, 'node_modules/typescript/bin/tsc', typecheckArgs(root, config), timeout);
  console.log(`${native ? 'PASS' : 'FAIL'} ${label} typecheck`);
  return native;
}

/** Run the web compiler with the backend's native-first diagnostic policy. */
export function runWebTypecheck(root, timeout, run, spawn = spawnSync, exists = existsSync) {
  return runProjectTypecheck(root, timeout, run, 'src/web-ui/tsconfig.json', 'web', spawn, exists);
}

/** Run the desktop compiler (fleet-map components, desktop scripts) the same way. */
export function runDesktopTypecheck(root, timeout, run, spawn = spawnSync, exists = existsSync) {
  return runProjectTypecheck(root, timeout, run, 'desktop/tsconfig.json', 'desktop', spawn, exists);
}

/* ------------------------------------------------------------------ */
/* Parallel typecheck phase                                            */
/*                                                                     */
/* The typecheck checks are independent compilers — file-list,        */
/* file-scoped and per-project — that the serial runner executed one   */
/* at a time inside a single machine-wide slot. On a diff that         */
/* selects several of them the wall time was the sum of every tsc/     */
/* tsgo run, which is what made verify-changed slow for outside        */
/* agents. The phase below runs the same checks concurrently, bounded  */
/* by the slots it holds: it acquires up to PHANTOM_TSC_SLOTS slots    */
/* (one per concurrent compiler) so the machine-wide cap on concurrent */
/* typechecks is preserved exactly, then prints each check's buffered  */
/* output in the canonical order the serial runner used.               */
/* ------------------------------------------------------------------ */

/**
 * One ordered output entry a typecheck check produced. `stream` selects
 * the console channel so buffered parallel results print exactly where
 * the serial runners printed them: compiler diagnostics to stdout,
 * spawn/environment errors to stderr, verdict lines to stdout.
 */

/** Live typecheck children, killed if the phase is interrupted. */
const activeTypecheckChildren = new Set();

/**
 * Promise twin of the spawnSync contract the typecheck runners share,
 * with piped output so parallel checks never interleave on the
 * terminal. Resolves the same {status, stdout, stderr, error, signal}
 * shape; a `timeoutMs` kill reports error.code 'ETIMEDOUT' exactly like
 * spawnSync's timeout does.
 */
export function spawnTypecheckAsync(cmd, args, options = {}) {
  const { cwd, timeoutMs, killSignal = 'SIGKILL' } = options;
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolvePromise({ status: null, stdout: '', stderr: '', error, signal: null });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const timer = timeoutMs === undefined || timeoutMs === null
      ? null
      : setTimeout(() => { timedOut = true; child.kill(killSignal); }, timeoutMs);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      activeTypecheckChildren.delete(child);
      resolvePromise(result);
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => finish({ status: null, stdout, stderr, error, signal: null }));
    child.on('close', (status, signal) => {
      const error = timedOut
        ? Object.assign(new Error(`spawn ${cmd} ETIMEDOUT`), { code: 'ETIMEDOUT' })
        : undefined;
      finish({ status, stdout, stderr, error, signal });
    });
    activeTypecheckChildren.add(child);
  });
}

/** Captured child output as ordered log/err entries, trimEnd like the runners print. */
function spawnResultEntries(result) {
  const entries = [];
  if (result.stdout) entries.push({ stream: 'log', text: result.stdout.trimEnd() });
  if (result.stderr) entries.push({ stream: 'err', text: result.stderr.trimEnd() });
  if (result.error) entries.push({ stream: 'err', text: result.error.message });
  return entries;
}

/** Print a check's buffered entries on their recorded streams. */
function printCheckEntries(entries) {
  for (const entry of entries) {
    if (entry.stream === 'err') console.error(entry.text);
    else console.log(entry.text);
  }
}

/**
 * The file-list verdict as data: the same PASS/FAIL rule and message
 * order runFileListTypecheck prints, shared with the parallel phase.
 */
export function fileListTypecheckReport(result, label) {
  if (result.status !== 0) {
    return { ok: false, entries: [...spawnResultEntries(result), { stream: 'log', text: `FAIL ${label} typecheck` }] };
  }
  return { ok: true, entries: [{ stream: 'log', text: `PASS ${label} typecheck` }] };
}

/**
 * The file-scoped verdict as data: the same classification, WARN
 * suppression and PASS/FAIL order runFileScopedTypecheck prints,
 * shared with the parallel phase.
 */
export function scopedTypecheckReport(root, result, files, label) {
  if (result.error || result.signal) {
    const entries = [];
    if (result.stderr) entries.push({ stream: 'err', text: result.stderr.trimEnd() });
    if (result.error) entries.push({ stream: 'err', text: result.error.message });
    entries.push({ stream: 'log', text: `FAIL ${label} typecheck` });
    return { ok: false, entries };
  }
  if (result.status === 0) {
    return { ok: true, entries: [{ stream: 'log', text: `PASS ${label} typecheck` }] };
  }
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const { ownDiagnostics, otherDiagnostics, unparsedErrors } =
    classifyScopedTypecheckDiagnostics(root, output, files);
  if (unparsedErrors > 0 || (ownDiagnostics.length === 0 && otherDiagnostics.length === 0)) {
    // A non-zero exit the file-scoped read cannot classify: a compiler
    // or environment failure (bad flags, missing types, spawn-level
    // error text) rather than file diagnostics.
    const entries = [];
    if (result.stdout) entries.push({ stream: 'log', text: result.stdout.trimEnd() });
    if (result.stderr) entries.push({ stream: 'err', text: result.stderr.trimEnd() });
    entries.push({ stream: 'log', text: `FAIL ${label} typecheck` });
    return { ok: false, entries };
  }
  const entries = [];
  if (otherDiagnostics.length > 0) {
    const unchanged = [...new Set(otherDiagnostics.map((line) => normalizeTscPath(line.match(TSC_DIAGNOSTIC_LINE)[1])))].sort();
    const shown = unchanged.slice(0, 10).join(', ');
    entries.push({ stream: 'log', text: `WARN ${label} typecheck: ${otherDiagnostics.length} pre-existing diagnostic(s) in ${unchanged.length} unchanged file(s) suppressed (${shown}${unchanged.length > 10 ? ', …' : ''}); they fail when their own file changes` });
  }
  if (ownDiagnostics.length > 0) {
    for (const line of ownDiagnostics) entries.push({ stream: 'log', text: line });
    entries.push({ stream: 'log', text: `FAIL ${label} typecheck` });
    return { ok: false, entries };
  }
  entries.push({ stream: 'log', text: `PASS ${label} typecheck` });
  return { ok: true, entries };
}

/**
 * Acquire up to `wanted` typecheck slots under one shared deadline — the
 * parallel phase's way to hold exactly as many slots as it will run
 * compilers under, so the machine-wide cap still bounds concurrent tsc
 * processes (each held slot authorizes one concurrent check). Returns
 * the held slots — possibly fewer than `wanted` when the deadline cut
 * the scan short — or null when none could be taken; slots already
 * taken are released before returning null.
 */
export function acquireTscSlots(slotsDir, options = {}) {
  const { wanted = 1, count = 3, maxWaitMs = 900_000, now = Date.now, ...rest } = options;
  const deadline = now() + maxWaitMs;
  const slots = [];
  for (let index = 0; index < wanted; index += 1) {
    const remaining = deadline - now();
    if (remaining <= 0) break;
    const slot = acquireTscSlot(slotsDir, { ...rest, count, maxWaitMs: remaining });
    if (slot === null) break;
    slots.push(slot);
  }
  if (slots.length === 0) return null;
  return slots;
}

/**
 * Async twin of withTscSlot for the parallel phase: hold every acquired
 * slot while body(slots) runs, releasing all on success, failure,
 * timeout-free exit and on SIGINT/SIGTERM/SIGHUP — which also kills any
 * in-flight typecheck children before re-raising the signal, so an
 * interrupted run never leaks a compiler or a slot.
 */
export async function withTscSlots(slotsDir, options, body) {
  const slots = acquireTscSlots(slotsDir, options);
  if (slots === null) return { acquired: false };
  const releaseAll = () => {
    for (const slot of slots) {
      try { slot.release(); } catch { /* release must never throw during exit */ }
    }
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const handlers = signals.map((signal) => {
    const handler = () => {
      for (const child of activeTypecheckChildren) {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
      releaseAll();
      process.kill(process.pid, signal);
    };
    process.once(signal, handler);
    return [signal, handler];
  });
  process.on('exit', releaseAll);
  try {
    return { acquired: true, result: await body(slots) };
  } finally {
    process.off('exit', releaseAll);
    for (const [signal, handler] of handlers) process.off(signal, handler);
    releaseAll();
  }
}

/**
 * Run check jobs with at most `concurrency` in flight, preserving
 * submission order in the returned results. A job that throws reports
 * as its own failure instead of sinking the phase — the serial runner
 * let one check's exception abort the rest, but a parallel phase that
 * loses every other verdict to one bad job reports less, not more.
 */
export async function runCheckPool(jobs, concurrency) {
  const results = new Array(jobs.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= jobs.length) return;
      const job = jobs[index];
      try {
        results[index] = await job.run();
      } catch (error) {
        results[index] = {
          ok: false,
          entries: [
            { stream: 'err', text: error instanceof Error ? error.message : String(error) },
            { stream: 'log', text: `FAIL ${job.label}` },
          ],
        };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), jobs.length) }, worker));
  return results;
}

/** A skip line is a zero-cost job so printed order stays canonical. */
function skipTypecheckJob(text) {
  return { label: text, compiles: false, run: async () => ({ ok: true, entries: [{ stream: 'log', text }] }) };
}

/** Whole-program file-list check (contrib/, scripts/) as a pool job. */
function fileListTypecheckJob(root, files, label, spawnAsync) {
  return {
    label: `${label} typecheck`,
    compiles: true,
    run: async () => {
      const result = await spawnAsync(process.execPath, fileListTypecheckArgs(files), {
        cwd: root, timeoutMs: 300_000,
      });
      return fileListTypecheckReport(result, label);
    },
  };
}

/** Changed-file-scoped check (test/, examples+benchmarks/, root) as a pool job. */
function scopedTypecheckJob(root, files, label, spawnAsync) {
  return {
    label: `${label} typecheck`,
    compiles: true,
    run: async () => {
      const result = await spawnAsync(process.execPath, fileScopedTypecheckArgs(files), {
        cwd: root, timeoutMs: 300_000,
      });
      return scopedTypecheckReport(root, result, files, label);
    },
  };
}

/**
 * One tsconfig project check as a pool job, preserving the serial
 * runner's native-first policy: tsgo when installed (diagnostic exits
 * are final, crashes fall back), then tsc through run()'s verdict —
 * timeout is a failure, never a retry. `cache` marks the backend
 * project, whose tsc fallback alone wraps the shared tsbuildinfo
 * copyin/copyout the serial block performed.
 */
function projectTypecheckJob(root, { config, nativeLabel, tscLabel, cache }, timeout, spawnAsync, exists) {
  return {
    label: tscLabel,
    compiles: true,
    run: async () => {
      const entries = [];
      const tsgo = resolve(root, 'node_modules/.bin/tsgo');
      if (exists(tsgo)) {
        const native = await spawnAsync(tsgo, typecheckArgs(root, config), {
          cwd: root, timeoutMs: timeout * 1000,
        });
        const verdict = nativeTypecheckVerdict(native);
        if (verdict !== null) {
          // The serial runner streamed the native child's output and
          // printed only the verdict — spawn errors never reached the
          // log for a diagnostic-or-timeout result.
          if (native.stdout) entries.push({ stream: 'log', text: native.stdout.trimEnd() });
          if (native.stderr) entries.push({ stream: 'err', text: native.stderr.trimEnd() });
          entries.push({ stream: 'log', text: `${verdict ? 'PASS' : 'FAIL'} ${nativeLabel}` });
          return { ok: verdict, entries };
        }
        entries.push({ stream: 'err', text: 'Native compiler crashed; falling back to tsc' });
      }
      let cachePaths = null;
      if (cache) {
        cachePaths = tscCachePaths(root);
        try {
          copyBuildInfo(cachePaths.shared, cachePaths.local);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
      const tsc = await spawnAsync(process.execPath,
        ['node_modules/typescript/bin/tsc', ...typecheckArgs(root, config)],
        { cwd: root, timeoutMs: timeout * 1000 });
      if (tsc.stdout) entries.push({ stream: 'log', text: tsc.stdout.trimEnd() });
      if (tsc.stderr) entries.push({ stream: 'err', text: tsc.stderr.trimEnd() });
      const passed = !tsc.error && tsc.status === 0;
      if (tsc.error?.code === 'ETIMEDOUT') {
        entries.push({ stream: 'log', text: `FAIL tsc timed out after ${timeout}s` });
      } else {
        entries.push({ stream: 'log', text: `${passed ? 'PASS' : 'FAIL'} ${tscLabel}` });
      }
      if (tsc.error && tsc.error.code !== 'ETIMEDOUT' && tsc.error.message) {
        entries.push({ stream: 'err', text: tsc.error.message });
      }
      if (passed && cache) copyBuildInfo(cachePaths.local, cachePaths.shared);
      return { ok: passed, entries };
    },
  };
}

/**
 * Build the typecheck phase's job list in the serial runner's canonical
 * order — contrib, scripts, test, examples, root, backend, web, desktop —
 * with each check's skip/empty/preflight conditions evaluated exactly as
 * the serial block evaluated them, so the printed PASS/SKIP lines are
 * identical; only the scheduling changed.
 */
export function buildTypecheckJobs(root, { selection, projects, timeout, spawnAsync = spawnTypecheckAsync, exists = existsSync } = {}) {
  const jobs = [];
  const typescript = () => parserPackagePreflight(root, 'typescript', exists);

  if (!selection.contribTypecheck) {
    jobs.push(skipTypecheckJob('PASS contrib typecheck skipped: no contrib program input changed'));
  } else {
    const preflight = typescript();
    if (!preflight.ok) {
      jobs.push(skipTypecheckJob(`SKIP contrib typecheck: ${preflight.reason}`));
    } else {
      const files = contribProgramFiles(root);
      jobs.push(files.length === 0
        ? skipTypecheckJob('PASS contrib typecheck skipped: no program files under contrib/')
        : fileListTypecheckJob(root, files, 'contrib', spawnAsync));
    }
  }

  if (!selection.scriptsTypecheck) {
    jobs.push(skipTypecheckJob('PASS scripts typecheck skipped: no scripts program input changed'));
  } else {
    const preflight = typescript();
    if (!preflight.ok) {
      jobs.push(skipTypecheckJob(`SKIP scripts typecheck: ${preflight.reason}`));
    } else {
      const files = scriptsProgramFiles(root);
      jobs.push(files.length === 0
        ? skipTypecheckJob('PASS scripts typecheck skipped: no program files under scripts/')
        : fileListTypecheckJob(root, files, 'scripts', spawnAsync));
    }
  }

  if (selection.testTypecheckFiles.length === 0) {
    jobs.push(skipTypecheckJob('PASS test typecheck skipped: no changed TypeScript file under test/'));
  } else {
    const preflight = typescript();
    jobs.push(!preflight.ok
      ? skipTypecheckJob(`SKIP test typecheck: ${preflight.reason}`)
      : scopedTypecheckJob(root, selection.testTypecheckFiles, 'test', spawnAsync));
  }

  if (selection.examplesTypecheckFiles.length === 0) {
    jobs.push(skipTypecheckJob('PASS examples typecheck skipped: no changed TypeScript file under examples/ or benchmarks/'));
  } else {
    const preflight = typescript();
    jobs.push(!preflight.ok
      ? skipTypecheckJob(`SKIP examples typecheck: ${preflight.reason}`)
      : scopedTypecheckJob(root, selection.examplesTypecheckFiles, 'examples', spawnAsync));
  }

  if (selection.rootTypecheckFiles.length === 0) {
    jobs.push(skipTypecheckJob('PASS root typecheck skipped: no changed TypeScript file at the repository root'));
  } else {
    const preflight = typescript();
    jobs.push(!preflight.ok
      ? skipTypecheckJob(`SKIP root typecheck: ${preflight.reason}`)
      : scopedTypecheckJob(root, selection.rootTypecheckFiles, 'root', spawnAsync));
  }

  if (!projects.backend) {
    jobs.push(skipTypecheckJob('PASS backend typecheck skipped: no backend change'));
  } else {
    jobs.push(projectTypecheckJob(root,
      { config: 'tsconfig.json', nativeLabel: 'tsgo --noEmit', tscLabel: 'tsc --noEmit', cache: true },
      timeout, spawnAsync, exists));
  }

  if (!projects.web) {
    jobs.push(skipTypecheckJob('PASS web typecheck skipped: no changed path under src/web-ui/'));
  } else {
    jobs.push(projectTypecheckJob(root,
      { config: 'src/web-ui/tsconfig.json', nativeLabel: 'web typecheck', tscLabel: 'web typecheck', cache: false },
      timeout, spawnAsync, exists));
  }

  if (!projects.desktop) {
    jobs.push(skipTypecheckJob('PASS desktop typecheck skipped: no desktop change'));
  } else {
    jobs.push(projectTypecheckJob(root,
      { config: 'desktop/tsconfig.json', nativeLabel: 'desktop typecheck', tscLabel: 'desktop typecheck', cache: false },
      timeout, spawnAsync, exists));
  }

  return jobs;
}

/** Scope the guard's failing file lists while preserving unexpected failures. */
export function runRealioCheck(root, changed, spawn = spawnSync) {
  const result = spawn(process.execPath, ['scripts/check-realio-lane-membership.mjs'], {
    cwd: root, encoding: 'utf8',
  });
  if (result.error || result.signal || (result.status !== 0 && result.status !== 1)) {
    if (result.stdout) console.log(result.stdout.trimEnd());
    if (result.stderr) console.error(result.stderr.trimEnd());
    if (result.error) console.error(result.error.message);
    console.log('FAIL realio lane lint');
    return false;
  }
  const files = [];
  let failingSection = false;
  for (const line of (result.stderr || '').split('\n')) {
    if (line.startsWith('[check-realio-lane-membership]')) {
      failingSection = /(?:The following test files|stale KNOWN_FAST_SPAWN_FILES|stale REAL_IO_TEST_FILES|no vitest or node:test lane collects|colocated backend suites)/.test(line);
    }
    // Failing entries are repo-relative test/ paths (spawn markers, orphans)
    // or src/ paths (unregistered colocated suites).
    if (failingSection && /^ {2}(?:test|src)\//.test(line)) files.push(line.slice(2));
  }
  if (result.status === 1 && files.length === 0) {
    if (result.stderr) console.error(result.stderr.trimEnd());
    console.log('FAIL realio lane lint: unrecognized guard failure');
    return false;
  }
  const changedSet = new Set(changed);
  const relevant = files.filter((file) => changedSet.has(file));
  const unrelated = files.filter((file) => !changedSet.has(file));
  if (unrelated.length) console.warn(`WARN realio lane lint: unchanged files: ${unrelated.join(', ')}`);
  if (relevant.length) console.error(`Realio lane violations in changed files: ${relevant.join(', ')}`);
  if (result.status === 0) {
    if (result.stdout) console.log(result.stdout.trimEnd());
    if (result.stderr) console.warn(result.stderr.trimEnd());
  }
  console.log(`${relevant.length ? 'FAIL' : 'PASS'} realio lane lint`);
  return relevant.length === 0;
}

/** Check the generated registry before taking a typecheck slot. */
export function runFleetRegistryCheck(selected, run) {
  if (!selected) {
    console.log('PASS fleet registry skipped: no fleet command changed');
    return true;
  }
  if (run('fleet registry check', 'scripts/gen-fleet-registry.mjs', ['--check'])) return true;
  console.error('Run node scripts/gen-fleet-registry.mjs to update the fleet registry');
  process.exitCode = 1;
  return false;
}

/**
 * Real tree hash of the working state. The live index is copied to a private
 * GIT_INDEX_FILE so `git add -A` stages committed, staged, unstaged and
 * untracked (non-ignored) content in one pass, then `write-tree` emits the
 * hash. Copying the live index preserves its stat cache, so unchanged files
 * are not rehashed; the real index is never touched. A missing index (before
 * the first checkout materializes one) is seeded from HEAD.
 */
export function workingTreeHash(root, exec = execFileSync) {
  const gitDir = exec('git', ['rev-parse', '--git-dir'], { cwd: root, encoding: 'utf8' }).trim();
  const index = join(tmpdir(), `phantom-verify-index-${process.pid}-${randomUUID()}`);
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    try {
      copyFileSync(resolve(root, gitDir, 'index'), index);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      exec('git', ['read-tree', 'HEAD'], { cwd: root, env });
    }
    exec('git', ['add', '-A'], { cwd: root, env });
    return exec('git', ['write-tree'], { cwd: root, env, encoding: 'utf8' }).trim();
  } finally {
    rmSync(index, { force: true });
    rmSync(`${index}.lock`, { force: true });
  }
}

/** Marker root shared across worktrees through the git common dir; PHANTOM_VERIFY_PASSED_DIR relocates it. */
export function verifyPassedDir(root, env = process.env, exec = execFileSync) {
  return env.PHANTOM_VERIFY_PASSED_DIR
    || resolve(root, exec('git', ['rev-parse', '--git-common-dir'], { cwd: root, encoding: 'utf8' }).trim(), 'phantom-verify-passed');
}

/**
 * Inputs a recorded pass is valid for: the working-tree hash, the diff anchor/mode
 * (changed-file selection depends on it), and the installed checker
 * identities, whose drift can change a verdict on an identical tree.
 */
export function verifyDedupeInput(root, exec = execFileSync, exists = existsSync, read = readFileSync, comparison = verificationBase(root, exec)) {
  const version = (pkg) => {
    try {
      const parsed = JSON.parse(read(resolve(root, 'node_modules', pkg, 'package.json'), 'utf8'));
      return typeof parsed.version === 'string' ? parsed.version : '';
    } catch {
      return '';
    }
  };
  return {
    base: comparison.mode === 'merge-base' ? comparison.base : `${comparison.mode}:${comparison.base}`,
    tree: workingTreeHash(root, exec),
    eslint: eslintPreflight(root, exists).ok ? version('eslint') : '',
    typescript: version('typescript'),
    tsgo: exists(resolve(root, 'node_modules/.bin/tsgo')),
    node: process.version,
    platform: process.platform,
  };
}

/** Stable key for a dedupe marker: one sha256 over the JSON input record. */
export function verifyDedupeKey(input) {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

/** Marker lookup: a readable record whose key matches means this state already passed. */
export function readVerifyPassed(dir, key, read = readFileSync) {
  try {
    const record = JSON.parse(read(join(dir, `${key}.json`), 'utf8'));
    return record && record.key === key ? record : null;
  } catch {
    return null;
  }
}

export const VERIFY_PASSED_CAP = 256;

/**
 * Record a passing state as <dir>/<key>.json through a unique sibling so
 * readers never see a partial write, then prune the oldest markers past `cap`.
 */
export function recordVerifyPassed(dir, input, options = {}) {
  const {
    key = verifyDedupeKey(input), cap = VERIFY_PASSED_CAP, pid = process.pid,
    mkdir = mkdirSync, readdir = readdirSync, rename = renameSync, rm = rmSync,
    stat = statSync, write = writeFileSync, now = Date.now,
  } = options;
  mkdir(dir, { recursive: true });
  const target = join(dir, `${key}.json`);
  const temp = `${target}.${pid}.${randomUUID()}.tmp`;
  try {
    write(temp, `${JSON.stringify({ ...input, key, recordedAt: new Date(now()).toISOString() })}\n`);
    rename(temp, target);
  } finally {
    rm(temp, { force: true });
  }
  const entries = readdir(dir).filter((name) => name.endsWith('.json'));
  if (entries.length <= cap) return target;
  const oldest = entries.map((name) => {
    try {
      return { name, mtime: stat(join(dir, name)).mtimeMs };
    } catch {
      return { name, mtime: 0 };
    }
  }).sort((a, b) => a.mtime - b.mtime);
  for (const entry of oldest.slice(0, entries.length - cap)) rm(join(dir, entry.name), { force: true });
  return target;
}

/** Bypass flag: `--force` on argv or a truthy PHANTOM_VERIFY_FORCE reruns verify instead of skipping. */
export function verifyForceRequested(argv, env = process.env) {
  if (argv.includes('--force')) return true;
  return /^(?:1|true|yes|on)$/i.test(env.PHANTOM_VERIFY_FORCE ?? '');
}

/**
 * Build one spawn-check spec. `preflight(ctx)` returns the interpreter gate
 * ({ok, reason} or {ok, exe}/{ok, preprocess}/null when the check needs no
 * probe); a failed gate prints the same SKIP line the inline blocks did and
 * counts as a pass. `run(ctx, gate)` is the check itself.
 */
function spawnSyntaxSpec(id, filesKey, label, emptyReason, shardable, preflight, run) {
  const spec = {
    id,
    filesKey,
    shardable: shardable === true,
    label,
    emptyLine: `PASS ${label} skipped: ${emptyReason}`,
    passLine: `PASS ${label}`,
  };
  spec.run = (ctx) => {
    if (ctx.files.length === 0) {
      console.log(spec.emptyLine);
      return true;
    }
    const gate = preflight(ctx);
    if (gate && !gate.ok) {
      console.log(`SKIP ${spec.label}: ${gate.reason}`);
      return true;
    }
    return run(ctx, gate ?? {});
  };
  return spec;
}

// Canonical print order: main() has always emitted these checks in this
// sequence, and the parallel path replays merged results in the same order.
const SYNTAX_SPAWN_CHECKS = [
  spawnSyntaxSpec('python', 'python', 'python syntax check', 'no python change', false,
    () => pythonPreflight(), ({ root, files }) => runPythonSyntaxCheck(root, files)),
  spawnSyntaxSpec('shell', 'shell', 'shell syntax check', 'no shell change', false,
    () => shellPreflight(), ({ root, files }) => runShellSyntaxCheck(root, files)),
  spawnSyntaxSpec('perl', 'perl', 'perl syntax check', 'no perl change', true,
    () => perlPreflight(), ({ root, files }) => runPerlSyntaxCheck(root, files)),
  spawnSyntaxSpec('powershell', 'powershell', 'powershell syntax check', 'no powershell change', true,
    () => powershellPreflight(), ({ root, files }, gate) => runPowerShellSyntaxCheck(root, files, gate.exe)),
  spawnSyntaxSpec('node', 'node', 'node syntax check', 'no node script change', true,
    () => null, ({ root, files }) => runNodeSyntaxCheck(root, files)),
  spawnSyntaxSpec('bats', 'bats', 'bats syntax check', 'no bats change', true,
    () => batsPreflight(), ({ root, files }, gate) => runBatsSyntaxCheck(root, files, gate.preprocess)),
  spawnSyntaxSpec('detached', 'detached', 'detached script syntax check', 'no script change under src/raycast/ or examples/universe-site/', false,
    ({ root }) => parserPackagePreflight(root, 'typescript'), ({ root, files }) => runDetachedScriptCheck(root, files)),
  // Extensionless scripts whose shebang names a TypeScript runner (tsx,
  // ts-node, vite-node, bun, deno — directly or through npx/bunx) get the
  // same bundled-parser grammar check the detached trees get: the shebang
  // buckets feed only dotless basenames, so no dotted .ts ever lands here.
  spawnSyntaxSpec('typescript', 'typescript', 'typescript script syntax check', 'no typescript shebang script change', false,
    ({ root }) => parserPackagePreflight(root, 'typescript'), ({ root, files }) => runDetachedScriptCheck(root, files, spawnSync, 'typescript script syntax check')),
  spawnSyntaxSpec('xml', 'xml', 'xml syntax check', 'no xml, plist or svg change', false,
    () => pythonPreflight(spawnSync, 'changed XML files'), ({ root, files }) => runXmlSyntaxCheck(root, files)),
  spawnSyntaxSpec('rust', 'rust', 'rust syntax check', 'no rust change', true,
    () => rustPreflight(), ({ root, files }) => runRustSyntaxCheck(root, files)),
  spawnSyntaxSpec('swift', 'swift', 'swift syntax check', 'no swift change', true,
    () => swiftPreflight(), ({ root, files }) => runSwiftSyntaxCheck(root, files)),
  // Not a per-file grammar check: one package-level `swift build
  // --build-tests` of the whole custody package plus its test bundle,
  // selected by CUSTODY_PACKAGE_INPUT paths (deletions included).
  // Non-shardable — there is a single package.
  spawnSyntaxSpec('custodyPackage', 'custodyPackage', 'custody package compile check', 'no tools/custody package input change', false,
    ({ root }) => custodyPackagePreflight(root), ({ root }) => runCustodyPackageCheck(root)),
  spawnSyntaxSpec('yaml', 'yaml', 'yaml syntax check', 'no yaml or cff change', false,
    ({ root }) => parserPackagePreflight(root, 'yaml'), ({ root, files }) => runYamlSyntaxCheck(root, files)),
  // Not shardable: one child walks every selected file's jobs/steps and the
  // interpreter verdicts are already per-block spawns inside it.
  spawnSyntaxSpec('workflowRun', 'workflowRun', 'workflow run-block check', 'no workflow or action yaml change', false,
    ({ root }) => parserPackagePreflight(root, 'yaml'), ({ root, files }) => runWorkflowRunCheck(root, files)),
  spawnSyntaxSpec('toml', 'toml', 'toml syntax check', 'no toml or Cargo.lock change', false,
    ({ root }) => parserPackagePreflight(root, 'smol-toml'), ({ root, files }) => runTomlSyntaxCheck(root, files)),
  spawnSyntaxSpec('css', 'css', 'css syntax check', 'no css change', false,
    ({ root }) => cssParserPreflight(root), ({ root, files }) => runCssSyntaxCheck(root, files)),
  spawnSyntaxSpec('patch', 'patch', 'patch syntax check', 'no patch or diff change', true,
    () => null, ({ root, files }) => runPatchSyntaxCheck(root, files)),
  spawnSyntaxSpec('html', 'html', 'html payload syntax check', 'no html change', false,
    ({ root }) => htmlPayloadPreflight(root), ({ root, files }) => runHtmlPayloadCheck(root, files)),
  spawnSyntaxSpec('mdc', 'mdc', 'mdc frontmatter syntax check', 'no .mdc change', false,
    ({ root }) => parserPackagePreflight(root, 'yaml'), ({ root, files }) => runMdcSyntaxCheck(root, files)),
];

const SYNTAX_SPAWN_CHECKS_BY_ID = Object.fromEntries(SYNTAX_SPAWN_CHECKS.map((spec) => [spec.id, spec]));

/** Parallel syntax workers: enough to overlap interpreter startups, bounded so a polyglot diff cannot stampede the host. */
const SYNTAX_CHECK_WORKER_CONCURRENCY = 6;
/** A shard bigger than this many files splits again; below it worker startup costs more than the serial loop saves. */
const SYNTAX_SHARD_MIN_FILES = 8;
const SYNTAX_SHARD_MAX = 6;
/** A wedged interpreter must not stall verification forever; the per-spawn timeouts inside each check still apply first. */
const SYNTAX_CHILD_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Split a shardable check's file list into contiguous chunks. Non-shardable
 * checks and short lists stay whole; longer lists fan out to at most
 * SYNTAX_SHARD_MAX chunks so per-file interpreter spawns (swiftc -parse,
 * pwsh, perl -c, node --check, rustfmt, git apply --stat, bats preprocess)
 * overlap instead of serializing.
 */
export function planSyntaxShards(files, shardable) {
  if (!shardable || files.length < SYNTAX_SHARD_MIN_FILES) return [files];
  const count = Math.min(SYNTAX_SHARD_MAX, Math.ceil(files.length / SYNTAX_SHARD_MIN_FILES));
  const size = Math.ceil(files.length / count);
  const shards = [];
  for (let index = 0; index < files.length; index += size) shards.push(files.slice(index, index + size));
  return shards;
}

/**
 * Merge one shardable check's per-shard child results into the verdict the
 * serial run would have printed: identical SKIP lines collapse to one (the
 * preflight is deterministic, so every shard reports the same skip), per-file
 * PASS lines collapse to a single trailing PASS when every shard passed, and
 * FAIL lines — already path-qualified — are kept from every failing shard.
 * A skipped check never earns the PASS line.
 */
export function mergeSyntaxShardResults(spec, shardResults) {
  const ok = shardResults.every((result) => result.ok);
  const entries = [];
  const seenSkips = new Set();
  for (const result of shardResults) {
    for (const entry of result.entries) {
      if (entry.text === spec.passLine) continue;
      if (entry.stream === 'log' && entry.text.startsWith('SKIP ')) {
        if (seenSkips.has(entry.text)) continue;
        seenSkips.add(entry.text);
      }
      entries.push(entry);
    }
  }
  const skipped = entries.some((entry) => entry.stream === 'log' && entry.text.startsWith('SKIP '));
  if (ok && !skipped) entries.push({ stream: 'log', text: spec.passLine });
  return { ok, entries };
}

/** Read the worker task JSON ({root, files}) from stdin. */
function readSyntaxWorkerInput() {
  return new Promise((resolvePromise, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
      if (data.length > 8 * 1024 * 1024) {
        process.stdin.destroy();
        reject(new Error('syntax worker input exceeds 8 MiB'));
      }
    });
    process.stdin.on('end', () => resolvePromise(data));
    process.stdin.on('error', reject);
  });
}

/**
 * `--syntax-worker --check=<id>` mode: run one spec's syntax check on the
 * file list read from stdin and exit 0/1. The child's stdout/stderr are the
 * check's own output streams, so the parent replays them verbatim — this is
 * the same code path the sequential run uses, just in a child process.
 */
async function runSyntaxWorkerMode() {
  const id = process.argv.find((arg) => arg.startsWith('--check='))?.slice('--check='.length);
  const spec = SYNTAX_SPAWN_CHECKS_BY_ID[id];
  if (!spec || typeof spec.run !== 'function') {
    console.error(`FAIL syntax worker: unknown check '${id ?? ''}'`);
    process.exitCode = 2;
    return;
  }
  let input;
  try {
    input = JSON.parse(await readSyntaxWorkerInput());
  } catch (error) {
    console.error(`FAIL syntax worker: bad task input: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
    return;
  }
  const files = Array.isArray(input?.files) ? input.files.filter((file) => typeof file === 'string') : [];
  const root = typeof input?.root === 'string' && input.root.length > 0 ? input.root : process.cwd();
  let ok = true;
  try {
    ok = Boolean(spec.run({ root, files }));
  } catch (error) {
    console.error(`FAIL ${spec.label}: ${error?.stack ?? error}`);
    ok = false;
  }
  if (!ok) process.exitCode = 1;
}

/**
 * Run one syntax-check task in a child verify-changed process and return its
 * verdict as pool entries. stdout lines become 'log' entries and stderr lines
 * 'err' entries — the same stream split spawnResultEntries applies to the
 * typecheck jobs. A spawn failure or empty failed run still reports FAIL so a
 * dead worker can never pass silently.
 */
function runSyntaxChild(root, task) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--syntax-worker', `--check=${task.spec.id}`], {
      cwd: root, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }, SYNTAX_CHILD_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const finish = (ok, extra = []) => {
      clearTimeout(timer);
      const toLines = (text, stream) => {
        const trimmed = text.trimEnd();
        return trimmed.length === 0 ? [] : trimmed.split('\n').map((line) => ({ stream, text: line }));
      };
      const entries = [
        ...toLines(stdout, 'log'),
        ...toLines(stderr, 'err'),
        ...extra,
      ];
      if (!ok && entries.length === 0) entries.push({ stream: 'log', text: `FAIL ${task.spec.label}` });
      resolvePromise({ ok, entries });
    };
    child.on('error', (error) => finish(false, [{ stream: 'err', text: error.message }]));
    child.on('close', (code) => finish(code === 0));
    child.stdin.on('error', () => { /* child died before reading; close reports the failure */ });
    child.stdin.end(JSON.stringify({ root, files: task.files }));
  });
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  if (process.argv.includes('--syntax-worker')) {
    await runSyntaxWorkerMode();
    return;
  }
  let comparison;
  let dedupe = null;
  try {
    comparison = verificationBase(root);
    if (comparison.mode !== 'merge-base') console.log('WARN no merge base: using working-tree status and diff against HEAD');
    const input = verifyDedupeInput(root, execFileSync, existsSync, readFileSync, comparison);
    dedupe = { dir: verifyPassedDir(root), input, key: verifyDedupeKey(input) };
    if (!verifyForceRequested(process.argv.slice(2))) {
      const hit = readVerifyPassed(dedupe.dir, dedupe.key);
      if (hit) {
        console.log(`SKIP verify-changed: tree ${input.tree.slice(0, 12)} already passed${hit.recordedAt ? ` at ${hit.recordedAt}` : ''}; rerun with --force`);
        return;
      }
    }
  } catch (error) {
    console.warn(`WARN verify dedupe unavailable: ${error.message}`);
    dedupe = null;
  }
  let selection;
  let changed;
  let projects;
  let pythonFiles = [];
  let shellFiles = [];
  let perlFiles = [];
  let powershellFiles = [];
  let nodeFiles = [];
  let typescriptFiles = [];
  let githubContractTests = [];
  let repoNodeTests = [];
  let colocatedUnitTests = [];
  let textReaderTests = { unit: [], web: [] };
  let relatedImportTests = { unit: [], web: [], deferred: 0 };
  let conflictFiles = [];
  try {
    changed = collectChangedPaths(root, comparison);
    const existing = changed.filter((path) => {
      try {
        return statSync(resolve(root, path)).isFile();
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
        throw error;
      }
    });
    selection = selectChangedFiles(changed, existing);
    conflictFiles = selectConflictScanFiles(changed, existing);
    projects = typecheckProjects(changed);
    const projectNames = ['backend', 'web', 'desktop'].filter((name) => projects[name]);
    const projectScope = projectNames.length > 1
      ? `${projectNames.slice(0, -1).join(', ')} and ${projectNames.at(-1)}`
      : projectNames[0] ?? null;
    const scope = [projectScope, selection.contribTypecheck && 'contrib', selection.scriptsTypecheck && 'scripts', selection.testTypecheckFiles.length > 0 && 'test', selection.examplesTypecheckFiles.length > 0 && 'examples', selection.rootTypecheckFiles.length > 0 && 'root'].filter(Boolean).join(' and ') || 'typecheck skipped';
    console.log(`verify: ${new Set(changed).size} changed files (${comparison?.mode ?? 'merge-base'}), ${scope}${projects.backend || projects.web || projects.desktop ? ', incremental' : changed.length ? ': no project change' : ': no changes'}`);
    const shebangScripts = selectShebangScripts(changed, existing, (path) => readFirstLine(root, path));
    pythonFiles = [...new Set([...selection.pythonFiles, ...shebangScripts.python])];
    shellFiles = [...new Set([...selection.shellFiles, ...shebangScripts.shell])];
    perlFiles = [...new Set([...selection.perlFiles, ...shebangScripts.perl])];
    powershellFiles = selection.powershellFiles;
    // Dotted .js/.mjs/.cjs files join the same node --check bucket as the
    // extensionless shebang launchers — one spawn per file under node
    // itself, no interpreter preflight (see JS_FILE).
    nodeFiles = [...new Set([...selection.jsFiles, ...shebangScripts.node])];
    // The TypeScript bucket is shebang-only: dotted .ts/.tsx/.mts/.cts files
    // are covered by the tsconfig/typecheck selections and the detached
    // trees' own parser check, never by this bucket.
    typescriptFiles = shebangScripts.typescript;
    const suiteIndex = changed.some((path) => path.startsWith('.github/') || path.includes('scripts/'))
      ? githubSuiteScriptIndex(listContractModuleSources(root), (path) => {
        try {
          return readFileSync(resolve(root, path), 'utf8');
        } catch {
          return null;
        }
      })
      : null;
    const contractSuites = githubContractSuites(changed, (path) => {
      try {
        return statSync(resolve(root, path)).isFile();
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
        throw error;
      }
    }, suiteIndex);
    // Same set as DIST_BOUND_NODE in .github/scripts/ci-fast-select.mjs.
    // These suites import compiled dist/ and run from check:pack-contracts
    // after the full lane's build, not from this no-build contract step.
    const distBoundContracts = new Set(['.github/tests/ci-pack-smoke.test.mjs']);
    const deferredContracts = contractSuites.filter((suite) => distBoundContracts.has(suite));
    githubContractTests = contractSuites.filter((suite) => !distBoundContracts.has(suite));
    if (deferredContracts.length > 0) {
      console.log(`PASS github contract tests deferred until a core build: ${deferredContracts.join(', ')}`);
    }
    repoNodeTests = repoNodeTestSuites(changed, listRepoNodeTestSuites(root));
    // The registrar scan reads every test/ suite's source — skip it entirely
    // unless a colocated backend suite actually changed.
    colocatedUnitTests = selection.colocatedBackendSuites.length === 0 ? []
      : colocatedUnitRegistrars(selection.colocatedBackendSuites, listTestSuiteSources(root));
    // Text-reader and corpus-guard suites — see selectTextReaderTests.
    // gate.mjs's grep discovery and curated map give a docs or src diff
    // here the same suite verdict Merge Gate's related selection gives.
    textReaderTests = selectTextReaderTests(changed);
    // Merge Gate's related-test selection on the git-grep path — see
    // selectRelatedImportTests. A changed source now gets a local
    // behavioral verdict instead of only a typecheck; selection failure
    // warns rather than fails because the checks above stand alone.
    try {
      relatedImportTests = selectRelatedImportTests(changed);
    } catch (error) {
      console.log(`WARN related import test selection failed: ${error.message}; Merge Gate's related-test selection covers the diff`);
    }
    console.log('PASS file selection');
    const emptyTests = emptyChangedTests(existing.map((path) => resolve(root, path)));
    if (emptyTests.length) {
      console.error(`FAIL empty test files: ${emptyTests.join(', ')}`);
      console.error('A new test file must contain at least one test.');
      process.exitCode = 1;
      return;
    }
    console.log('PASS empty test check');
    const strayBackups = strayBackupFiles(changed, existing);
    if (strayBackups.length) {
      for (const path of strayBackups) console.error(`FAIL stray backup file check: ${path}`);
      console.error('Editor and patch leftovers name no grammar — lint, typecheck and every syntax check skip them, so the file would ship silently. Delete or rename it; test/fixtures/ payloads are exempt and deletions pass.');
      process.exitCode = 1;
      return;
    }
    console.log('PASS stray backup file check');
  } catch (error) {
    console.error(`FAIL file selection: ${error.message}`);
    process.exitCode = 1;
    return;
  }
  const run = (name, script, args = [], timeoutSeconds) => {
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd: root, stdio: 'inherit', timeout: timeoutSeconds && timeoutSeconds * 1000,
      killSignal: timeoutSeconds ? 'SIGKILL' : undefined,
    });
    const passed = !result.error && result.status === 0;
    if (result.error?.code === 'ETIMEDOUT') console.log(`FAIL ${name} timed out after ${timeoutSeconds}s`);
    else console.log(`${passed ? 'PASS' : 'FAIL'} ${name}`);
    if (result.error && result.error.code !== 'ETIMEDOUT') console.error(result.error.message);
    if (!passed) process.exitCode = 1;
    return passed;
  };
  if (!runFleetRegistryCheck(selection.fleetRegistry, run)) return;
  if (selection.authorityDrift && !run('authority drift', 'scripts/test-ci.mjs', ['test/authority-codeowners-310b.test.ts', 'test/authority-tier1-closure-310b.test.ts'])) {
    console.error('Review authority drift, then run npm run authority:regen');
    return;
  }
  if (selection.authorityDrift) {
    let overlay = null;
    try {
      if (comparison?.mode !== 'merge-base') console.warn('WARN authority drift on current master skipped: no merge base; local authority checks still run');
      else if (masterMovedAuthorityDrift(root)) overlay = materializeMasterOverlay(root, changed);
    } catch (error) {
      console.log(`SKIP authority drift on current master: ${error.message}`);
    }
    if (overlay) {
      try {
        const result = spawnSync(process.execPath, ['scripts/test-ci.mjs', 'test/authority-codeowners-310b.test.ts', 'test/authority-tier1-closure-310b.test.ts'], { cwd: overlay, stdio: 'inherit' });
        const passed = !result.error && result.status === 0;
        console.log(`${passed ? 'PASS' : 'FAIL'} authority drift on current master`);
        if (!passed) {
          console.error('origin/master moved since this branch forked and the combination drifts. Rebase onto origin/master, then run npm run authority:regen and review the diff.');
          process.exitCode = 1;
          return;
        }
      } finally {
        rmSync(overlay, { recursive: true, force: true });
      }
    }
  }
  // The spawn-based syntax checks below are independent probes — read-only
  // except the custody package compile, whose `swift build` writes only the
  // package's gitignored .build directory. When two or more have files to
  // check, run them as parallel child processes — shardable per-file checks
  // (swiftc, pwsh, perl -c, node --check, rustfmt, git apply --stat, bats)
  // fan out per file chunk — started here so their interpreter startups
  // overlap the docs, lint and inline-check work ahead of the typecheck
  // phase. With zero or one applicable check the sequential path below runs
  // byte-identically to before, and empty checks always keep their inline
  // skip lines.
  const syntaxFiles = {
    python: pythonFiles,
    shell: shellFiles,
    perl: perlFiles,
    powershell: powershellFiles,
    node: nodeFiles,
    typescript: typescriptFiles,
    bats: selection.batsFiles,
    detached: selection.detachedScriptFiles,
    xml: selection.xmlFiles,
    rust: selection.rustFiles,
    swift: selection.swiftFiles,
    custodyPackage: selection.custodyPackageFiles,
    yaml: selection.yamlFiles,
    workflowRun: selection.workflowRunFiles,
    toml: selection.tomlFiles,
    css: selection.cssFiles,
    patch: selection.patchFiles,
    html: selection.htmlFiles,
    mdc: selection.mdcFiles,
  };
  const syntaxPlan = SYNTAX_SPAWN_CHECKS
    .map((spec) => ({ spec, files: syntaxFiles[spec.filesKey], shards: planSyntaxShards(syntaxFiles[spec.filesKey], spec.shardable) }))
    .filter((entry) => entry.files.length > 0);
  const syntaxParallel = syntaxPlan.length >= 2;
  const syntaxPool = syntaxParallel
    ? runCheckPool(
        syntaxPlan.flatMap((entry) => entry.shards.map((files) => ({ spec: entry.spec, files })))
          .map((task) => ({
            label: `syntax ${task.spec.id}`,
            run: () => runSyntaxChild(root, task),
          })),
        SYNTAX_CHECK_WORKER_CONCURRENCY,
      )
    : null;
  /** Sequential path: run the spec inline (prints at its canonical position); parallel path defers non-empty checks to the pool. */
  const spawnSyntaxStep = (spec) => {
    const files = syntaxFiles[spec.filesKey];
    if (syntaxParallel && files.length > 0) return;
    if (!spec.run({ root, files })) process.exitCode = 1;
  };
  if (selection.docsCheck) {
    const docsPreflight = docsCheckPreflight(root);
    if (!docsPreflight.ok) {
      console.log(`SKIP docs check: ${docsPreflight.reason}; check:docs runs on CI and npm run gate`);
    } else {
      run('docs check', 'scripts/check-documentation.mjs');
    }
  } else {
    console.log('PASS docs check skipped: no markdown change or file deletion');
  }
  if (selection.docFactsCheck) {
    run('doc facts', 'scripts/test-ci.mjs', [DOC_FACTS_SUITE]);
  } else {
    console.log('PASS doc facts skipped: no agent doc, site page, manifest or src change');
  }
  if (selection.llmsIndexCheck) {
    run('docs llms index freshness', 'scripts/generate-docs-llms.mjs', ['--check']);
  } else {
    console.log('PASS docs llms index freshness skipped: no docs page or index input change');
  }
  if (selection.docsSyncCheck) {
    run('docs sync freshness', 'scripts/docs-sync.mjs', ['--check', '--local']);
  } else {
    console.log('PASS docs sync freshness skipped: no docs-sync surface input change');
  }
  if (selection.launcherDigestCheck) {
    run('canonical launcher digests', 'scripts/canonical-launcher-digests.mjs', ['--check']);
  } else {
    console.log('PASS canonical launcher digests skipped: no launcher or manifest change');
  }
  if (selection.capsGeneratedCheck) {
    run('caps generated freshness', 'scripts/test-ci.mjs', [CAPS_FRESHNESS_SUITE]);
  } else {
    console.log('PASS caps generated freshness skipped: no capability registry, generator or generated-output change');
  }
  if (selection.versionSyncCheck) {
    run('version sync check', 'scripts/sync-candidate-version.mjs', ['--check']);
  } else {
    console.log('PASS version sync check skipped: no version metadata or checker change');
  }
  if (!selection.lockfileConsistencyCheck) {
    console.log('PASS lockfile consistency check skipped: no package manifest or lockfile change');
  } else if (!runLockfileConsistencyCheck(root)) {
    process.exitCode = 1;
  }
  if (githubContractTests.length === 0) {
    console.log('PASS github contract tests skipped: no .github script or contract-suite change');
  } else if (!run('github contract tests', '--test', githubContractTests, 600)) {
    console.error('A .github contract suite failed — the same node --test job Merge Gate selects for this diff.');
  }
  if (repoNodeTests.length === 0) {
    console.log('PASS repo node tests skipped: no script-tree or repo suite change');
  } else if (!run('repo node tests', '--test', repoNodeTests, 600)) {
    console.error('A repo *.test.mjs suite failed — these node:test suites guard the repo scripts and no other lane runs them.');
  }
  // doc-facts already runs as its own step whenever docFactsCheck is on;
  // keep the text-reader merge from queueing it a second time there.
  const textReaderUnitFiles = textReaderTests.unit.filter(
    (file) => !(selection.docFactsCheck && file === DOC_FACTS_SUITE));
  // Same doc-facts dedupe as the text-reader merge: the suite already ran
  // as its own step when docFactsCheck is on.
  const relatedUnitFiles = relatedImportTests.unit.filter(
    (file) => !(selection.docFactsCheck && file === DOC_FACTS_SUITE));
  // Snap-resolved suites are pure path candidates — keep only the ones
  // with a file on disk (a snapshot module can outlive its suite).
  const snapUnitFiles = snapSuitesOnDisk(root, selection.snapUnitFiles);
  const snapWebFiles = snapSuitesOnDisk(root, selection.snapWebFiles);
  // selectRelated re-pins the diff's own test files, so count only the
  // suites the earlier selections did not already queue — the log lines
  // name marginal additions, not the selector's raw output size.
  const queuedUnitFiles = new Set([...selection.changedUnitTestFiles, ...colocatedUnitTests, ...textReaderUnitFiles, ...snapUnitFiles]);
  const relatedAddedUnit = relatedUnitFiles.filter((file) => !queuedUnitFiles.has(file));
  const queuedWebFiles = new Set([...selection.changedWebTestFiles, ...snapWebFiles, ...textReaderTests.web]);
  const relatedAddedWeb = relatedImportTests.web.filter((file) => !queuedWebFiles.has(file));
  if (relatedImportTests.deferred > 0) {
    console.log(`PASS related import tests deferred: ${relatedImportTests.deferred} suite(s) stay with Merge Gate's real-I/O, serial-CPU or dist-bound lanes`);
  }
  if (selection.changedUnitTestFiles.length === 0 && colocatedUnitTests.length === 0 && textReaderUnitFiles.length === 0 && snapUnitFiles.length === 0 && relatedUnitFiles.length === 0) {
    console.log('PASS changed unit tests skipped: no changed, text-reading or related vitest unit-lane suite');
  } else {
    const vitest = vitestPreflight(root);
    if (!vitest.ok) {
      console.log(`SKIP changed unit tests: ${vitest.reason}; Merge Gate runs them on CI`);
    } else {
      if (colocatedUnitTests.length > 0) {
        console.log(`changed unit tests: ${colocatedUnitTests.length} suite(s) register the changed colocated backend suite(s)`);
      }
      if (snapUnitFiles.length > 0) {
        console.log(`changed unit tests: ${snapUnitFiles.length} suite(s) own a changed snapshot module`);
      }
      if (textReaderUnitFiles.length > 0) {
        console.log(`changed unit tests: ${textReaderUnitFiles.length} suite(s) read a changed file as text or walk its corpus`);
      }
      if (relatedAddedUnit.length > 0) {
        console.log(`changed unit tests: ${relatedAddedUnit.length} suite(s) import or name-match a changed source (Merge Gate related-test selection, no dep graph)`);
      }
      const unitFiles = [...new Set([...queuedUnitFiles, ...relatedAddedUnit])];
      const runFiles = unitFiles.slice(0, MAX_CHANGED_UNIT_TESTS);
      if (unitFiles.length > runFiles.length) {
        console.log(`WARN changed unit tests: running first ${runFiles.length} of ${unitFiles.length}; the rest stay with Merge Gate's related-test selection`);
      }
      if (!run('changed unit tests', 'scripts/test-ci.mjs', runFiles, 600)) {
        console.error('A changed vitest unit-lane suite failed — the same hermetic runner Merge Gate uses for the related-test step.');
      }
    }
  }
  const webTestFiles = [...new Set([...queuedWebFiles, ...relatedAddedWeb])];
  if (webTestFiles.length === 0) {
    console.log('PASS changed web tests skipped: no changed, text-reading or related web-lane suite');
  } else {
    const vitest = vitestPreflight(root);
    if (!vitest.ok) {
      console.log(`SKIP changed web tests: ${vitest.reason}; Merge Gate runs them on CI`);
    } else {
      if (snapWebFiles.length > 0) {
        console.log(`changed web tests: ${snapWebFiles.length} suite(s) own a changed snapshot module`);
      }
      if (textReaderTests.web.length > 0) {
        console.log(`changed web tests: ${textReaderTests.web.length} suite(s) read a changed file as text or walk its corpus`);
      }
      if (relatedAddedWeb.length > 0) {
        console.log(`changed web tests: ${relatedAddedWeb.length} suite(s) colocate with a changed web source (Merge Gate related-test selection, no dep graph)`);
      }
      const runFiles = webTestFiles.slice(0, MAX_CHANGED_WEB_TESTS);
      if (webTestFiles.length > runFiles.length) {
        console.log(`WARN changed web tests: running first ${runFiles.length} of ${webTestFiles.length}; the rest stay with Merge Gate's web related-test selection`);
      }
      if (!run('changed web tests', 'scripts/test-ci.mjs', ['--config', 'vitest.config.web.ts', ...runFiles], 600)) {
        console.error('A changed web-lane suite failed — the same hermetic runner Merge Gate uses for the web related-test step.');
      }
    }
  }
  if (selection.orphanSuites.length === 0) {
    console.log('PASS orphan suites skipped: no orphaned-suite input changed');
  } else {
    // The orphaned suites — ORPHANED_TEST_SUITES. No lane runs
    // them, so this is their only verdict anywhere; each is hermetic
    // but gets a scratch HOME/TMPDIR/ASHLR_HOME anyway — the same
    // isolation test-ci.mjs gives its lanes — so an ambient fleet env
    // can never leak a real ~/.ashlr-runs path into a suite. The
    // ASHLR_ROUTER_RUN_INSTALL opt-in stays off: the install section
    // is a manual rehearsal, not part of the standard verdict.
    const suiteHome = mkdtempSync(join(tmpdir(), 'verify-changed-orphan-'));
    const suiteEnv = {
      ...process.env,
      HOME: suiteHome,
      TMPDIR: suiteHome,
      ASHLR_HOME: join(suiteHome, '.ashlr'),
    };
    delete suiteEnv.ASHLR_ROUTER_RUN_INSTALL;
    // Interpreter probes share the syntax steps' preflights: a missing
    // python3 or bash skips its suites — FAIL would blame the diff for
    // an environment gap, and no hosted lane covers these suites anyway.
    const interpreterProbe = { python3: pythonPreflight(spawnSync), bash: shellPreflight(spawnSync) };
    let orphanSuiteFailed = false;
    try {
      for (const suite of selection.orphanSuites) {
        const probe = suite.exe === 'node' ? null : interpreterProbe[suite.exe];
        if (probe && !probe.ok) {
          console.log(`SKIP ${suite.name}: ${suite.exe} is unavailable or did not run; no hosted lane runs this suite`);
          continue;
        }
        if (suite.requiresTsx) {
          const tsx = tsxPreflight(root);
          if (!tsx.ok) {
            console.log(`SKIP ${suite.name}: ${tsx.reason}; no hosted lane runs this suite`);
            continue;
          }
        }
        const exe = suite.exe === 'node' ? process.execPath : suite.exe;
        const result = spawnSync(exe, suite.args, {
          cwd: root, stdio: 'inherit', timeout: suite.timeout * 1000, killSignal: 'SIGKILL', env: suiteEnv,
        });
        const passed = !result.error && result.status === 0;
        if (result.error?.code === 'ETIMEDOUT') console.log(`FAIL ${suite.name} timed out after ${suite.timeout}s`);
        else console.log(`${passed ? 'PASS' : 'FAIL'} ${suite.name}`);
        if (result.error && result.error.code !== 'ETIMEDOUT') console.error(result.error.message);
        if (!passed) {
          process.exitCode = 1;
          orphanSuiteFailed = true;
        }
      }
    } finally {
      rmSync(suiteHome, { recursive: true, force: true });
    }
    if (orphanSuiteFailed) {
      console.error('An orphaned test suite failed — no hosted lane runs these suites, so this local verdict is the only one.');
    }
  }
  const preflight = eslintPreflight(root);
  if (!preflight.ok) {
    console.log(`SKIP eslint: ${preflight.reason}; Merge Gate lints on CI`);
  } else if (selection.lintFiles.length) {
    // ESLint applies its own config/ignores; explicit ignored paths are silent.
    run('eslint changed files', 'node_modules/eslint/bin/eslint.js', ['--no-warn-ignored', '--', ...selection.lintFiles.map((path) => `./${path}`)]);
  } else {
    console.log('PASS eslint skipped: no lintable file changed');
  }
  spawnSyntaxStep(SYNTAX_SPAWN_CHECKS_BY_ID.python);
  spawnSyntaxStep(SYNTAX_SPAWN_CHECKS_BY_ID.shell);
  spawnSyntaxStep(SYNTAX_SPAWN_CHECKS_BY_ID.perl);
  spawnSyntaxStep(SYNTAX_SPAWN_CHECKS_BY_ID.powershell);
  spawnSyntaxStep(SYNTAX_SPAWN_CHECKS_BY_ID.node);
  spawnSyntaxStep(SYNTAX_SPAWN_CHECKS_BY_ID.bats);
  spawnSyntaxStep(SYNTAX_SPAWN_CHECKS_BY_ID.detached);
  spawnSyntaxStep(SYNTAX_SPAWN_CHECKS_BY_ID.typescript);
  if (selection.jsonFiles.length === 0) {
    console.log('PASS json syntax check skipped: no json, webmanifest or tsbuildinfo change');
  } else if (!runJsonSyntaxCheck(root, selection.jsonFiles)) {
    process.exitCode = 1;
  }
  if (selection.jsonlFiles.length === 0) {
    console.log('PASS jsonl syntax check skipped: no jsonl change');
  } else if (!runJsonlSyntaxCheck(root, selection.jsonlFiles)) {
    process.exitCode = 1;
  }
  if (selection.encodingFiles.length === 0) {
    console.log('PASS encoded payload check skipped: no b64 or hex change');
  } else if (!runEncodedPayloadCheck(root, selection.encodingFiles)) {
    process.exitCode = 1;
  }
  if (selection.sumsFiles.length === 0) {
    console.log('PASS sums manifest check skipped: no SHA256SUMS change');
  } else if (!runSumsManifestCheck(root, selection.sumsFiles)) {
    process.exitCode = 1;
  }
  spawnSyntaxStep(SYNTAX_SPAWN_CHECKS_BY_ID.xml);
  spawnSyntaxStep(SYNTAX_SPAWN_CHECKS_BY_ID.rust);
  spawnSyntaxStep(SYNTAX_SPAWN_CHECKS_BY_ID.swift);
  spawnSyntaxStep(SYNTAX_SPAWN_CHECKS_BY_ID.custodyPackage);
  spawnSyntaxStep(SYNTAX_SPAWN_CHECKS_BY_ID.yaml);
  spawnSyntaxStep(SYNTAX_SPAWN_CHECKS_BY_ID.workflowRun);
  spawnSyntaxStep(SYNTAX_SPAWN_CHECKS_BY_ID.toml);
  spawnSyntaxStep(SYNTAX_SPAWN_CHECKS_BY_ID.css);
  if (selection.snapFiles.length === 0) {
    console.log('PASS snap syntax check skipped: no snapshot change');
  } else if (!runSnapSyntaxCheck(root, selection.snapFiles)) {
    process.exitCode = 1;
  }
  spawnSyntaxStep(SYNTAX_SPAWN_CHECKS_BY_ID.patch);
  spawnSyntaxStep(SYNTAX_SPAWN_CHECKS_BY_ID.html);
  if (selection.seatbeltFiles.length === 0) {
    console.log('PASS seatbelt syntax check skipped: no .sb change');
  } else if (!runSeatbeltSyntaxCheck(root, selection.seatbeltFiles)) {
    process.exitCode = 1;
  }
  spawnSyntaxStep(SYNTAX_SPAWN_CHECKS_BY_ID.mdc);
  if (selection.binaryFiles.length === 0) {
    console.log('PASS binary asset check skipped: no binary asset change');
  } else if (!runBinaryAssetCheck(root, selection.binaryFiles)) {
    process.exitCode = 1;
  }
  if (conflictFiles.length === 0) {
    console.log('PASS conflict marker check skipped: no changed file to scan');
  } else if (!runConflictMarkerCheck(root, conflictFiles)) {
    process.exitCode = 1;
  }
  if (selection.quarantineCheck) {
    try {
      run('quarantine ledger', 'scripts/check-quarantine-ledger.mjs', ['--base', (comparison ?? verificationBase(root)).base]);
    } catch (error) {
      console.log(`FAIL quarantine ledger: ${error.message}`);
      process.exitCode = 1;
    }
  } else {
    console.log('PASS quarantine ledger skipped: no test file or quarantine ledger change');
  }
  if (!selection.realioLaneCheck) {
    console.log('PASS realio lane lint skipped: no test file or lane input change');
  } else if (!runRealioCheck(root, changed)) {
    process.exitCode = 1;
  }
  if (!selection.verseSyncIoCheck) {
    console.log('PASS verse sync-I/O lint skipped: no verse route or checker change');
  } else {
    run('verse sync-I/O lint', 'scripts/check-verse-sync-io.mjs');
  }
  // A tree that already failed a cheap check cannot pass this run, so the
  // typecheck lane — the gate's most expensive step and a machine-wide shared
  // slot other worktrees queue on — is deferred to the rerun after the fix
  // instead of compiling a known-failed tree. Every earlier FAIL still
  // printed; only the compile is skipped, never a check's verdict.
  const typecheckSelected = projects.backend || projects.web || projects.desktop || selection.contribTypecheck || selection.scriptsTypecheck || selection.testTypecheckFiles.length > 0 || selection.examplesTypecheckFiles.length > 0 || selection.rootTypecheckFiles.length > 0;
  if (process.exitCode && typecheckSelected) {
    console.log('SKIP typecheck: an earlier check failed; fix it and rerun');
  } else if (typecheckSelected) try {
    const timeout = Number(process.env.PHANTOM_TSC_TIMEOUT_SECONDS ?? 900);
    if (!Number.isFinite(timeout) || !Number.isInteger(timeout * 1000) || timeout * 1000 < 1 || timeout * 1000 > 2_147_483_647) {
      throw new Error('PHANTOM_TSC_TIMEOUT_SECONDS must be a positive number of seconds within the supported timeout range');
    }
    mkdirSync(resolve(root, '.ashlr-gate/verify'), { recursive: true });
    const jobs = buildTypecheckJobs(root, { selection, projects, timeout });
    const compilers = jobs.reduce((count, job) => count + (job.compiles ? 1 : 0), 0);
    const held = await withTscSlots(tscSlotsDir(root), {
      wanted: Math.min(Math.max(compilers, 1), tscSlotCount()),
      count: tscSlotCount(),
      maxWaitMs: timeout * 1000,
    }, async (slots) => {
      console.log(`typecheck: ${compilers} compiler run(s), ${slots.length} at a time`);
      const results = await runCheckPool(jobs, slots.length);
      for (const result of results) {
        printCheckEntries(result.entries);
        if (!result.ok) process.exitCode = 1;
      }
      return results;
    });
    if (!held.acquired) {
      console.log(`FAIL tsc slot wait: no typecheck slot freed within ${timeout}s`);
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(`FAIL tsc cache: ${error.message}`);
    process.exitCode = 1;
  }
  // Deferred spawn-check verdicts print here — after the typecheck phase they
  // overlapped — in the checks' canonical order. Shardable checks merge their
  // per-file chunks back into the single PASS/FAIL verdict the serial run
  // printed; every other check replays its child's own output verbatim.
  if (syntaxPool) {
    const results = await syntaxPool;
    let cursor = 0;
    for (const entry of syntaxPlan) {
      const shardResults = results.slice(cursor, cursor + entry.shards.length);
      cursor += entry.shards.length;
      const merged = entry.shards.length === 1
        ? shardResults[0]
        : mergeSyntaxShardResults(entry.spec, shardResults);
      printCheckEntries(merged.entries);
      if (!merged.ok) process.exitCode = 1;
    }
  }
  if (dedupe && !process.exitCode) {
    try {
      recordVerifyPassed(dedupe.dir, dedupe.input, { key: dedupe.key });
      console.log(`PASS verify dedupe: recorded tree ${dedupe.input.tree.slice(0, 12)}`);
    } catch (error) {
      console.warn(`WARN verify dedupe record failed: ${error.message}`);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`FAIL verify-changed: ${error?.stack ?? error}`);
    process.exitCode = 1;
  });
}
