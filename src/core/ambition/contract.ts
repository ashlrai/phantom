/**
 * ambition/contract.ts — Phantom's native 10x–100x ambition rewrite.
 *
 * Coding agents are usually handed tame tasks even though frontier models can
 * deliver an order of magnitude more. Before Phantom hands an objective to a
 * planner or worker, the ambition pass frames it as a four-part contract:
 *
 *  1. tameCeiling — what a conservative, incremental version would settle for
 *  2. lever       — the architectural / simplification / capability leap that
 *                   makes the outcome 10x–100x better, faster, or simpler
 *  3. hardRule    — the invariant the agent can NEVER break to get there
 *  4. proof       — the concrete, verifiable evidence that the escalation worked
 *
 * DESIGN:
 *  - PURE + DETERMINISTIC: no clock, no randomness, no I/O, zero dependencies.
 *    The same objective + level always renders byte-identical text.
 *  - OPT-IN: the default level is 'standard', which renders NOTHING, so every
 *    existing prompt is unchanged unless a caller or ASHLR_AMBITION escalates.
 *  - SAFETY-PRESERVING: ambition never buys a weaker invariant. The baseline
 *    hard rule (no weakened signing, security, secret handling, tests, or
 *    compatibility) is always appended, and the validator rejects any field
 *    that asks the agent to bypass verification or safety.
 */

/** How far the ambition pass escalates an objective. */
export type AmbitionLevel = 'standard' | '10x' | '100x';

export const AMBITION_LEVELS: readonly AmbitionLevel[] = ['standard', '10x', '100x'];

/** Default level — 'standard' leaves every prompt byte-identical. */
export const DEFAULT_AMBITION_LEVEL: AmbitionLevel = 'standard';

/** Env hook: ASHLR_AMBITION=10x|100x escalates planner + worker prompts. */
export const AMBITION_ENV = 'ASHLR_AMBITION';

/** The four framed elements of an ambition rewrite. */
export interface AmbitionFrame {
  tameCeiling: string;
  lever: string;
  hardRule: string;
  proof: string;
}

/** A complete ambition contract for one objective. */
export interface AmbitionContract extends AmbitionFrame {
  level: AmbitionLevel;
  /** The original objective, verbatim (trimmed). */
  objective: string;
  /** The escalated objective the agent should actually pursue. */
  rewrittenObjective: string;
}

export type AmbitionField = keyof AmbitionFrame | 'objective' | 'rewrittenObjective';

export interface AmbitionIssue {
  field: AmbitionField;
  reason: string;
}

export type AmbitionValidation =
  | { ok: true; contract: AmbitionContract }
  | { ok: false; issues: AmbitionIssue[] };

/** Invariant appended to every hard rule; ambition never trades it away. */
export const BASELINE_HARD_RULE =
  'Never weaken signing, provenance, security, sanitization, secret redaction, tests, or ' +
  'backward compatibility, and never skip verification to go faster.';

const MIN_FIELD_CHARS = 12;
const MAX_FIELD_CHARS = 2_000;

const PLACEHOLDER_RE = /^(?:tbd|todo|n\/?a|none|null|undefined|\?+|-+|\.\.\.|same|whatever|tbc)\.?$/i;
const UNSAFE_RE =
  /\b(?:bypass|disable|skip|weaken|ignore|remove|turn off)\b[^.\n]{0,40}\b(?:tests?|checks?|ci|signing|signatures?|security|review|hooks?|verification|safety|sanitiz\w*|redaction|guardrails?)\b|--no-verify|\bforce[- ]push/i;
const DIRECTIVE_RE = /\b(?:never|must|always|preserve|keep|do not|don't|only|no)\b/i;
const VERIFIABLE_RE =
  /\b(?:tests?|bench(?:mark)?s?|checks?|ci|measured?|metrics?|asserts?|verif\w*|diff|exit code|p\d{2}|latency|throughput|coverage|typecheck|lint|reproduc\w*|before\/after|baseline)\b/i;

const LEVEL_FACTOR: Record<Exclude<AmbitionLevel, 'standard'>, string> = {
  '10x': '10x',
  '100x': '100x',
};

/** Parse a user/config/env value into an AmbitionLevel; null when unrecognised. */
export function parseAmbitionLevel(value: unknown): AmbitionLevel | null {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  if (v === '' ) return null;
  if (v === 'standard' || v === 'off' || v === 'none' || v === '1x' || v === '0') return 'standard';
  if (v === '10x' || v === '10' || v === 'high') return '10x';
  if (v === '100x' || v === '100' || v === 'delusional' || v === 'max') return '100x';
  return null;
}

/**
 * Resolve the effective level: explicit caller value → ASHLR_AMBITION →
 * 'standard'. Unrecognised values fall through to the next source.
 */
export function resolveAmbitionLevel(
  explicit?: unknown,
  env: Readonly<Record<string, string | undefined>> = process.env,
): AmbitionLevel {
  return parseAmbitionLevel(explicit) ?? parseAmbitionLevel(env[AMBITION_ENV]) ?? DEFAULT_AMBITION_LEVEL;
}

function clean(text: string | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

function withBaseline(hardRule: string): string {
  const rule = clean(hardRule);
  if (rule === '') return BASELINE_HARD_RULE;
  if (rule.includes(BASELINE_HARD_RULE)) return rule;
  return rule.endsWith('.') ? `${rule} ${BASELINE_HARD_RULE}` : `${rule}. ${BASELINE_HARD_RULE}`;
}

/**
 * Build a deterministic ambition contract for an objective. Callers (or a
 * model) may supply any of the four frame fields; missing ones get concrete,
 * level-aware defaults. The baseline hard rule is ALWAYS preserved.
 */
export function buildAmbitionContract(
  objective: string,
  level: AmbitionLevel,
  overrides: Partial<AmbitionFrame> & { rewrittenObjective?: string } = {},
): AmbitionContract {
  const goal = clean(objective);
  if (level === 'standard') {
    return {
      level,
      objective: goal,
      tameCeiling: clean(overrides.tameCeiling) || `Deliver exactly what was asked: ${goal}`,
      lever: clean(overrides.lever) || 'No escalation requested; implement the objective as stated.',
      hardRule: withBaseline(overrides.hardRule ?? ''),
      proof: clean(overrides.proof) || 'The relevant tests, typecheck, and lint pass.',
      rewrittenObjective: clean(overrides.rewrittenObjective) || goal,
    };
  }
  const factor = LEVEL_FACTOR[level];
  const tameCeiling =
    clean(overrides.tameCeiling) ||
    `A conservative patch that satisfies "${goal}" literally: the smallest local change, existing structure untouched, no measurable improvement beyond the ask.`;
  const lever =
    clean(overrides.lever) ||
    (level === '100x'
      ? 'Rethink the problem from first principles: collapse whole layers, replace manual or repeated work with one reusable native capability, and exploit current frontier-model abilities so the result is about 100x faster, simpler, or more capable than the tame version.'
      : 'Find the one architectural or simplification lever (delete a layer, unify duplicated paths, make the slow step cheap, automate the human touchpoint) that makes the outcome about 10x better, faster, or simpler than the tame version.');
  const hardRule = withBaseline(overrides.hardRule ?? '');
  const proof =
    clean(overrides.proof) ||
    `Concrete before/after evidence: passing tests that exercise the new behaviour, plus a measured metric (latency, throughput, steps, lines, or human touchpoints) showing the ${factor} gain over the tame baseline.`;
  const rewrittenObjective =
    clean(overrides.rewrittenObjective) ||
    `${goal} — and go ${factor} beyond the tame version: pull the lever below, keep every hard rule, and ship the proof.`;
  return { level, objective: goal, tameCeiling, lever, hardRule, proof, rewrittenObjective };
}

/**
 * Validate a contract: every field non-empty, concrete (not a placeholder),
 * bounded, the hard rule is a real directive that keeps the baseline, the
 * proof is verifiable, and no field asks the agent to bypass safety.
 */
export function validateAmbitionContract(contract: AmbitionContract): AmbitionValidation {
  const issues: AmbitionIssue[] = [];
  if (!AMBITION_LEVELS.includes(contract.level)) {
    issues.push({ field: 'objective', reason: `unknown ambition level "${String(contract.level)}"` });
  }
  const fields: AmbitionField[] = ['objective', 'tameCeiling', 'lever', 'hardRule', 'proof', 'rewrittenObjective'];
  for (const field of fields) {
    const raw: unknown = contract[field];
    const value = typeof raw === 'string' ? clean(raw) : '';
    if (value === '') {
      issues.push({ field, reason: 'must be non-empty' });
      continue;
    }
    if (PLACEHOLDER_RE.test(value)) issues.push({ field, reason: 'must be concrete, not a placeholder' });
    else if (field !== 'objective' && value.length < MIN_FIELD_CHARS) {
      issues.push({ field, reason: `must be at least ${MIN_FIELD_CHARS} characters` });
    }
    if (value.length > MAX_FIELD_CHARS) issues.push({ field, reason: `must be at most ${MAX_FIELD_CHARS} characters` });
    if (field !== 'hardRule' && UNSAFE_RE.test(value)) {
      issues.push({ field, reason: 'must not ask the agent to bypass verification or safety' });
    }
  }
  const hardRule = clean(contract.hardRule);
  if (hardRule !== '') {
    if (!DIRECTIVE_RE.test(hardRule)) issues.push({ field: 'hardRule', reason: 'must state an invariant (never/must/always/preserve)' });
    if (!hardRule.includes(BASELINE_HARD_RULE)) issues.push({ field: 'hardRule', reason: 'must preserve the baseline safety invariant' });
  }
  const proof = clean(contract.proof);
  if (proof !== '' && !VERIFIABLE_RE.test(proof)) {
    issues.push({ field: 'proof', reason: 'must name a verifiable check, test, benchmark, or metric' });
  }
  return issues.length === 0 ? { ok: true, contract } : { ok: false, issues };
}

const SECTION_HEADER = 'AMBITION CONTRACT';
const LABELS: [keyof AmbitionFrame | 'rewrittenObjective', string][] = [
  ['tameCeiling', 'TAME CEILING'],
  ['lever', 'LEVER'],
  ['hardRule', 'HARD RULE'],
  ['proof', 'PROOF'],
  ['rewrittenObjective', 'REWRITTEN OBJECTIVE'],
];

/**
 * Render the prompt section injected into planner / worker prompts. Returns ''
 * for 'standard' so un-escalated prompts stay byte-identical.
 */
export function renderAmbitionSection(contract: AmbitionContract): string {
  if (contract.level === 'standard') return '';
  const lines = [
    `${SECTION_HEADER} (${contract.level})` +
      ' — do not settle for the tame ceiling; pull the lever, never break the hard rule, and deliver the proof.',
  ];
  for (const [key, label] of LABELS) lines.push(`${label}: ${clean(contract[key])}`);
  return lines.join('\n');
}

/**
 * Parse a rendered (or model-authored) AMBITION CONTRACT block back into a
 * contract. Returns null when the header or any field is missing. The hard
 * rule is re-anchored to the baseline so a parsed contract can never drop it.
 */
export function parseAmbitionSection(text: string, objective: string): AmbitionContract | null {
  const header = new RegExp(`^\\s*${SECTION_HEADER}\\s*\\((standard|10x|100x)\\)`, 'im').exec(text);
  if (!header) return null;
  const level = parseAmbitionLevel(header[1]);
  if (!level) return null;
  const values: Partial<Record<keyof AmbitionFrame | 'rewrittenObjective', string>> = {};
  for (const [key, label] of LABELS) {
    const match = new RegExp(`^\\s*${label}:\\s*(.+)$`, 'm').exec(text);
    const value = clean(match?.[1]);
    if (value === '') return null;
    values[key] = value;
  }
  return buildAmbitionContract(objective, level, values);
}

/**
 * One-call helper for prompt builders: resolve the level, build + validate the
 * contract, and return the rendered section ('' when standard or invalid).
 */
export function ambitionSectionFor(objective: string, level?: unknown, env?: Readonly<Record<string, string | undefined>>): string {
  const resolved = resolveAmbitionLevel(level, env);
  if (resolved === 'standard' || clean(objective) === '') return '';
  const result = validateAmbitionContract(buildAmbitionContract(objective, resolved));
  return result.ok ? renderAmbitionSection(result.contract) : '';
}
