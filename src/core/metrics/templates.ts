export interface RouterJob {
  jobId: string;
  outcome: 'merged' | 'empty' | 'incomplete' | 'failed' | 'pending';
  tokens?: number;
  impact?: { score: number; version: string };
}

export interface RouterFeed {
  schemaVersion: 1;
  available: boolean;
  jobs: RouterJob[];
}

const MIN_COMPLETED = 5;
const REWRITE_RATE = 0.3;
const OUTCOMES = new Set(['merged', 'empty', 'incomplete', 'failed', 'pending']);

export function parseRouterFeed(value: unknown): RouterFeed {
  const feed = value as Partial<RouterFeed> | null;
  if (feed?.schemaVersion !== 1 || typeof feed.available !== 'boolean' || !Array.isArray(feed.jobs) ||
      (!feed.available && feed.jobs.length > 0)) {
    throw new Error('Invalid router snapshot');
  }

  const seen = new Set<string>();
  for (const job of feed.jobs) {
    // The anchored pattern already refuses whitespace (JS `$` does not match before a trailing newline).
    if (typeof job?.jobId !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(job.jobId) ||
        !OUTCOMES.has(job.outcome) || seen.has(job.jobId.toUpperCase())) {
      throw new Error('Invalid or duplicate router job');
    }
    seen.add(job.jobId.toUpperCase());
    if (job.tokens !== undefined && (!Number.isSafeInteger(job.tokens) || job.tokens < 0)) {
      throw new Error('Invalid token observation');
    }
    if (job.impact !== undefined && (!job.impact || !Number.isFinite(job.impact.score) ||
        job.impact.score < 0 || typeof job.impact.version !== 'string' || !job.impact.version.trim())) {
      throw new Error('Invalid shared impact receipt');
    }
  }
  return { schemaVersion: 1, available: feed.available, jobs: feed.jobs };
}

function templateFamily(jobId: string): string {
  const parts = jobId.toUpperCase().split('-');
  const segments = parts[0] === 'RQ' || parts[0] === 'LAND' ? 2 : 1;
  return parts.slice(0, segments).join('-') + '-*';
}

function summarize(template: string, jobs: RouterJob[]) {
  const completed = jobs.filter(job => job.outcome !== 'pending')
    .sort((a, b) => a.jobId.localeCompare(b.jobId));
  const merged = completed.filter(job => job.outcome === 'merged');
  const empty = completed.filter(job => job.outcome === 'empty').length;
  const incomplete = completed.filter(job => job.outcome === 'incomplete').length;
  const failed = completed.filter(job => job.outcome === 'failed').length;
  const count = completed.length;
  const eligible = count >= MIN_COMPLETED;
  const rate = (observations: number) => count ? observations / count : null;

  const versions = new Set(merged.map(job => job.impact?.version));
  const compatible = versions.size <= 1 && !versions.has(undefined);
  const tokenSum = completed.every(job => job.tokens !== undefined)
    ? completed.reduce((sum, job) => sum + (job.tokens ?? 0), 0) : NaN;
  const tokens = count && Number.isSafeInteger(tokenSum) ? tokenSum : null;
  const impactSum = compatible ? merged.reduce((sum, job) => sum + (job.impact?.score ?? 0), 0) : NaN;
  const mergedImpact = count && Number.isFinite(impactSum) ? impactSum : null;
  const productivity = eligible && tokens && mergedImpact !== null ? mergedImpact / tokens * 1_000_000 : NaN;
  const recommendation = !eligible ? 'insufficient-sample' : empty / count > REWRITE_RATE
    ? 'retire-or-rewrite' : (empty + incomplete) / count > REWRITE_RATE ? 'rewrite' : 'keep';

  return {
    template, jobs: jobs.length, completed: count, pending: jobs.length - count,
    merged: merged.length, empty, incomplete, failed, mergeRate: rate(merged.length),
    emptyRate: rate(empty), incompleteRate: rate(incomplete), emptyOrIncompleteRate: rate(empty + incomplete),
    eligible, recommendation, tokens, mergedImpact,
    impactVersion: compatible ? merged[0]?.impact?.version ?? null : null,
    mergedImpactPerMillionTokens: Number.isFinite(productivity) ? productivity : null,
  };
}

export function rankTemplates(feed: RouterFeed) {
  const groups = new Map<string, RouterJob[]>();
  for (const job of feed.jobs) {
    const family = templateFamily(job.jobId);
    const jobs = groups.get(family) ?? [];
    jobs.push(job);
    groups.set(family, jobs);
  }

  const templates = [...groups].map(([family, jobs]) => summarize(family, jobs))
    .sort((a, b) => a.template.localeCompare(b.template));
  type Template = typeof templates[number];
  const eligible = templates.filter(row => row.eligible);
  const measuredImpact = eligible.filter(row => row.mergedImpactPerMillionTokens !== null);
  const versions = new Set(measuredImpact.flatMap(row => row.impactVersion === null ? [] : [row.impactVersion]));

  function rank(rows: Template[], score: (row: Template) => number | null): string[] {
    return rows.filter(row => score(row) !== null)
      .sort((a, b) => (score(b) ?? 0) - (score(a) ?? 0) || a.template.localeCompare(b.template))
      .map(row => row.template);
  }

  return {
    schemaVersion: 1,
    source: feed.available ? 'available' : 'unavailable',
    minimumCompletedJobs: MIN_COMPLETED,
    retireEmptyRateAbove: REWRITE_RATE,
    templates,
    rankings: {
      mergedImpactPerToken: versions.size > 1 ? [] : rank(measuredImpact, row => row.mergedImpactPerMillionTokens),
      mergeRate: rank(eligible, row => row.mergeRate),
      emptyOrIncompleteRate: rank(eligible, row => row.emptyOrIncompleteRate),
    },
  };
}
