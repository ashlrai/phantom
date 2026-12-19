import assert from 'node:assert/strict';
import process from 'node:process';
import { test } from 'node:test';
import { URL } from 'node:url';
import { checkPhmDev } from '../scripts/check-phmdev-freshness.mjs';

const latest = '4.0.10';
const audited = '4.0.0';

function fixture({ homepage = latest, manifest = latest, evidence = audited, npm = latest,
  command = 'npm install -g @ashlr/phantom@latest', status = 200,
  releaseStatus = 200, tagStatus = 200, githubTag = `v${latest}`,
  omitCurrent = false, calls } = {}) {
  return async (url, init) => {
    calls?.push({ url, init });
    const { hostname, pathname } = new URL(url);
    if (hostname === 'registry.npmjs.org') return globalThis.Response.json({ name: '@ashlr/phantom', version: npm });
    if (hostname === 'api.github.com' && pathname === `/repos/ashlrai/phantom/releases/tags/v${npm}`) {
      return new globalThis.Response(null, { status: releaseStatus });
    }
    if (hostname === 'api.github.com' && pathname === `/repos/ashlrai/phantom/git/ref/tags/v${npm}`) {
      return globalThis.Response.json({ ref: `refs/tags/${githubTag}` }, { status: tagStatus });
    }
    if (pathname === '/') return new globalThis.Response(`${homepage === null ? '' : `<a data-workbench-version="${homepage}">v${homepage}</a>`}<code>${command}</code>`, { status });
    if (pathname === '/docs/manifest.json') return globalThis.Response.json({
      publishedWorkbenchRelease: { version: evidence },
      currentWorkbenchRelease: omitCurrent ? undefined : manifest === null ? null : { version: manifest },
    });
    assert.fail(`Unexpected URL: ${url}`);
  };
}

test('confirms the rendered and current manifest versions against npm with older audit evidence', async () => {
  assert.equal(await checkPhmDev(undefined, fixture()), latest);
});

test('fails when either public version is stale or missing', async () => {
  await assert.rejects(checkPhmDev(undefined, fixture({ homepage: '3.30.136' })), /homepage displays 3\.30\.136/);
  await assert.rejects(checkPhmDev(undefined, fixture({ manifest: null, evidence: latest })), /manifest reports no version/);
  await assert.rejects(checkPhmDev(undefined, fixture({ omitCurrent: true })), /manifest reports no version/);
  await assert.rejects(checkPhmDev(undefined, fixture({ manifest: audited, evidence: latest })), /manifest reports 4\.0\.0/);
  await assert.rejects(checkPhmDev(undefined, fixture({ homepage: null, manifest: null })), /homepage displays no version/);
});

test('accepts the versionless site only while the npm version has a tag but no public GitHub release', async () => {
  const pending = { releaseStatus: 404, homepage: null, manifest: null };
  assert.equal(await checkPhmDev(undefined, fixture(pending)), null);
  await assert.rejects(checkPhmDev(undefined, fixture({ ...pending, homepage: audited })), /homepage displays 4\.0\.0/);
  await assert.rejects(checkPhmDev(undefined, fixture({ ...pending, manifest: audited })), /manifest reports 4\.0\.0/);
  await assert.rejects(checkPhmDev(undefined, fixture({ ...pending, omitCurrent: true })), /manifest reports no version/);
  await assert.rejects(checkPhmDev(undefined, fixture({ ...pending, tagStatus: 404 })), /returned HTTP 404/);
  await assert.rejects(checkPhmDev(undefined, fixture({ ...pending, githubTag: 'v4.0.0' })), /tag does not match/);
  await assert.rejects(checkPhmDev(undefined, fixture({ ...pending, command: 'npm install -g @ashlr/phantom' })), /missing the @latest/);
});

test('fails closed on GitHub outages and rate limits while the site omits the version', async () => {
  const absent = { homepage: null, manifest: null };
  await assert.rejects(checkPhmDev(undefined, fixture({ ...absent, releaseStatus: 503 })), /returned HTTP 503/);
  await assert.rejects(checkPhmDev(undefined, fixture({ ...absent, releaseStatus: 403 })), /returned HTTP 403/);
  assert.equal(await checkPhmDev(undefined, fixture({ releaseStatus: 403 })), latest);
});

test('rejects a pinned install, malformed npm response, or failed request', async () => {
  await assert.rejects(checkPhmDev(undefined, fixture({ command: `npm install -g @ashlr/phantom@${latest}` })), /missing the @latest/);
  await assert.rejects(checkPhmDev(undefined, fixture({ npm: '4.0.1-rc.1' })), /stable Phantom version/);
  await assert.rejects(checkPhmDev(undefined, fixture({ status: 503 })), /returned HTTP 503/);
});

test('sends GitHub API auth headers only to api.github.com when a token is configured', async () => {
  const calls = [];
  const pending = { releaseStatus: 404, homepage: null, manifest: null, calls };
  assert.equal(await checkPhmDev(undefined, fixture(pending), { githubToken: 'test-token-value' }), null);

  const githubCalls = calls.filter(({ url }) => new URL(url).origin === 'https://api.github.com');
  const otherCalls = calls.filter(({ url }) => new URL(url).origin !== 'https://api.github.com');

  assert.equal(githubCalls.length, 2);
  for (const { init } of githubCalls) {
    assert.equal(init?.headers?.Authorization, 'Bearer test-token-value');
    assert.equal(init?.headers?.Accept, 'application/vnd.github+json');
    assert.equal(typeof init?.headers?.['User-Agent'], 'string');
    assert.ok(init.headers['User-Agent'].length > 0);
  }

  assert.equal(otherCalls.length, 3);
  for (const { init } of otherCalls) {
    assert.equal(init?.headers, undefined);
  }
});

test('works without a token and omits Authorization while keeping GitHub API headers', async () => {
  const calls = [];
  const pending = { releaseStatus: 404, homepage: null, manifest: null, calls };
  assert.equal(await checkPhmDev(undefined, fixture(pending), { githubToken: '' }), null);

  const githubCalls = calls.filter(({ url }) => new URL(url).origin === 'https://api.github.com');
  assert.equal(githubCalls.length, 2);
  for (const { init } of githubCalls) {
    assert.equal(init?.headers?.Authorization, undefined);
    assert.equal(init?.headers?.Accept, 'application/vnd.github+json');
    assert.ok(init?.headers?.['User-Agent']?.length > 0);
  }
});

test('reads GITHUB_TOKEN and falls back to GH_TOKEN from process.env', async () => {
  const prevGithubToken = process.env.GITHUB_TOKEN;
  const prevGhToken = process.env.GH_TOKEN;
  try {
    process.env.GITHUB_TOKEN = 'env-github-token';
    process.env.GH_TOKEN = 'env-gh-token';
    const primaryCalls = [];
    assert.equal(
      await checkPhmDev(undefined, fixture({ releaseStatus: 404, homepage: null, manifest: null, calls: primaryCalls })),
      null,
    );
    const primaryGithub = primaryCalls.filter(({ url }) => new URL(url).origin === 'https://api.github.com');
    assert.equal(primaryGithub.length, 2);
    for (const { init } of primaryGithub) {
      assert.equal(init?.headers?.Authorization, 'Bearer env-github-token');
    }

    delete process.env.GITHUB_TOKEN;
    const fallbackCalls = [];
    assert.equal(
      await checkPhmDev(undefined, fixture({ releaseStatus: 404, homepage: null, manifest: null, calls: fallbackCalls })),
      null,
    );
    const fallbackGithub = fallbackCalls.filter(({ url }) => new URL(url).origin === 'https://api.github.com');
    assert.equal(fallbackGithub.length, 2);
    for (const { init } of fallbackGithub) {
      assert.equal(init?.headers?.Authorization, 'Bearer env-gh-token');
    }
    for (const { init } of fallbackCalls.filter(({ url }) => new URL(url).origin !== 'https://api.github.com')) {
      assert.equal(init?.headers, undefined);
    }
  } finally {
    if (prevGithubToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGithubToken;
    if (prevGhToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = prevGhToken;
  }
});
