import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { CLOUD_REPO_PATTERN } from '../cloud/types.js';
import { credentialExecFile } from '../integrations/secrets.js';
import { writePrivateFileAtomicallyAsync } from '../util/private-file-write.js';
import { parseGhPullRequests } from './eval-report.js';
import { discoverFleetRepos } from './outside-prs.js';

export const EVAL_PRS_FIELDS = 'url,number,title,state,mergedAt,mergeCommit,body,headRefOid,author';
export const MAX_EXPORT_BYTES = 12 * 1024 * 1024;
export const MAX_EVAL_PRS_REPOS = 8;
export const DEFAULT_EVAL_PRS_LIMIT = 1000;
export const DEFAULT_EVAL_PRS_DAYS = 30;
const GH_MAX_BUFFER = 8 * 1024 * 1024;
const REPO_CONCURRENCY = 3;
const execFile = promisify(credentialExecFile);

export type EvalPrsGhRunner = (args: readonly string[], signal?: AbortSignal) => Promise<string | null>;

const realGh: EvalPrsGhRunner = async (args, signal) => {
  const { stdout } = await execFile('gh', [...args], {
    encoding: 'utf8', maxBuffer: GH_MAX_BUFFER, timeout: 90_000, signal, windowsHide: true,
    env: { ...process.env, GH_HOST: 'github.com', GH_NO_UPDATE_NOTIFIER: '1', GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
  });
  return stdout;
};

/** `<runs>/metrics/eval-prs.json` — the path dispatchd's eval-report probe stats. */
export const EVAL_PRS_EXPORT_RELATIVE = join('metrics', 'eval-prs.json');
export const evalPrsExportPath = (runsDir: string): string => join(runsDir, EVAL_PRS_EXPORT_RELATIVE);

type ExportRow = { mergedAt: string };
export type EvalPrsExportState = 'dry-run' | 'written' | 'missing' | 'error' | 'degraded';
export interface EvalPrsExportRepoReport { repo: string; state: 'ok' | 'failed'; rows: number }
/** The producer's whole report — the pass journal and the CLI both read this shape. */
export interface EvalPrsExportReport {
  schema: string;
  generatedAt: string;
  apply: boolean;
  repos: EvalPrsExportRepoReport[];
  /** Rows kept in the newest-first preview (bounded by MAX_EXPORT_BYTES). */
  rows: number;
  /** Rows fetched across all scoped repos before the byte cap. */
  fetchedRows: number;
  /** Fetched rows the byte cap dropped. */
  droppedRows: number;
  bytes: number;
  state: EvalPrsExportState;
  detail: string | null;
  path: string | null;
}

export interface ExportEvalPrsOptions {
  runsDir: string;
  repos?: readonly string[];
  days?: number;
  limit?: number;
  apply?: boolean;
  signal?: AbortSignal;
  gh?: EvalPrsGhRunner;
  now?: () => Date;
  discoverRepos?: (input: { runsDir: string }) => Promise<
    Awaited<ReturnType<typeof discoverFleetRepos>> | readonly string[]
  >;
}

function isRepoNameList(
  value: Awaited<ReturnType<typeof discoverFleetRepos>> | readonly string[],
): value is readonly string[] {
  return Array.isArray(value);
}

function readRows(raw: string | null, repo: string): ExportRow[] | null {
  if (raw === null || Buffer.byteLength(raw) > GH_MAX_BUFFER) return null;
  try {
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows)) return null;
    const parsed = parseGhPullRequests(raw);
    const valid = parsed.ignored === 0 && parsed.rows.every(row =>
      row.repo.toLowerCase() === repo.toLowerCase() && row.state === 'MERGED' && row.mergedAtMs !== null);
    return valid && rows.every(row => typeof row?.mergedAt === 'string' && Number.isFinite(Date.parse(row.mergedAt)))
      ? rows : null;
  } catch {
    return null;
  }
}

export async function exportEvalPrs(options: ExportEvalPrsOptions): Promise<EvalPrsExportReport> {
  const { runsDir, signal, gh = realGh, discoverRepos = discoverFleetRepos } = options;
  const now = options.now?.() ?? new Date();
  const apply = options.apply === true;
  const report: Omit<EvalPrsExportReport, 'state' | 'detail' | 'path'> = {
    schema: 'fleet.eval-prs-export.v1', generatedAt: now.toISOString(), apply,
    repos: [], rows: 0, fetchedRows: 0, droppedRows: 0, bytes: 0,
  };
  const result = (state: EvalPrsExportState, detail: string | null = null, path: string | null = null): EvalPrsExportReport =>
    ({ ...report, state, detail, path });
  const cancelled = () => result('error', 'export cancelled');
  if (signal?.aborted) return cancelled();

  let repos = options.repos;
  let discoveryIncomplete = false;
  if (repos === undefined) {
    try {
      const discovery = await discoverRepos({ runsDir });
      if (isRepoNameList(discovery)) {
        repos = [...discovery];
      } else {
        repos = [...discovery.repoCwds.keys()];
        discoveryIncomplete = discovery.degraded || discovery.jobRepo.size < discovery.jobs.length;
      }
    } catch {
      return signal?.aborted ? cancelled() : result('error', 'repo discovery failed');
    }
  }
  if (signal?.aborted) return cancelled();
  const validRepos = [...new Set(repos.filter(repo => CLOUD_REPO_PATTERN.test(repo)))];
  if (validRepos.length === 0) {
    return result('error', discoveryIncomplete ? 'repo discovery incomplete' : 'no valid owner/name repos');
  }
  if (apply && repos.some(repo => !CLOUD_REPO_PATTERN.test(repo))) {
    return result('error', 'invalid owner/name repo in export scope');
  }
  discoveryIncomplete ||= validRepos.length > MAX_EVAL_PRS_REPOS;

  const readGh = async (args: string[]) => {
    if (signal?.aborted) return null;
    try { return await gh(args, signal); } catch { return null; }
  };
  const version = await readGh(['--version']);
  if (signal?.aborted) return cancelled();
  if (version === null) return result('missing', 'gh not available');

  const days = options.days ?? DEFAULT_EVAL_PRS_DAYS;
  const since = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  const limit = options.limit ?? DEFAULT_EVAL_PRS_LIMIT;
  const rows: ExportRow[] = [];
  const scope = validRepos.slice(0, MAX_EVAL_PRS_REPOS);
  for (let offset = 0; offset < scope.length; offset += REPO_CONCURRENCY) {
    const batch = await Promise.all(scope.slice(offset, offset + REPO_CONCURRENCY).map(async repo => {
      const raw = await readGh(['pr', 'list', '--repo', repo, '--state', 'merged',
        '--search', `merged:>=${since}`, '--limit', String(limit), '--json', EVAL_PRS_FIELDS]);
      return { repo, rows: readRows(raw, repo) };
    }));
    if (signal?.aborted) return cancelled();
    for (const entry of batch) {
      report.repos.push({ repo: entry.repo, state: entry.rows === null ? 'failed' : 'ok', rows: entry.rows?.length ?? 0 });
      if (entry.rows !== null) rows.push(...entry.rows);
    }
  }

  // Keep the newest prefix for the preview and account for delimiters and the trailing newline.
  rows.sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt));
  const preview: string[] = [];
  let bytes = 3; // []\n
  for (const row of rows) {
    const json = JSON.stringify(row);
    const rowBytes = Buffer.byteLength(json) + (preview.length === 0 ? 0 : 1);
    if (bytes + rowBytes >= MAX_EXPORT_BYTES) break;
    bytes += rowBytes;
    preview.push(json);
  }
  Object.assign(report, { rows: preview.length, fetchedRows: rows.length, droppedRows: rows.length - preview.length, bytes });

  const failedRepos = report.repos.filter(repo => repo.state === 'failed').length;
  if (failedRepos === report.repos.length) return result('error', 'every repo read failed');
  if (failedRepos > 0) return result('degraded', 'one or more repo reads failed');
  if (discoveryIncomplete) return result('degraded', 'repo discovery incomplete');
  // gh cannot distinguish a complete page at the requested limit from a truncated result.
  if (report.repos.some(repo => repo.rows >= limit)) return result('degraded', 'one or more repos reached the row limit');
  if (report.droppedRows > 0) return result('degraded', 'export reached the byte limit');
  if (!apply) return result('dry-run');

  const target = evalPrsExportPath(runsDir);
  let publishing = false;
  try {
    signal?.throwIfAborted();
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    signal?.throwIfAborted();
    await writePrivateFileAtomicallyAsync(`${target}.${randomUUID()}.tmp`, target, `[${preview.join(',')}]\n`, {
      anchorPath: runsDir, label: 'eval PRs export',
      beforePublish: () => {
        signal?.throwIfAborted();
        publishing = true;
      },
    });
    return result('written', null, target);
  } catch {
    return signal?.aborted && !publishing ? cancelled() : result('error', 'could not write export');
  }
}
