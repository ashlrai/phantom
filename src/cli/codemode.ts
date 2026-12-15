/**
 * `phm codemode` — recurring fleet jobs compiled into replayable scripts.
 *
 *   phm codemode status [--json]
 *   phm codemode compile [--family <f>] [--days <n>] [--min-runs <n>] [--dry-run] [--json]
 *   phm codemode replay --job <id> [--prompt-file <path>] [--no-record] [--force] [--json]
 *   phm codemode savings [--json]
 *   phm codemode candidates [--days <n>] [--json]
 *
 * Replay runs only read-only gh/git probes and never calls a model. Exit codes
 * for replay: 0 settled (noop receipt), 20 fall back to the agent run,
 * 3 no promoted script for the job, 2 usage. See docs/CODE-MODE.md.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { BUILTIN_TEMPLATES, familyForJob, templateFor } from '../core/codemode/builtin.js';
import { candidates, gatherEvidence, readFinishes, sinceIso } from '../core/codemode/evidence.js';
import { replay, spawnRunner } from '../core/codemode/replay.js';
import { cheapestLane, parseRoster } from '../core/codemode/route.js';
import {
  appendLedger,
  isDemoted,
  listCompiled,
  nextCompiled,
  readCompiled,
  readLedger,
  runsRoot,
  savings,
  writeCompiled,
} from '../core/codemode/store.js';
import type { Runner } from '../core/codemode/types.js';

export const CODEMODE_USAGE = [
  'Usage: phm codemode status [--json]',
  '       phm codemode compile [--family <f>] [--days <n>] [--min-runs <n>] [--dry-run] [--json]',
  '       phm codemode replay --job <id> [--prompt-file <path>] [--no-record] [--force] [--json]',
  '       phm codemode savings [--json]',
  '       phm codemode candidates [--days <n>] [--json]',
  '',
  'Code mode compiles recurring fleet jobs into versioned scripts of read-only probes.',
  'replay settles a job with no model call (exit 0) or falls back to the agent run (exit 20).',
].join('\n');

export interface CodemodeDeps {
  runs?: string;
  runner?: Runner;
  now?: () => Date;
  out?: (s: string) => void;
  err?: (s: string) => void;
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function intFlag(args: string[], name: string, dflt: number): number | null {
  const v = flag(args, name);
  if (v === undefined) return dflt;
  return /^[0-9]+$/.test(v) ? Number(v) : null;
}

const fmtS = (s: number): string => (s >= 3600 ? (s / 3600).toFixed(1) + 'h' : s >= 60 ? Math.round(s / 60) + 'm' : s + 's');

export async function runCodemodeCli(args: string[], deps: CodemodeDeps = {}): Promise<number> {
  const out = deps.out ?? ((s: string) => process.stdout.write(s + '\n'));
  const err = deps.err ?? ((s: string) => process.stderr.write(s + '\n'));
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help' || args.length === 0) {
    out(CODEMODE_USAGE);
    return 0;
  }
  const runs = deps.runs ?? runsRoot();
  const now = deps.now ?? (() => new Date());
  const json = args.includes('--json');
  const [verb] = args;

  if (verb === 'status') {
    const ledger = readLedger(runs);
    const sav = new Map(savings(ledger).map((s) => [s.family, s]));
    const fams = BUILTIN_TEMPLATES.map((t) => {
      const c = readCompiled(runs, t.family);
      return {
        family: t.family,
        title: t.title,
        match: t.match,
        compiled: c ? { version: c.version, status: c.status, demoted: isDemoted(c, ledger), compiledAt: c.compiledAt, evidenceRuns: c.evidence.runs, minRuns: c.evidence.minRuns, baseline: c.evidence.baseline } : null,
        savings: sav.get(t.family) ?? null,
      };
    });
    if (json) out(JSON.stringify({ schema: 'phantom.codemode-status/v1', runsDir: runs, families: fams }, null, 2));
    else {
      for (const f of fams) {
        const c = f.compiled;
        const state = !c ? 'not compiled' : c.demoted ? 'v' + c.version + ' demoted (drift) - recompile' : 'v' + c.version + ' ' + c.status + ' (' + c.evidenceRuns + '/' + c.minRuns + ' runs)';
        const s = f.savings;
        out(f.family.padEnd(12) + ' ' + state + (s ? '  replays ' + s.replays + ', settled ' + s.noops + ', saved ' + fmtS(s.wallSavedS) + (s.tokensSaved !== null ? ', ~' + s.tokensSaved + ' tok' : '') : ''));
      }
    }
    return 0;
  }

  if (verb === 'compile') {
    const days = intFlag(args, '--days', 14);
    const minRuns = intFlag(args, '--min-runs', 3);
    const fam = flag(args, '--family');
    if (days === null || minRuns === null || (fam !== undefined && !templateFor(fam))) {
      err(CODEMODE_USAGE);
      return 2;
    }
    const temps = fam ? [templateFor(fam)!] : BUILTIN_TEMPLATES;
    const finishes = readFinishes(join(runs, 'metrics', 'jobs.jsonl'), sinceIso(now(), days));
    const ledger = readLedger(runs);
    const results = temps.map((t) => {
      const prev = readCompiled(runs, t.family);
      const ev = gatherEvidence(t, { runsDir: runs, windowDays: days, minRuns, now: now(), finishes });
      const d = nextCompiled(t, ev, prev, prev ? isDemoted(prev, ledger) : false, now());
      const path = args.includes('--dry-run') ? null : writeCompiled(runs, d.script);
      return { family: t.family, version: d.script.version, status: d.script.status, changed: d.changed, why: d.why, evidence: ev, path };
    });
    if (json) out(JSON.stringify({ schema: 'phantom.codemode-compile/v1', dryRun: args.includes('--dry-run'), results }, null, 2));
    else for (const r of results) out(r.family.padEnd(12) + ' v' + r.version + ' ' + r.status + ' (' + r.evidence.runs + ' runs with the probe, ' + r.evidence.logsRead + ' logs read; ' + r.why + ')' + (r.path ? '' : ' [dry-run]'));
    return 0;
  }

  if (verb === 'replay') {
    const job = flag(args, '--job');
    if (!job || !/^[A-Za-z0-9._-]+$/.test(job)) {
      err(CODEMODE_USAGE);
      return 2;
    }
    const family = familyForJob(job);
    const script = family ? readCompiled(runs, family) : null;
    const ledger = readLedger(runs);
    if (!script || (!args.includes('--force') && (script.status !== 'promoted' || isDemoted(script, ledger)))) {
      const why = !family ? 'no family matches ' + job : !script ? family + ' is not compiled (run phm codemode compile)' : family + ' v' + script.version + ' is ' + (isDemoted(script, ledger) ? 'demoted by drift' : script.status);
      if (json) out(JSON.stringify({ schema: 'phantom.codemode-replay/v1', job, verdict: 'none', reason: why }));
      else err('codemode: ' + why);
      return 3;
    }
    const pf = flag(args, '--prompt-file') ?? [join(runs, job + '.prompt'), join(runs, 'queue', 'prompts', job + '.md')].find((p) => existsSync(p)) ?? '';
    const prompt = existsSync(pf) ? readFileSync(pf, 'utf8') : '';
    const res = await replay(script, { job, prompt }, deps.runner ?? spawnRunner);
    const route = res.verdict === 'fallback' ? cheapestLane(parseRoster(prompt)) : null;
    if (!args.includes('--no-record')) appendLedger(runs, res, script, 'phm', now());
    if (json) out(JSON.stringify({ ...res, route }, null, 2));
    else out((res.verdict === 'noop' ? 'SETTLED ' : 'FALLBACK ') + job + ' [' + res.family + ' v' + res.version + '] ' + res.reason + ' in ' + res.wallMs + 'ms' + (route ? '; cheapest lane ' + route.lane : ''));
    return res.verdict === 'noop' ? 0 : 20;
  }

  if (verb === 'savings') {
    const rows = savings(readLedger(runs));
    if (json) out(JSON.stringify({ schema: 'phantom.codemode-savings/v1', families: rows }, null, 2));
    else if (!rows.length) out('No code mode replays recorded yet.');
    else for (const s of rows) out(s.family.padEnd(12) + ' replays ' + s.replays + ', settled ' + s.noops + ', fell back ' + s.fallbacks + ', drift ' + s.drifts + ', agent time saved ' + fmtS(s.wallSavedS) + ', tokens saved ' + (s.tokensSaved ?? 'unknown') + ', median replay ' + (s.medianReplayMs ?? '-') + 'ms');
    return 0;
  }

  if (verb === 'candidates') {
    const days = intFlag(args, '--days', 7);
    if (days === null) {
      err(CODEMODE_USAGE);
      return 2;
    }
    const rows = candidates(readFinishes(join(runs, 'metrics', 'jobs.jsonl'), sinceIso(now(), days)));
    const compiled = new Set(listCompiled(runs).map((s) => s.family));
    const withFam = rows.map((c) => ({ ...c, family: familyForJob(c.type.replace(/#/g, '1')) ?? null }));
    if (json) out(JSON.stringify({ schema: 'phantom.codemode-candidates/v1', windowDays: days, candidates: withFam.map((c) => ({ ...c, compiled: c.family ? compiled.has(c.family) : false })) }, null, 2));
    else for (const c of withFam) out(c.type.padEnd(40) + ' runs ' + String(c.runs).padStart(4) + '  empty ' + String(c.emptyRuns).padStart(4) + '  ' + String(c.wallH).padStart(5) + 'h' + (c.family ? '  -> ' + c.family : ''));
    return 0;
  }

  err(CODEMODE_USAGE);
  return 2;
}
