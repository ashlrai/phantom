/**
 * Shared HTTP request/response helpers for Verse API route modules.
 * Purely async / in-memory — never performs synchronous filesystem or process I/O.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { VerseApiContext } from './verse-api.js';
import { passesMutationGate, readBody, sendJson } from '../web/api-http-helpers.js';

export interface ReadMutationBodyOptions {
  /** Maximum request body size in bytes (defaults to readBody's 64 KiB cap). */
  maxBytes?: number;
  /** Reject any query parameters before reading the body. */
  rejectQuery?: boolean;
  /** Reject a body carrying a key outside this list (400 unknown key). */
  allowedKeys?: readonly string[];
}

/** Write a 400 VERSE_INVALID JSON response. */
export function sendInvalid(res: ServerResponse, message: string): void {
  sendJson(res, 400, { code: 'VERSE_INVALID', error: message });
}

/** Write a 404 `not found: <what>` JSON response. */
export function sendNotFound(res: ServerResponse, what: string): void {
  sendJson(res, 404, { error: `not found: ${what}` });
}

/** Write a 409 VERSE_REFUSED JSON response. */
export function sendRefused(res: ServerResponse, reason: string): void {
  sendJson(res, 409, { code: 'VERSE_REFUSED', error: reason });
}

/** Parse query parameters and refuse any parameter outside `allowed`. */
export function readQuery(req: IncomingMessage, res: ServerResponse, allowed: readonly string[]): URLSearchParams | null {
  let params: URLSearchParams;
  try { params = new URL(req.url ?? '/', 'http://localhost').searchParams; }
  catch { sendInvalid(res, 'invalid query string'); return null; }
  for (const key of params.keys()) {
    if (!allowed.includes(key)) { sendInvalid(res, `unknown query parameter: ${key}`); return null; }
  }
  return params;
}

/** Single-valued query parameters as a map; a malformed URL or a repeated key
 * is ambiguous and answers null so the route can refuse it. */
export function queryOf(req: IncomingMessage): Map<string, string> | null {
  let url: URL;
  try {
    url = new URL(req.url ?? '/', 'http://localhost');
  } catch {
    return null;
  }
  const out = new Map<string, string>();
  for (const [key, value] of url.searchParams.entries()) {
    if (out.has(key)) return null;
    out.set(key, value);
  }
  return out;
}

/** Refuse any query parameter on routes that accept none. */
export function hasNoQuery(req: IncomingMessage, res: ServerResponse): boolean {
  return readQuery(req, res, []) !== null;
}

/**
 * Guard and parse a Verse mutation body: 404 without dispatch, mutation-token +
 * JSON Content-Type gate, optional empty-query check, bounded body read (413),
 * and strict JSON-object parse (400).
 */
export async function readMutationBody(
  ctx: Pick<VerseApiContext, 'allowDispatch' | 'token'>,
  req: IncomingMessage,
  res: ServerResponse,
  opts: ReadMutationBodyOptions = {},
): Promise<Record<string, unknown> | null> {
  if (!ctx.allowDispatch) { sendJson(res, 404, { error: 'not found' }); return null; }
  if (!passesMutationGate(req, res, ctx.token)) return null;
  if (opts.rejectQuery && !hasNoQuery(req, res)) return null;
  let raw: string;
  try { raw = await readBody(req, opts.maxBytes); }
  catch { sendJson(res, 413, { code: 'VERSE_TOO_LARGE', error: 'request body too large' }); return null; }
  let parsed: unknown;
  try { parsed = raw.length === 0 ? {} : (JSON.parse(raw) as unknown); }
  catch { sendInvalid(res, 'invalid JSON body'); return null; }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    sendInvalid(res, 'body must be a JSON object');
    return null;
  }
  const allowedKeys = opts.allowedKeys;
  if (allowedKeys) {
    for (const key of Object.keys(parsed)) {
      if (!allowedKeys.includes(key)) {
        sendInvalid(res, `unknown key: ${key.slice(0, 64)}`);
        return null;
      }
    }
  }
  return parsed as Record<string, unknown>;
}
