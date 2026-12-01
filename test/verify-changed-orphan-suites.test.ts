import { describe, expect, it } from 'vitest';
import { selectChangedFiles, tsxPreflight } from '../scripts/verify-changed.mjs';

// The orphaned suites — ORPHANED_TEST_SUITES in
// scripts/verify-changed.mjs — are test files no lane discovers: vitest
// collects only test/, src/web-ui/ and desktop/, the *.test.mjs
// node:test selection covers scripts/, tests/ and test/, and
// mac-python.yml's unittest discover starts inside contrib/mac/tests/.
// fleet/tests/test_sync.py joined the table for the same reason — the
// deploy plane's sync/manifest regression suite had no verdict
// anywhere (test_profile.py is the exception, already wrapped by
// test/fleet-profile.test.ts). These cases pin which changed paths
// select which suite so an orphaned-suite input gets the local verdict
// no lane gives it — and so a suite file's own deletion never tries to
// run a file that is gone.
describe('selectChangedFiles orphanSuites', () => {
  const ids = (paths: string[], existing: string[]) =>
    selectChangedFiles(paths, existing).orphanSuites.map((suite: { id: string }) => suite.id);

  it('selects nothing for diffs outside the orphaned suite inputs', () => {
    for (const path of [
      'src/core/x.ts',
      'test/foo.test.ts',
      'scripts/verify-changed.mjs',
      'contrib/nodes/lima/phantom-node.yaml',
      'contrib/mac/tests/test_dispatchd.py',
      'contrib/mac/tests/test_restack.py',
      'contrib/mac/memguard/mac.ts',
      'contrib/mac/sandbox/test-sb17-osa.sh',
      'contrib/mac/staged/DISPATCHD-POSTRUN-PR-1/notes.md',
      'contrib/mac/staged-pin/launch.sh',
      'fleet/README.md',
      'fleet/profile/apply.py',
      'fleet/profile/profile.json',
      'fleet/tests/test_profile.py',
      'fleet/repo-owners.json',
      'docs/verify-changed.md',
    ]) {
      expect(ids([path], [path])).toEqual([]);
    }
  });

  it('maps the fleet sync suite to its fleet and contrib/mac inputs', () => {
    for (const path of [
      'fleet/sync.py',
      'fleet/manifest.json',
      'fleet/tests/test_sync.py',
      // install.sh's FILES list is a manifest-coverage input.
      'contrib/mac/install.sh',
      // Every manifest src today is contrib/mac machinery — top-level
      // files and the host-integration subtree alike. (dispatchd.py is
      // covered below: it also selects contrib-mac-fable-metadata.)
      'contrib/mac/batcher.py',
      'contrib/mac/host-integration/launch.candidate.sh',
      'contrib/mac/host-integration/verify-pool-bridge.sh',
    ]) {
      expect(ids([path], [path])).toEqual(['fleet-sync']);
    }
    // The suite file itself always counts as an input.
    expect(ids(['fleet/tests/test_sync.py'], ['fleet/tests/test_sync.py']))
      .toEqual(['fleet-sync']);
  });

  it('maps top-level contrib/router .ts files to the supervisor suite only', () => {
    for (const path of [
      'contrib/router/policy.ts',
      'contrib/router/supervisor.ts',
      'contrib/router/process.ts',
      'contrib/router/github.ts',
      'contrib/router/review-worker.ts',
      'contrib/router/supervisor.test.ts',
    ]) {
      expect(ids([path], [path])).toEqual(['contrib-router-supervisor']);
    }
  });

  it('maps every other contrib/router path to the shell suite only', () => {
    for (const path of [
      'contrib/router/ashlr-router',
      'contrib/router/install.sh',
      'contrib/router/uninstall.sh',
      'contrib/router/omlx-mac.sh',
      'contrib/router/queue-writer.mjs',
      'contrib/router/config.example.json',
      'contrib/router/com.ashlr.router.plist.in',
      'contrib/router/README.md',
      'contrib/router/SUPERVISOR.md',
      'contrib/router/lib/router_io.cjs',
      'contrib/router/lib/queue.sh',
      'contrib/router/test/router.test.sh',
    ]) {
      expect(ids([path], [path])).toEqual(['contrib-router-shell']);
    }
  });

  it('maps the bridge suite to exactly its three inputs', () => {
    for (const path of [
      'contrib/mac/bridge.test.mjs',
      'contrib/mac/pr-create.sh',
      'contrib/mac/worktree-add.sh',
    ]) {
      // These top-level contrib/mac files are also fleet-sync inputs —
      // the manifest-src namespace the suite validates — so both
      // suites are selected, in table order.
      expect(ids([path], [path])).toEqual(['contrib-mac-bridge', 'fleet-sync']);
    }
  });

  it('selects fleet-sync alone for contrib/mac files no other suite claims', () => {
    for (const path of [
      'contrib/mac/README.md',
      'contrib/mac/dispatchd-foo.py',
      'contrib/mac/pr-title.sh',
      'contrib/mac/git-safe-env.sh',
      'contrib/mac/install.sh',
      'contrib/mac/publish.sh',
      'contrib/mac/host-integration/launch.sh',
    ]) {
      expect(ids([path], [path])).toEqual(['fleet-sync']);
    }
  });

  it('maps each root-level contrib/mac python suite to its module', () => {
    expect(ids(['contrib/mac/dispatchd.py'], ['contrib/mac/dispatchd.py']))
      .toEqual(['contrib-mac-fable-metadata', 'fleet-sync']);
    expect(ids(['contrib/mac/test_fable_metadata.py'], ['contrib/mac/test_fable_metadata.py']))
      .toEqual(['contrib-mac-fable-metadata', 'fleet-sync']);
    expect(ids(['contrib/mac/launch_precheck.py'], ['contrib/mac/launch_precheck.py']))
      .toEqual(['contrib-mac-launch-precheck', 'fleet-sync']);
    expect(ids(['contrib/mac/test_launch_precheck.py'], ['contrib/mac/test_launch_precheck.py']))
      .toEqual(['contrib-mac-launch-precheck', 'fleet-sync']);
    expect(ids(['contrib/mac/branch-gardener.py'], ['contrib/mac/branch-gardener.py']))
      .toEqual(['contrib-mac-branch-gardener', 'fleet-sync']);
    expect(ids(['contrib/mac/test-branch-gardener.py'], ['contrib/mac/test-branch-gardener.py']))
      .toEqual(['contrib-mac-branch-gardener', 'fleet-sync']);
    expect(ids(['contrib/mac/com.ashlr.branch-gardener.plist.in'], ['contrib/mac/com.ashlr.branch-gardener.plist.in']))
      .toEqual(['contrib-mac-branch-gardener', 'fleet-sync']);
    expect(ids(['contrib/mac/wt-prune.py'], ['contrib/mac/wt-prune.py']))
      .toEqual(['contrib-mac-wt-prune', 'fleet-sync']);
    expect(ids(['contrib/mac/wt-prune.sh'], ['contrib/mac/wt-prune.sh']))
      .toEqual(['contrib-mac-wt-prune', 'fleet-sync']);
    expect(ids(['contrib/mac/test-wt-prune.py'], ['contrib/mac/test-wt-prune.py']))
      .toEqual(['contrib-mac-wt-prune', 'fleet-sync']);
    expect(ids(['contrib/mac/test-wt-prune.sh'], ['contrib/mac/test-wt-prune.sh']))
      .toEqual(['contrib-mac-wt-prune', 'fleet-sync']);
  });

  it('maps the restock-authority fixture to the launch precheck suite', () => {
    expect(ids(['contrib/mac/tests/fixtures/restock-authority/phm'], ['contrib/mac/tests/fixtures/restock-authority/phm']))
      .toEqual(['contrib-mac-launch-precheck']);
  });

  it('maps the release autorun guard suite to its three inputs', () => {
    for (const path of [
      'contrib/mac/release-autorun.sh',
      'contrib/mac/tests/test_guards.sh',
      'contrib/mac/tests/fixtures/release-autorun-audit-tag-1.sh',
    ]) {
      // release-autorun.sh is top-level machinery — fleet-sync joins it;
      // the tests/ paths stay fleet-sync-free.
      expect(ids([path], [path])).toEqual(path === 'contrib/mac/release-autorun.sh'
        ? ['contrib-mac-release-guards', 'fleet-sync']
        : ['contrib-mac-release-guards']);
    }
    // The other release fixtures belong to the mac-python lane's own
    // suites, not the guard script.
    expect(ids(['contrib/mac/tests/fixtures/release-autorun-rev1.sh'], ['contrib/mac/tests/fixtures/release-autorun-rev1.sh']))
      .toEqual([]);
  });

  it('maps every contrib/cruise path to the cruise suite', () => {
    for (const path of [
      'contrib/cruise/cruise/controller.py',
      'contrib/cruise/tests/test_cruise.py',
      'contrib/cruise/README.md',
    ]) {
      expect(ids([path], [path])).toEqual(['contrib-cruise']);
    }
  });

  it('selects every matching suite for a mixed diff, in table order', () => {
    const selection = selectChangedFiles(
      ['contrib/mac/dispatchd.py', 'contrib/router/policy.ts', 'contrib/cruise/README.md'],
      ['contrib/mac/dispatchd.py', 'contrib/router/policy.ts', 'contrib/cruise/README.md'],
    );
    expect(selection.orphanSuites.map((suite: { id: string }) => suite.id))
      .toEqual(['contrib-router-supervisor', 'contrib-mac-fable-metadata', 'contrib-cruise', 'fleet-sync']);
  });

  it('drops a deleted suite file — there is no file left to run', () => {
    // bridge.test.mjs is itself a fleet-sync input (top-level
    // contrib/mac machinery namespace), so deleting it still selects
    // the fleet suite — only the bridge suite drops out.
    expect(ids(['contrib/mac/bridge.test.mjs'], [])).toEqual(['fleet-sync']);
    expect(ids(['contrib/router/supervisor.test.ts'], [])).toEqual([]);
    expect(ids(['contrib/cruise/tests/test_cruise.py'], [])).toEqual([]);
    expect(ids(['fleet/tests/test_sync.py'], [])).toEqual([]);
  });

  it('still selects a suite whose input was deleted — the suite catches the breakage', () => {
    expect(ids(['contrib/mac/dispatchd.py'], [])).toEqual(['contrib-mac-fable-metadata', 'fleet-sync']);
    expect(ids(['contrib/router/policy.ts'], [])).toEqual(['contrib-router-supervisor']);
    expect(ids(['contrib/mac/release-autorun.sh'], [])).toEqual(['contrib-mac-release-guards', 'fleet-sync']);
    expect(ids(['fleet/sync.py'], [])).toEqual(['fleet-sync']);
    expect(ids(['fleet/manifest.json'], [])).toEqual(['fleet-sync']);
  });

  it('keeps a modified suite file selected — the suite still exists to run', () => {
    expect(ids(['contrib/mac/bridge.test.mjs'], ['contrib/mac/bridge.test.mjs']))
      .toEqual(['contrib-mac-bridge', 'fleet-sync']);
    expect(ids(['fleet/tests/test_sync.py'], ['fleet/tests/test_sync.py']))
      .toEqual(['fleet-sync']);
  });
});

describe('tsxPreflight', () => {
  it('is ok when node_modules/tsx/package.json exists', () => {
    const exists = (path: string) => path.endsWith('node_modules/tsx/package.json');
    expect(tsxPreflight('/repo', exists)).toEqual({ ok: true });
  });

  it('reports the npm ci remedy when the tsx package is absent', () => {
    const exists = () => false;
    const preflight = tsxPreflight('/repo', exists);
    expect(preflight.ok).toBe(false);
    expect(preflight.reason).toContain('node_modules/tsx');
    expect(preflight.reason).toContain('npm ci');
  });
});
