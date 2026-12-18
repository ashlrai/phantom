/**
 * The `https://github.com/<owner>/<repo>/pull/<n>` URL shape the ledgers
 * record, and its canonical `owner/repo#n` key. One implementation so every
 * fold keys the same pull request identically.
 */

/** Matches a GitHub pull URL; captures owner, repo and the pull number. */
export const GITHUB_PULL_URL = /^https:\/\/github\.com\/([^/?#\s]+)\/([^/?#\s]+)\/pull\/([1-9]\d*)\/?$/i;

/** `owner/repo#n` lowercased, or null when `url` is not a GitHub pull URL. */
export function pullRequestKey(url: string): string | null {
  const match = GITHUB_PULL_URL.exec(url);
  return match ? `${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}#${match[3]}` : null;
}
