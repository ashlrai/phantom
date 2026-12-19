import assert from 'node:assert/strict';
import { test } from 'node:test';
import { URL } from 'node:url';
import { checkPhmDev } from '../scripts/check-phmdev-freshness.mjs';

const latest = '4.0.10';
const audited = '4.0.0';

function fixture({ homepage = latest, manifest = latest, evidence = audited, npm = latest,
  command = 'npm install -g @ashlr/phantom@latest', status = 200,
  releaseStatus = 200, tagStatus = 200, githubTag = `v${latest}`,
  omitCurrent = false } = {}) {
  return async (url) => {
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
