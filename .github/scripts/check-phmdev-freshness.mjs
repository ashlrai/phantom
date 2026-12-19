import assert from 'node:assert/strict';
import console from 'node:console';
import process from 'node:process';
import { URL, pathToFileURL } from 'node:url';

const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const NPM_LATEST = 'https://registry.npmjs.org/@ashlr%2Fphantom/latest';
const GITHUB_REPO = 'https://api.github.com/repos/ashlrai/phantom';

export async function checkPhmDev(site = 'https://phm.dev', request = globalThis.fetch) {
  const origin = new URL(site);
  assert(
    origin.origin === 'https://phm.dev' ||
      (origin.protocol === 'http:' && origin.hostname === '127.0.0.1'),
    'Expected phm.dev or a loopback production build',
  );

  const fetchResponse = (url) => request(url, { signal: globalThis.AbortSignal.timeout(10_000) });
  const fetchOk = async (url) => {
    const response = await fetchResponse(url);
    assert(response.ok, `${new URL(url).origin} returned HTTP ${response.status}`);
    return response;
  };
  const [registry, homepage, manifest] = await Promise.all([
    fetchOk(NPM_LATEST).then((response) => response.json()),
    fetchOk(origin.origin).then((response) => response.text()),
    fetchOk(`${origin.origin}/docs/manifest.json`).then((response) => response.json()),
  ]);

  const { name, version } = registry;
  assert(name === '@ashlr/phantom' && typeof version === 'string' && STABLE_VERSION.test(version),
    'npm latest does not identify a stable Phantom version');

  const displayed = homepage.match(/data-workbench-version="([\d.]+)"/)?.[1]
    ?? homepage.match(/npm install -g @ashlr\/phantom@([\d.]+)</)?.[1];
  assert(homepage.includes('npm install -g @ashlr/phantom@latest'),
    'phm.dev homepage is missing the @latest install command');
  // The manifest retains publishedWorkbenchRelease as the release audit record.
  const current = manifest.currentWorkbenchRelease?.version;
  if (displayed === undefined && manifest.currentWorkbenchRelease === null) {
    // npm can publish before desktop signing and GitHub finalization. A public
    // tag confirms the version exists; the site must omit unverified claims.
    const release = await fetchResponse(`${GITHUB_REPO}/releases/tags/v${version}`);
    if (release.status === 404) {
      const tag = await (await fetchOk(`${GITHUB_REPO}/git/ref/tags/v${version}`)).json();
      assert(tag.ref === `refs/tags/v${version}`, 'GitHub tag does not match npm latest');
      return null;
    }
    assert(release.ok, `GitHub release lookup returned HTTP ${release.status}`);
  }
  assert(displayed === version && current === version,
    `phm.dev homepage displays ${displayed ?? 'no version'} and its manifest reports ${current ?? 'no version'}. npm latest is ${version}.`);
  return version;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const version = await checkPhmDev(process.argv[2]);
    console.log(version === null
      ? 'phm.dev correctly omits the current release while npm latest awaits GitHub publication.'
      : `phm.dev matches npm latest (${version}).`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
