/**
 * Shared HTTP request/response helpers for Verse API route modules.
 * Purely async / in-memory — never performs synchronous filesystem or process I/O.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { VerseApiContext } from './verse-api.js';
import { passesMutationGate, readBody, sendJson } from '../web/api-http-helpers.js';

export interface ReadJsonBodyOptions {
  /** Maximum request body size in bytes (defaults to readBody's 64 KiB cap). */
  maxBytes?: number;
  /** Reject a body carrying a key outside this list (400 unknown key). */
  allowedKeys?: readonly string[];
  /** Word for a refused key in the 400 text: `unknown key: x` (default) or `unknown field: x`. */
  keyNoun?: 'key' | 'field';
  /** Refuse an empty body (400 invalid JSON body) instead of reading it as `{}`. */
  requireBody?: boolean;
}

export interface ReadMutationBodyOptions extends ReadJsonBodyOptions {
  /** Reject any query parameters before reading the body. */
  rejectQuery?: boolean;
}

/**
 * Thrown by the throwing readers below (`readStrictQuery`, `readStrictJsonBody`)
 * and by a route's own field checks; the route's error handler answers it as a
 * 400 VERSE_INVALID carrying the message.
 */
export class InvalidRequest extends Error {}

/** Throw an InvalidRequest. */
export function invalidRequest(message: string): never {
  throw new InvalidRequest(message);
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

/** Throwing query reader: an unknown or repeated parameter is an InvalidRequest. */
export function readStrictQuery(req: IncomingMessage, allowed: readonly string[]): URLSearchParams {
  let params: URLSearchParams;
  try {
    params = new URL(req.url ?? '/', 'http://localhost').searchParams;
  } catch {
    invalidRequest('invalid query string');
  }
  for (const key of new Set(params.keys())) {
    if (!allowed.includes(key)) invalidRequest(`unknown query parameter: ${key}`);
    if (params.getAll(key).length > 1) invalidRequest(`${key} was given more than once`);
  }
  return params;
}

/**
 * Throwing body reader: a blank body reads as `{}`; an oversized body, bad
 * JSON, a non-object or a key outside `allowed` is an InvalidRequest.
 */
export async function readStrictJsonBody(req: IncomingMessage, allowed: readonly string[], maxBytes?: number): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readBody(req, maxBytes);
  } catch {
    invalidRequest('request body is too large');
  }
  let parsed: unknown;
  try {
    parsed = text.trim() === '' ? {} : JSON.parse(text);
  } catch {
    invalidRequest('body must be JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) invalidRequest('body must be a JSON object');
  const body = parsed as Record<string, unknown>;
  for (const key of Object.keys(body)) if (!allowed.includes(key)) invalidRequest(`unknown body key: ${key}`);
  return body;
}

/**
 * Bounded body read (413) and strict JSON-object parse (400). An empty body
 * reads as `{}` unless `requireBody` is set. Null after responding.
 */
export async function readJsonBody(
  req: IncomingMessage,
  res: ServerResponse,
  opts: ReadJsonBodyOptions = {},
): Promise<Record<string, unknown> | null> {
  let raw: string;
  try { raw = await readBody(req, opts.maxBytes); }
  catch { sendJson(res, 413, { code: 'VERSE_TOO_LARGE', error: 'request body too large' }); return null; }
  let parsed: unknown;
  try { parsed = raw.length === 0 && !opts.requireBody ? {} : (JSON.parse(raw) as unknown); }
  catch { sendInvalid(res, 'invalid JSON body'); return null; }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    sendInvalid(res, 'body must be a JSON object');
    return null;
  }
  const allowedKeys = opts.allowedKeys;
  if (allowedKeys) {
    for (const key of Object.keys(parsed)) {
      if (!allowedKeys.includes(key)) {
        sendInvalid(res, `unknown ${opts.keyNoun ?? 'key'}: ${key.slice(0, 64)}`);
        return null;
      }
    }
  }
  return parsed as Record<string, unknown>;
}

/**
 * Body reader for the browser, computer and MCP bridge routes, which always
 * carry a body: empty or malformed JSON is a 400 `body must be JSON`.
 * Null after responding.
 */
export async function readJsonObject(req: IncomingMessage, res: ServerResponse, maxBytes: number): Promise<Record<string, unknown> | null> {
  let raw: string;
  try {
    raw = await readBody(req, maxBytes);
  } catch {
    sendJson(res, 413, { code: 'VERSE_TOO_LARGE', error: 'request body too large' });
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    sendInvalid(res, 'body must be JSON');
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    sendInvalid(res, 'body must be a JSON object');
    return null;
  }
  return parsed as Record<string, unknown>;
}

/**
 * Guard and parse a Verse mutation body: 404 without dispatch, mutation-token +
 * JSON Content-Type gate, optional empty-query check, then readJsonBody.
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
  return readJsonBody(req, res, opts);
}
