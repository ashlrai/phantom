#!/usr/bin/env node
// Read-only GitHub PR activity. No changes to PRs, queues or branch rules.
import { execFileSync } from 'node:child_process';

const [repo = 'ashlrai/phantom', ...extra] = process.argv.slice(2);
if (extra.length || !/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/i.test(repo)) {
  console.error('Usage: node scripts/pr-flow.mjs [owner/repo]');
  process.exit(2);
}

const [owner, name] = repo.split('/');
const through = Math.floor(Date.now() / 1000) * 1000;
const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
const since = iso(through - 3_600_000);
const until = iso(through);
const range = `${since}..${iso(through - 1000)}`;
const ghSearch = (filters) => `repo:${repo} is:pr ${filters}`;
const query = `query($owner:String!,$name:String!,$opened:String!,$merged:String!,$closed:String!){
  opened:search(type:ISSUE,query:$opened,first:1){issueCount}
  merged:search(type:ISSUE,query:$merged,first:1){issueCount}
  closed:search(type:ISSUE,query:$closed,first:1){issueCount}
  repository(owner:$owner,name:$name){pullRequests(states:OPEN){totalCount}}
}`;

try {
  const raw = execFileSync('gh', [
    'api', 'graphql', '-f', `query=${query}`,
    '-f', `owner=${owner}`, '-f', `name=${name}`,
    '-f', `opened=${ghSearch(`created:${range}`)}`,
    '-f', `merged=${ghSearch(`is:merged merged:${range}`)}`,
    '-f', `closed=${ghSearch(`is:closed -is:merged closed:${range}`)}`,
  ], { encoding: 'utf8', timeout: 20_000, maxBuffer: 256 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const result = JSON.parse(raw);
  const d = result.data;
  const opened = d?.opened?.issueCount;
  const merged = d?.merged?.issueCount;
  const closedWithoutMerge = d?.closed?.issueCount;
  const openNow = d?.repository?.pullRequests?.totalCount;
  if (result.errors?.length || ![opened, merged, closedWithoutMerge, openNow].every(
    (value) => Number.isSafeInteger(value) && value >= 0,
  )) throw new Error('Incomplete counts');
  console.log(JSON.stringify({
    schema: 'phantom.pr-flow.v1', repository: repo, since, until,
    opened, merged, closedWithoutMerge, openNow,
    indexedNetFlow: opened - merged - closedWithoutMerge,
    caveat: 'Activity counts use GitHub search and may lag. Net excludes reopens and is not a snapshot delta.',
  }));
} catch {
  console.error('PR flow unavailable: GitHub did not return complete counts.');
  process.exitCode = 1;
}
