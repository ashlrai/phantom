import { redactGenericHomePaths, scrubSecrets } from '../util/scrub-secrets.js';
import { canonicalJson } from '../authority/canonical-json.js';
import { MEMORY_LIMITS, type MemoryFactEvent, type MemoryPackQuery, type MemorySnapshot } from './types.js';

const utf8Encoder = new TextEncoder();
const SOURCE_KEYS = ['id', 'digest', 'locator', 'quote', 'observedAt'] as const;
const EVENT_KEYS = ['schemaVersion', 'eventId', 'factId', 'revision', 'kind', 'projectId', 'ownerId', 'audienceIds',
  'subjectKey', 'slotKey', 'text', 'sourceRefs', 'observedAt', 'validFrom', 'validUntil', 'recordedAt', 'reviewState',
  'reviewedAt', 'reviewerDecisionId', 'supersedes', 'derivedFrom', 'tombstones', 'authority'] as const;
const SNAPSHOT_KEYS = ['schemaVersion', 'snapshotId', 'revision', 'recordedThrough', 'sourceState', 'complete', 'events', 'authority'] as const;

/** Pattern screening only: no transformation and no guarantee of exhaustive private-data detection. */
export const memoryContentUnchanged = (value: string): boolean => redactGenericHomePaths(scrubSecrets(value)) === value;
export const memoryUtf8Bytes = (value: string): number =>
  typeof Buffer !== 'undefined' ? Buffer.byteLength(value, 'utf8') : utf8Encoder.encode(value).length;
function contentUnchanged(value: string, safe?: Set<string>): boolean {
  if (safe?.has(value)) return true;
  if (!memoryContentUnchanged(value)) return false;
  safe?.add(value);
  return true;
}
function validId(value: unknown, safe?: Set<string>): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value) && contentUnchanged(value, safe);
}
export function validMemoryId(value: unknown): value is string {
  return validId(value);
}
function validDate(value: unknown, safeDates?: Set<string>): value is string {
  if (typeof value !== 'string') return false;
  if (safeDates?.has(value)) return true;
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
    || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) return false;
  safeDates?.add(value);
  return true;
}
export function validMemoryDate(value: unknown): value is string {
  return validDate(value);
}
const optionalDate = (value: unknown, safeDates?: Set<string>): value is string | null => value === null || validDate(value, safeDates);
function record(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  if (Reflect.ownKeys(value).length !== keys.length) return false;
  for (let i = 0; i < keys.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, keys[i]!);
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return false;
  }
  return true;
}
function array(value: unknown, max: number, check: (entry: unknown) => boolean, min = 0): value is unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length < min || value.length > max || Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let i = 0; i < value.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
    if (!descriptor || !('value' in descriptor) || !check(descriptor.value)) return false;
  }
  return true;
}
const ids = (value: unknown, max: number, min = 0, safe?: Set<string>): value is string[] => array(value, max, entry => validId(entry, safe), min)
  && (value.length <= 1 || new Set(value).size === value.length);
function text(value: unknown, bytes: number, allowEmpty = false, safe?: Set<string>): value is string {
  // Refuse, rather than silently transform, controls or unpaired surrogates.
  return typeof value === 'string' && (allowEmpty || value.trim().length > 0) && value.length <= bytes
    // eslint-disable-next-line no-control-regex
    && !/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/.test(value)
    && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)
    && memoryUtf8Bytes(value) <= bytes && contentUnchanged(value, safe);
}
function source(value: unknown, safe?: Set<string>, safeDates?: Set<string>): boolean {
  return record(value, SOURCE_KEYS) && validId(value.id, safe)
    && typeof value.digest === 'string' && /^sha256_[a-f0-9]{64}$/.test(value.digest)
    && text(value.locator, 256, false, safe) && text(value.quote, MEMORY_LIMITS.quoteBytes, false, safe) && optionalDate(value.observedAt, safeDates);
}
function validFactEvent(value: unknown, safe?: Set<string>, safeDates?: Set<string>): value is MemoryFactEvent {
  if (!record(value, EVENT_KEYS)) return false;
  if (value.schemaVersion !== 1 || value.authority !== false || !validId(value.eventId, safe) || !validId(value.factId, safe)
    || !Number.isSafeInteger(value.revision) || (value.revision as number) < 1 || (value.kind !== 'fact' && value.kind !== 'tombstone')
    || !validId(value.projectId, safe) || !validId(value.ownerId, safe) || !ids(value.audienceIds, MEMORY_LIMITS.audiences, 1, safe)
    || !validId(value.subjectKey, safe) || !validId(value.slotKey, safe) || !text(value.text, MEMORY_LIMITS.textBytes, value.kind === 'tombstone', safe)
    || !array(value.sourceRefs, MEMORY_LIMITS.refs, entry => source(entry, safe, safeDates), 1) || !optionalDate(value.observedAt, safeDates)
    || !optionalDate(value.validFrom, safeDates) || !optionalDate(value.validUntil, safeDates) || !validDate(value.recordedAt, safeDates)
    || (value.reviewState !== 'proposed' && value.reviewState !== 'approved' && value.reviewState !== 'disputed' && value.reviewState !== 'withdrawn')
    || !optionalDate(value.reviewedAt, safeDates) || !(value.reviewerDecisionId === null || validId(value.reviewerDecisionId, safe))
    || !ids(value.supersedes, MEMORY_LIMITS.links, 0, safe) || !ids(value.derivedFrom, MEMORY_LIMITS.links, 0, safe)
    || !ids(value.tombstones, MEMORY_LIMITS.links, 0, safe)) return false;
  if (value.kind === 'tombstone' ? value.text !== '' || !value.tombstones.length || value.supersedes.length > 0 || value.derivedFrom.length > 0
    : value.tombstones.length > 0) return false;
  if ((value.reviewState === 'approved' || value.reviewState === 'withdrawn') && (value.reviewedAt === null || value.reviewerDecisionId === null)) return false;
  if (value.reviewState === 'withdrawn' && (value.kind !== 'fact' || value.validFrom === null)) return false;
  if (value.observedAt !== null && (value.observedAt as string) > value.recordedAt) return false;
  if (value.sourceRefs.some(ref => (ref as { observedAt: string | null }).observedAt !== null
    && (ref as { observedAt: string }).observedAt > (value.recordedAt as string))) return false;
  if (value.reviewedAt !== null && (value.reviewedAt as string) > value.recordedAt) return false;
  if (value.validUntil !== null && (value.validFrom === null || (value.validUntil as string) <= (value.validFrom as string))) return false;
  return true;
}
export function validMemoryFactEvent(value: unknown): value is MemoryFactEvent {
  return validFactEvent(value);
}
function validateSnapshot(value: unknown, safe: Set<string>, safeDates: Set<string>, premeasuredBytes?: number): value is MemorySnapshot {
  if (!record(value, SNAPSHOT_KEYS)) return false;
  if (value.schemaVersion !== 1 || value.authority !== false || !validId(value.snapshotId, safe)
    || !Number.isSafeInteger(value.revision) || (value.revision as number) < 0 || !validDate(value.recordedThrough, safeDates)
    || (value.sourceState !== 'available' && value.sourceState !== 'unknown' && value.sourceState !== 'unavailable')
    || typeof value.complete !== 'boolean') return false;
  const events = value.events;
  if (!Array.isArray(events) || Object.getPrototypeOf(events) !== Array.prototype
    || events.length > MEMORY_LIMITS.events || Reflect.ownKeys(events).length !== events.length + 1) return false;
  if (premeasuredBytes !== undefined && premeasuredBytes > MEMORY_LIMITS.snapshotBytes) return false;
  // Count exact canonical bytes incrementally while validating, avoiding allocation of an over-cap whole snapshot.
  let bytes = premeasuredBytes !== undefined
    ? premeasuredBytes
    : memoryUtf8Bytes(canonicalJson({ ...value, events: [] })) + Math.max(0, events.length - 1);
  if (bytes > MEMORY_LIMITS.snapshotBytes) return false;
  const seenEventIds = new Set<string>();
  for (let i = 0; i < events.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(events, String(i));
    if (!descriptor || !('value' in descriptor) || !validFactEvent(descriptor.value, safe, safeDates)) return false;
    const event = descriptor.value as MemoryFactEvent;
    if (seenEventIds.has(event.eventId)) return false;
    seenEventIds.add(event.eventId);
    if (premeasuredBytes === undefined) {
      bytes += memoryUtf8Bytes(canonicalJson(event));
      if (bytes > MEMORY_LIMITS.snapshotBytes) return false;
    }
  }
  return bytes <= MEMORY_LIMITS.snapshotBytes;
}
export function validMemorySnapshot(value: unknown): value is MemorySnapshot {
  return validateSnapshot(value, new Set<string>(), new Set<string>());
}
export function validMemoryPackQuery(value: unknown): value is MemoryPackQuery {
  return record(value, ['schemaVersion', 'projectId', 'ownerId', 'audienceId', 'time', 'knownAt', 'query', 'maxBytes', 'maxFacts', 'authority'])
    && value.schemaVersion === 1 && value.authority === false && validMemoryId(value.projectId) && validMemoryId(value.ownerId)
    && validMemoryId(value.audienceId) && record(value.time, ['mode', 'at']) && typeof value.time.mode === 'string' && ['current', 'asOf'].includes(value.time.mode)
    && validMemoryDate(value.time.at) && optionalDate(value.knownAt) && text(value.query, MEMORY_LIMITS.queryBytes, true)
    && Number.isSafeInteger(value.maxBytes) && (value.maxBytes as number) >= 256 && (value.maxBytes as number) <= MEMORY_LIMITS.packBytes
    && Number.isSafeInteger(value.maxFacts) && (value.maxFacts as number) >= 1 && (value.maxFacts as number) <= MEMORY_LIMITS.packFacts;
}
// Only this module's successfully validated detached/frozen copies qualify for reuse.
// Object.freeze, a caller brand or an identical JSON shape cannot forge membership.
// Weak membership retains no snapshot independently of its caller and caches no query result.
const preparedSnapshots = new WeakSet<MemorySnapshot>();
/** Prepare once or reuse this factory's immutable copy; later caller edits cannot alter it. */
export function immutableMemorySnapshot(value: unknown): MemorySnapshot | null {
  try {
    if (value !== null && typeof value === 'object' && preparedSnapshots.has(value as MemorySnapshot)) return value as MemorySnapshot;
    const safe = new Set<string>();
    const safeDates = new Set<string>();
    if (!validateSnapshot(value, safe, safeDates)) return null;
    const raw = canonicalJson(value);
    const rawBytes = memoryUtf8Bytes(raw);
    if (rawBytes > MEMORY_LIMITS.snapshotBytes) return null;
    const copy = JSON.parse(raw) as MemorySnapshot;
    // Unknown JavaScript inputs may change during copying; brand only the actual validated JSON bytes.
    if (!validateSnapshot(copy, safe, safeDates, rawBytes)) return null;
    const stack: object[] = [copy];
    while (stack.length) { const item = stack.pop()!; Object.values(item).forEach(child => { if (child && typeof child === 'object') stack.push(child); }); Object.freeze(item); }
    preparedSnapshots.add(copy);
    return copy;
  } catch { return null; }
}
/** Replaces content that failed screening. Never served: the event is kept only for its lineage effects. */
export const SCREENED_MEMORY_CONTENT = '[screened]';
/**
 * One write with credential-shaped text or a private path must not refuse every other fact. Events whose only defect is
 * screened content (fact text, source locator or quote) get that content replaced and are named in `screened`; every
 * other defect, and screened IDs or keys, still refuse the whole snapshot. The result is a strictly revalidated copy.
 */
export function screenedMemorySnapshot(value: unknown): { snapshot: MemorySnapshot; screened: string[] } | null {
  try {
    const strict = immutableMemorySnapshot(value);
    if (strict) return { snapshot: strict, screened: [] };
    if (value === null || typeof value !== 'object') return null;
    // Detach once so the checks below and the copy that is revalidated read the same bytes.
    const copy = JSON.parse(canonicalJson(value)) as Record<string, unknown>;
    if (!Array.isArray(copy.events)) return null;
    const unsafe = (field: unknown): boolean => typeof field === 'string' && !memoryContentUnchanged(field);
    const screened: string[] = [];
    const events = (copy.events as unknown[]).map(entry => {
      if (!entry || typeof entry !== 'object' || validMemoryFactEvent(entry)) return entry;
      const event = entry as Record<string, unknown>;
      if (!Array.isArray(event.sourceRefs)) return entry;
      const refs = (event.sourceRefs as unknown[]).map(ref => !ref || typeof ref !== 'object' ? ref : Object.fromEntries(Object.entries(ref)
        .map(([key, field]) => [key, (key === 'locator' || key === 'quote') && unsafe(field) ? SCREENED_MEMORY_CONTENT : field])));
      const clean = { ...event, text: unsafe(event.text) ? SCREENED_MEMORY_CONTENT : event.text, sourceRefs: refs };
      if (canonicalJson(clean) === canonicalJson(event) || !validMemoryFactEvent(clean)) return entry;
      screened.push(clean.eventId as string);
      return clean;
    });
    const snapshot = screened.length ? immutableMemorySnapshot({ ...copy, events }) : null;
    return snapshot ? { snapshot, screened } : null;
  } catch { return null; }
}
