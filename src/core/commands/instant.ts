/**
 * core/commands/instant.ts — instant commands: a small English grammar for the
 * fleet commands people say most, matched before any model call.
 *
 *   "status"                              → phm status
 *   "fleet status" · "how's the fleet"    → phm fleet status
 *   "what's blocked" · "what needs me"    → phm approvals
 *   "merge ready PRs" · "arm auto merge"  → phm prs arm-sweep   (changes state)
 *   "triage PRs" · "open PRs"             → phm prs triage
 *   "pause fleet" · "stop the fleet"      → phm fleet pause     (changes state)
 *   "resume fleet" · "unpause the fleet"  → phm fleet resume    (changes state)
 *   "rerun CI" · "CI reruns"              → phm ci reruns       (the rerun journal)
 *   "release status" · "what's released"  → phm release status
 *   "throughput" · "merge speed"          → phm throughput
 *
 * A match only NAMES a catalog command; it never runs one. Callers hand the
 * name to the same surface a typed request reaches (the ⌘K palette), so every
 * existing gate still applies: a state-changing command asks first, the KILL
 * switch and authority checks run where the command runs, and nothing runs by
 * voice alone. Anything else — including a phrase that only looks like one of
 * these ("pause the fleet after this merge") — returns null and goes to the
 * model exactly as before. Pure and synchronous: no model, network or key.
 * Inspired by Freefall's instant commands (MIT, github.com/walidboulanouar/freefall).
 */
import type { CatalogCommand } from './catalog.js';

/** Longest utterance considered; longer text is never an instant command. */
export const INSTANT_MAX_CHARS = 120;

interface Rule { name: string; pattern: RegExp }

const PRS = '(?:prs|pull requests|pr)';
const RULES: readonly Rule[] = [
  { name: 'status', pattern: /^(?:status|attention board|repo status)$/ },
  { name: 'fleet status', pattern: /^(?:fleet status|status of the fleet|hows the fleet(?: doing)?|how is the fleet(?: doing)?)$/ },
  { name: 'approvals', pattern: /^(?:whats blocked|what is blocked|whats blocking|what needs me|what needs my attention|approvals)$/ },
  { name: 'prs arm-sweep', pattern: new RegExp('^(?:merge (?:all )?(?:the )?ready ' + PRS + '|merge ready|arm auto ?merge)$') },
  { name: 'prs triage', pattern: new RegExp('^(?:triage (?:the )?' + PRS + '|open ' + PRS + ')$') },
  { name: 'fleet pause', pattern: /^(?:pause (?:the )?fleet|stop (?:the )?fleet)$/ },
  { name: 'fleet resume', pattern: /^(?:resume (?:the )?fleet|unpause (?:the )?fleet)$/ },
  { name: 'ci reruns', pattern: /^(?:rerun ci|re run ci|ci reruns)$/ },
  { name: 'release status', pattern: /^(?:release status|whats released|what is released)$/ },
  { name: 'throughput', pattern: /^(?:throughput|merge speed|how fast are we merging)$/ },
];

/** Every command name the grammar can produce (test/commands-instant.test.ts checks them against the catalog). */
export const INSTANT_COMMAND_NAMES: readonly string[] = [...new Set(RULES.map(rule => rule.name))];

const LEADING = /^(?:(?:hey|ok|okay) phantom|phantom|please|can you|could you|show me|show|tell me|lets)\s+/;
const TRAILING = /\s+(?:please|now|for me)$/;

/** Lowercase, drop apostrophes and punctuation, collapse spaces, strip polite fillers. */
export function normalizeUtterance(text: string): string {
  let s = text.toLowerCase().replace(/[\u2019']/g, '').replace(/[^a-z0-9\s-]/g, ' ').replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 4; i++) {
    const next = s.replace(LEADING, '').replace(TRAILING, '');
    if (next === s) break;
    s = next;
  }
  return s;
}

export interface InstantMatch { name: string; phrase: string }

/** The catalog command name a spoken or typed request names exactly, or null. */
export function matchInstantCommand(text: string): InstantMatch | null {
  if (typeof text !== 'string' || text.length === 0 || text.length > INSTANT_MAX_CHARS) return null;
  const phrase = normalizeUtterance(text);
  if (!phrase) return null;
  const rule = RULES.find(r => r.pattern.test(phrase));
  return rule ? { name: rule.name, phrase } : null;
}

/**
 * The live catalog row for an instant match. Null when nothing matches or the
 * installed CLI does not ship that command, so the request falls through to
 * the model. The row carries changesState, which the caller's gate honors.
 */
export function resolveInstantCommand(text: string, catalog: readonly CatalogCommand[]): CatalogCommand | null {
  const match = matchInstantCommand(text);
  if (match === null) return null;
  return catalog.find(command => command.name === match.name) ?? null;
}
