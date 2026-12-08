/**
 * "Did you mean" spelling suggestions for an explicit `phm node join --caps`
 * advertisement. Capability names are an open namespace — a custom name like
 * `build` is a legitimate lane — so this check never refuses or rewrites a
 * cap; it only names the known lane spelling a non-matching cap most likely
 * meant. A typo'd cap advertises a lane no job requires, and the node
 * silently takes no work for the lane the operator intended — the same
 * first-run dead end `unverifiedCaps` names for a missing CLI binary, one
 * step earlier: the name itself is wrong.
 *
 * The vocabulary is the finite set of names the system itself defines: the
 * sign-in provider lanes, the measured community harnesses, the `gh` auth
 * lane, the oMLX local-model caps and the four provider pack caps
 * (`pack:<provider>-file|-worktree`, the packs providerLaneCap maps back to
 * codex/claude). Custom names, `phm-<version>` build stamps, runner-declared
 * `pack:*` names and `secrets:*` references stay unsuggested — file presence
 * and spelling say nothing about them.
 */
import { LOCAL_MODEL_CAPS } from '../../local-runtime/omlx/models.js';
import { isVersionCap } from './phm-version.js';
import { COMMUNITY_CLI_CANDIDATES, NODE_PROVIDERS } from './provider-binary.js';

/** Every cap spelling the fleet itself defines, sorted for deterministic
 * tie-breaks. Derived from the same sources the join's other cap checks
 * read, so a new provider or harness lands here with its lane. */
const KNOWN_CAPS: readonly string[] = Object.freeze(
  [
    ...NODE_PROVIDERS,
    ...COMMUNITY_CLI_CANDIDATES.map(candidate => candidate.cap),
    'gh',
    ...LOCAL_MODEL_CAPS,
    // providerLaneCap's PACK_PROVIDER_CAP names exactly these four.
    ...NODE_PROVIDERS.flatMap(provider => ['file', 'worktree'].map(kind => `pack:${provider}-${kind}`)),
  ].sort(),
);
const KNOWN_CAP_SET: ReadonlySet<string> = new Set(KNOWN_CAPS);

/** Shorter guesses stay conservative: a 1-2 character cap is more often an
 * intentional abbreviation than a typo, and 'gh' itself is two characters. */
const MIN_TYPED_LENGTH = 3;
/** Edit distance allowed for a suggestion: one edit for short names, two for
 * longer ones where a transposition or doubled letter still reads as the same
 * word. Anything further is a different name, not a misspelling. */
const maxDistance = (length: number): number => (length >= 6 ? 2 : 1);

/**
 * Levenshtein distance between two cap names, or null when it exceeds `limit`
 * — the early exit keeps the per-pair cost trivial (caps are at most 64
 * characters and the vocabulary is two dozen names). Standard insertion,
 * deletion and substitution cost; adjacent transpositions count as two edits,
 * which the length-scaled limit still admits for longer names.
 */
function editDistance(a: string, b: string, limit: number): number | null {
  if (Math.abs(a.length - b.length) > limit) return null;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const value = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      curr.push(value);
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > limit) return null;
    prev = curr;
  }
  const distance = prev[b.length]!;
  return distance <= limit ? distance : null;
}

/**
 * Map each advertised cap that looks like a misspelling of a known lane name
 * to that name — `{ 'gkemini': 'gemini' }`. A cap earns a suggestion only when
 * exactly one vocabulary name sits within its edit-distance limit: an
 * ambiguous near-tie suggests nothing rather than guess. A cap of four or
 * fewer characters that strictly prefixes a known name (`code` for `codex`,
 * `droi` for `droid`) is left alone — a short prefix reads as an intentional
 * abbreviation — while a longer truncation (`claud` for `claude`) still
 * earns its suggestion. Exact known spellings, version stamps and too-short
 * names never appear; the join stands as typed either way — this is advice,
 * not a gate.
 */
export function capSpellSuggestions(caps: readonly string[]): Record<string, string> {
  const suggestions: Record<string, string> = {};
  for (const cap of caps) {
    if (KNOWN_CAP_SET.has(cap) || isVersionCap(cap) || cap.length < MIN_TYPED_LENGTH || suggestions[cap] !== undefined) continue;
    const limit = maxDistance(cap.length);
    let best: string | null = null;
    let bestDistance = limit + 1;
    let ambiguous = false;
    for (const known of KNOWN_CAPS) {
      // A short strict prefix reads as an intentional abbreviation (`code`
      // for `codex`); a longer one (`claud` for `claude`) reads as a typo.
      if (cap.length <= 4 && known.startsWith(cap)) continue;
      const distance = editDistance(cap, known, limit);
      if (distance === null) continue;
      if (distance < bestDistance) { bestDistance = distance; best = known; ambiguous = false; }
      else if (distance === bestDistance) ambiguous = true;
    }
    if (best !== null && !ambiguous) suggestions[cap] = best;
  }
  return suggestions;
}
