/* global Buffer, process, console */
// release-please parses every open release PR body before it does anything
// else. When a body overflows, the full notes live in release-notes.md on the
// `<head>--release-notes` branch. If a run is cut short after that branch is
// created but before the file lands, every later run fails with "Failed to
// find file: release-notes.md" and the release PR is wedged (run 49179467057,
// release PR #12907). Seed a minimal parseable file on such a branch; the next
// release-please refresh overwrites it with the real notes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { requireRepositoryMetadata, requireRepositoryReference } from './github-repository-binding.mjs';

const OVERFLOW = /This release is too large to preview in the pull request body\. View the full release notes here: (\S+)/;
const TITLE_VERSION = /^chore\([^)]+\): release (\d+\.\d+\.\d+)$/;
const SHA = /^[a-f0-9]{40}$/;

export function placeholderNotes(repository, version) {
  return `:robot: I have created a release *beep* *boop*
---


## [${version}](https://github.com/${repository}/releases/tag/v${version})

Full release notes are regenerated on the next release-please refresh.

---
This PR was generated with [Release Please](https://github.com/googleapis/release-please). See [documentation](https://github.com/googleapis/release-please#release-please).
`;
}

export async function healReleaseNotesBranches({ repository, read, write }) {
  const base = `repos/${repository}`;
  requireRepositoryMetadata(repository, await read(base));
  const healed = [];
  for (let page = 1; page <= 3; page++) {
    const pulls = await read(`${base}/pulls?state=open&base=master&per_page=100&page=${page}`);
    assert.ok(Array.isArray(pulls) && pulls.length <= 100);
    for (const pr of pulls) {
      const head = pr.head?.ref;
      if (typeof head !== 'string' || !head.startsWith('release-please--') || !/^[A-Za-z0-9._-]+$/.test(head)) continue;
      requireRepositoryReference(repository, pr.head.repo);
      const version = TITLE_VERSION.exec(pr.title ?? '')?.[1];
      const url = OVERFLOW.exec(pr.body ?? '')?.[1];
      if (!version || !url) continue;
      const notesBranch = `${head}--release-notes`;
      // Only the exact branch release-please itself derives from the head.
      if (url !== `https://github.com/${repository}/blob/${notesBranch}/release-notes.md`) continue;
      const file = await read(`${base}/contents/release-notes.md?ref=${encodeURIComponent(notesBranch)}`);
      if (file !== null) continue;
      if (await read(`${base}/git/ref/heads/${encodeURIComponent(notesBranch)}`) === null) {
        const master = await read(`${base}/branches/master`);
        assert.match(master?.commit?.sha ?? '', SHA);
        await write('POST', `${base}/git/refs`, { ref: `refs/heads/${notesBranch}`, sha: master.commit.sha });
      }
      await write('PUT', `${base}/contents/release-notes.md`, {
        message: `chore(release): seed release-notes.md for ${version}`,
        content: Buffer.from(placeholderNotes(repository, version)).toString('base64'),
        branch: notesBranch,
      });
      healed.push(notesBranch);
    }
    if (pulls.length < 100) break;
  }
  return { healed };
}

const api = (method, endpoint, payload) => {
  const output = execFileSync('gh', ['api', '--hostname', 'github.com', '-X', method, endpoint, ...(payload ? ['--input', '-'] : [])],
    { input: payload ? JSON.stringify(payload) : undefined, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 30_000 });
  return output.trim() ? JSON.parse(output) : null;
};
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    assert.equal(process.env.GITHUB_REF, 'refs/heads/master');
    const result = await healReleaseNotesBranches({ repository: process.env.GITHUB_REPOSITORY,
      read: async endpoint => {
        try { return api('GET', endpoint); }
        catch (error) {
          if (/HTTP 404/.test(String(error.stderr))) return null;
          throw error;
        }
      }, write: async (method, endpoint, payload) => api(method, endpoint, payload) });
    console.log(JSON.stringify(result));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
