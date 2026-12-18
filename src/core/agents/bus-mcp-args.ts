/**
 * The arg-parsing primitives every bus *-mcp tool handler shares: typed
 * optional/required readers that fail the call with a plain Error naming the
 * key, plus the common send-envelope fields. These were copied across the
 * bus tool modules; one implementation keeps the argument contract — and its
 * error text — identical everywhere.
 */
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';

const REFS_MAX = 32;
const REF_MAX = 256;

export function invalid(message: string): never {
  throw new Error(message);
}

export function optString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') invalid(`${key} must be a string.`);
  return value;
}

export function reqString(args: Record<string, unknown>, key: string): string {
  const value = optString(args, key);
  if (value === undefined || value.length === 0) invalid(`${key} is required.`);
  return value;
}

export function optInteger(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) invalid(`${key} must be an integer.`);
  return value;
}

export function optBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') invalid(`${key} must be a boolean.`);
  return value;
}

export function optEnum<T extends string>(args: Record<string, unknown>, key: string, allowed: readonly T[]): T | undefined {
  const value = optString(args, key);
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) invalid(`${key} must be one of: ${allowed.join(', ')}.`);
  return value as T;
}

export function reqEnum<T extends string>(args: Record<string, unknown>, key: string, allowed: readonly T[]): T {
  const value = optEnum(args, key, allowed);
  if (value === undefined) invalid(`${key} is required.`);
  return value;
}

/** The sender ref: the `from` argument wins, PHM_AGENT_ID is the fallback — the CLI's `actor('--from')`. */
export function fromLabel(args: Record<string, unknown>): string {
  const value = optString(args, 'from');
  if (value !== undefined && value.length > 0) return value;
  const self = process.env['PHM_AGENT_ID'];
  if (self !== undefined && self.length > 0) return self;
  return invalid('from is required when PHM_AGENT_ID is not set.');
}

/** The `owner` argument, else PHM_AGENT_ID, else `fallback`. */
export function ownerLabel(args: Record<string, unknown>, fallback?: string): string | undefined {
  const value = optString(args, 'owner');
  if (value !== undefined && value.length > 0) return value;
  const self = process.env['PHM_AGENT_ID'];
  if (self !== undefined && self.length > 0) return self;
  return fallback;
}

/** The addressed routing ref or label: required on every op but `channel-post`, whose room the `channel`/`topic` pair names. */
export function optTo(args: Record<string, unknown>): string | undefined {
  const value = optString(args, 'to');
  return value !== undefined && value.length > 0 ? value : undefined;
}

/**
 * The body's `refs` list: the CLI's repeated `--ref` flag as one array —
 * up to 32 strings of at most 256 chars, the bound `noteFields` enforces,
 * checked here so an over-long list is a call error rather than a generic
 * 'invalid' send result.
 */
export function optRefs(args: Record<string, unknown>): string[] | undefined {
  const value = args['refs'];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string')) {
    invalid('refs must be an array of strings.');
  }
  if (value.length > REFS_MAX || value.some(entry => entry.length < 1 || entry.length > REF_MAX)) {
    invalid(`refs takes at most ${REFS_MAX} strings of 1-${REF_MAX} chars.`);
  }
  return value as string[];
}

/** The send-envelope fields every op shares, mapped onto SendCommon (`ttlMs` is the wire name for the core's `ttl` milliseconds). */
export function sendCommon(args: Record<string, unknown>): {
  from: string; to?: string; id?: string; priority?: BusPriority; ttl?: number; wake?: boolean;
} {
  return {
    from: fromLabel(args),
    to: optTo(args),
    id: optString(args, 'id'),
    priority: optEnum(args, 'priority', BUS_PRIORITIES),
    ttl: optInteger(args, 'ttlMs'),
    wake: optBoolean(args, 'wake'),
  };
}
