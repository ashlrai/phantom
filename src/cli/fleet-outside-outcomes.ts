/**
 * `phm fleet outside-outcomes` — merged-PR outcome metrics for non-fleet work.
 *
 * Lists recently-merged PRs on the repos fleet jobs touch (plus the
 * workspace checkout), keeps the ones outside-prs.ts's rules call outside
 * work, and joins each against the standing revert set so a merged-then-
 * reverted community change is visible evidence. Each row also carries
 * gh's recorded open timestamp, review evidence (open→merge minutes,
 * reviewer count, review decision), merge size (`diff`: additions,
 * deletions, changed files — null when gh returned no parseable fields)
 * and the bounded per-PR `gh pr view` check-rollup verdict (`ci`) when
 * the read returned one, plus the recorded base branch (`baseRefName`)
 * and its default-branch verdict (`baseIsDefault`) the deployment
 * stamp downstream reads.
 * Read-only: it runs `gh pr
 * list` and reads the local revert ledger; it never merges, records or
 * dispatches. Agent is recorded attribution (branch/login convention
 * first, else the body's declared "Agent used:" line, null when
 * nothing recorded matched); model is the declared model label that
 * line recorded in parentheses when it resolves consistently with the
 * attribution — author-declared evidence, never a gh-verified claim,
 * and null when undeclared, ambiguous or inconsistent.
 */
import { listOutsidePrOutcomes, outsidePrAgentFilterSlug, type OutsidePrOutcomesV1 } from '../core/fleet/outside-pr-outcomes.js';

const usage = `Usage: phm fleet outside-outcomes [--days <n>] [--author <login>] [--agent <product|unattributed>] [--json]

Merged outside-PR outcomes on fleet repos (default window: 30 days).
Per repo: merged PRs outside work touched, each marked reverted yes/no/
unknown against the standing revert ledger (unreadable ledger → unknown,
never "not reverted") plus its recorded open→merge minutes, review
evidence, diff size and check-rollup CI verdict when gh returned them.
Per author and per agent: merged counts split by standing verdict —
reverted/kept/unknown ('unknown' is unverifiable standing — missing
ledger evidence or a merge recorded into a non-default branch the
default-branch revert ledger cannot check — never a kept merge). The agent rollup is attributed by recorded evidence —
branch/login convention first, else the body's declared "Agent used:"
line (nothing recorded matched → unattributed, never guessed); model is
the declared model label that line recorded in parentheses when it
resolves consistently with the row's attribution — author-declared
evidence, null when undeclared, ambiguous or inconsistent.
--author keeps only PRs by that gh login (case-insensitive; ghost-author
rows carry no login and never match), dropping other rows before the
per-PR evidence reads. --agent keeps only PRs whose recorded attribution
is that product — 'Claude Code', 'local model' and 'local-model' resolve
through the same aliases the "Agent used:" line uses — or 'unattributed'
for rows with no recorded agent; the filter applies after attribution so
declared-agent fills still match. Both narrow the rows and every rollup;
--json echoes them under "filter". gh absent → sourceState "missing".
Read-only.`;

interface Parsed { json: boolean; days?: number; author?: string; agent?: string | null; help: boolean }

function parseArgs(args: string[]): Parsed | null {
  const parsed: Parsed = { json: false, help: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    // --days=<n> spells the same flag as --days <n> — the form the supply,
    // unfed, idle-lanes, node, org, nodes and pool parsers already take. A
    // valued flag keeps its space form too, so mixed spellings in one
    // invocation parse identically; the boolean flags stay bare, so
    // --json=1 is not --json and --daysx=5 is not --days. --author and
    // --agent take the same = or space value.
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    if (name === '--days' && parsed.days === undefined) {
      const raw = inline ?? args[++i];
      const value = raw === undefined ? NaN : Number(raw);
      if (!Number.isSafeInteger(value) || value < 1 || value > 365) return null;
      parsed.days = value;
    } else if (name === '--author' && parsed.author === undefined) {
      const raw = inline ?? args[++i];
      if (raw === undefined || raw.startsWith('--') || raw.trim() === '') return null;
      parsed.author = raw;
    } else if (name === '--agent' && parsed.agent === undefined) {
      const raw = inline ?? args[++i];
      if (raw === undefined || raw.startsWith('--') || raw.trim() === '') return null;
      const slug = outsidePrAgentFilterSlug(raw);
      if (slug === undefined) return null;
      parsed.agent = slug;
    } else if (inline === undefined && name === '--json' && !parsed.json) parsed.json = true;
    else if (inline === undefined && (name === '--help' || name === '-h')) parsed.help = true;
    else return null;
  }
  return parsed;
}

function renderText(r: OutsidePrOutcomesV1): string {
  const scope = r.filter === undefined ? []
    : [r.filter.author !== undefined ? `author ${r.filter.author}` : null,
      'agent' in r.filter ? `agent ${r.filter.agent ?? 'unattributed'}` : null].filter((s): s is string => s !== null);
  const lines = [
    `Outside PR outcomes — last ${r.windowDays}d (since ${r.since.slice(0, 10)}), revert ledger ${r.revertLedger}, gh ${r.sourceState}${scope.length > 0 ? `, ${scope.join(', ')}` : ''}.`,
  ];
  for (const repo of r.repos) {
    const reverted = repo.prs.filter((p) => p.reverted === 'yes').length;
    lines.push(`${repo.repo}: ${repo.prs.length} merged outside PR(s)${repo.state === 'degraded' ? ' (degraded)' : ''}${repo.hitLimit ? ' (hit gh limit)' : ''}, ${reverted} reverted.`);
    for (const pr of repo.prs) {
      const bits = [`merged ${pr.mergedAt.slice(0, 10)}`, `reverted ${pr.reverted}`];
      const openedMs = pr.createdAt === null ? NaN : Date.parse(pr.createdAt);
      const mergedMs = Date.parse(pr.mergedAt);
      if (Number.isFinite(openedMs) && Number.isFinite(mergedMs) && openedMs <= mergedMs) {
        bits.push(`open→merge ${Math.round((mergedMs - openedMs) / 60_000)}m`);
      }
      if (pr.reviews !== null) {
        bits.push(pr.reviews.latest === 0
          ? 'unreviewed'
          : `reviewed ${pr.reviews.latest}${pr.reviews.decision === null ? '' : ` ${pr.reviews.decision.toLowerCase().replaceAll('_', '-')}`}`);
      }
      if (pr.ci !== null) bits.push(`ci ${pr.ci}`);
      if (pr.diff !== null) bits.push(`+${pr.diff.additions}/-${pr.diff.deletions} in ${pr.diff.changedFiles} files`);
      if (pr.baseRefName !== null) bits.push(`base ${pr.baseRefName}${pr.baseIsDefault === true ? ' (default)' : pr.baseIsDefault === false ? ' (non-default)' : ''}`);
      lines.push(`  #${pr.number} ${pr.title} — ${pr.author ?? 'unknown author'}${pr.agent !== null ? ` [${pr.agent}${pr.model !== null ? `/${pr.model}` : ''}]` : ''} — ${bits.join(' — ')}`);
    }
  }
  if (r.authors.length > 0) {
    lines.push('Authors (one login pushes work for many agents — attribution lives on the agents rollup):');
    for (const a of r.authors) lines.push(`  ${a.author ?? 'unknown'}: ${a.prs} merged, ${a.reverted} reverted, ${a.kept} kept, ${a.unknown} unknown.`);
  }
  if (r.agents.length > 0) {
    lines.push('Agents (recorded attribution — branch/login convention or declared "Agent used:" line; model is the declared parenthesized label when consistent, else unknown):');
    for (const a of r.agents) lines.push(`  ${a.agent ?? 'unattributed'}: ${a.prs} merged, ${a.reverted} reverted, ${a.kept} kept, ${a.unknown} unknown.`);
  }
  return lines.join('\n');
}

export async function cmdFleetOutsideOutcomes(
  args: string[],
  deps: { list?: typeof listOutsidePrOutcomes } = {},
): Promise<number> {
  const parsed = parseArgs(args);
  // --json can sit after the flag that fails, so the usage refusal reads it
  // off raw argv — the same rule the unfed/lane-starve report family
  // follows. The report envelope is the one the sibling read reports emit.
  if (parsed === null) {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: 'fleet.outside-outcomes.v1', readOnly: true, error: usage.split('\n')[0] }));
    console.error(usage); return 2;
  }
  if (parsed.help) { console.log(usage); return 0; }
  try {
    const report = await (deps.list ?? listOutsidePrOutcomes)({
      days: parsed.days, author: parsed.author, agent: parsed.agent,
    });
    if (parsed.json) console.log(JSON.stringify(report));
    else console.log(renderText(report));
    return report.sourceState === 'missing' ? 1 : 0;
  } catch {
    console.error('outside-outcomes: read failed.');
    return 1;
  }
}
