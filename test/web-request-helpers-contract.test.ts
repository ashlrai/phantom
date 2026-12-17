/**
 * Public contract of the request helpers src/core/web/read-session.ts
 * exports to every local HTTP surface (dashboard server, Verse sidecar,
 * resource and universe consoles, ~14 modules in all):
 *
 *   isAllowedHost — the anti-DNS-rebinding Host allowlist each server checks
 *                   before anything else;
 *   headerValue   — how a header is read; a repeated header is ambiguous and
 *                   reads as absent, so a token comparison fails closed;
 *   safeEqual     — the byte-exact constant-time comparison for tokens;
 *   requestUrl    — request-target parsing, null (→ 400) when malformed;
 *   sendJson      — the JSON response envelope and its fixed safety headers.
 *
 * The session boundary built on these is pinned in web-session-pairing and
 * m213.dashboard-sse; error scrubbing and bounding in api-error-no-echo.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';

import { headerValue, isAllowedHost, requestUrl, safeEqual, sendJson } from '../src/core/web/read-session.js';

function req(fields: { headers?: Record<string, string | string[] | undefined>; url?: string }): IncomingMessage {
  return { headers: fields.headers ?? {}, url: fields.url } as unknown as IncomingMessage;
}

function fakeRes(): { res: ServerResponse; out: { status: number; headers: Record<string, string>; body: string } } {
  const out = { status: 0, headers: {} as Record<string, string>, body: '' };
  const res = {
    writeHead(status: number, headers?: Record<string, string>) {
      out.status = status;
      out.headers = headers ?? {};
      return res;
    },
    end(chunk?: unknown) {
      if (typeof chunk === 'string') out.body += chunk;
      return res;
    },
  };
  return { res: res as unknown as ServerResponse, out };
}

describe('isAllowedHost — loopback names only', () => {
  it.each([
    'localhost', 'localhost:7777', 'LOCALHOST:7777', 'LocalHost',
    '127.0.0.1', '127.0.0.1:3000', '[::1]', '[::1]:8080',
  ])('accepts %s', (host) => {
    expect(isAllowedHost(host)).toBe(true);
  });

  it.each([
    [undefined, 'missing'],
    ['', 'empty'],
    ['localhost.evil.example', 'rebinding suffix'],
    ['evil.localhost', 'subdomain of localhost'],
    ['127.0.0.1.nip.io', 'wildcard DNS for loopback'],
    ['127.0.0.2', 'other loopback address'],
    ['0.0.0.0:7777', 'unspecified address'],
    ['::1', 'unbracketed IPv6'],
    ['localhost:', 'empty port'],
    ['localhost:80a', 'non-numeric port'],
    ['localhost.', 'trailing dot'],
    [' localhost', 'leading whitespace'],
    ['localhost\n', 'trailing newline'],
    ['user@localhost', 'userinfo'],
    ['192.168.1.10:7777', 'LAN address'],
  ])('refuses %j (%s)', (host: string | undefined, _why: string) => {
    expect(isAllowedHost(host)).toBe(false);
  });
});

describe('headerValue — a single value or nothing', () => {
  it('returns a plain header value', () => {
    expect(headerValue(req({ headers: { 'x-ashlr-token': 'abc' } }), 'x-ashlr-token')).toBe('abc');
  });

  it('reads an absent header as the empty string', () => {
    expect(headerValue(req({}), 'x-ashlr-token')).toBe('');
  });

  it('a one-element array is that element; a repeated header is ambiguous and reads as absent', () => {
    expect(headerValue(req({ headers: { 'set-cookie': ['a=1'] } }), 'set-cookie')).toBe('a=1');
    expect(headerValue(req({ headers: { 'x-ashlr-token': ['right', 'wrong'] } as never }), 'x-ashlr-token')).toBe('');
    expect(headerValue(req({ headers: { 'x-ashlr-token': [] } as never }), 'x-ashlr-token')).toBe('');
  });

  it('a repeated token header can never satisfy a token comparison', () => {
    const token = 'f'.repeat(64);
    const request = req({ headers: { 'x-ashlr-token': [token, token] } as never });
    expect(safeEqual(headerValue(request, 'x-ashlr-token'), token)).toBe(false);
  });
});

describe('safeEqual — byte-exact comparison', () => {
  it('matches identical text only', () => {
    expect(safeEqual('a1b2', 'a1b2')).toBe(true);
    expect(safeEqual('a1b2', 'A1B2')).toBe(false);
    expect(safeEqual('a1b2', 'a1b2 ')).toBe(false);
    expect(safeEqual('a1b2', 'a1b')).toBe(false);
    expect(safeEqual('', 'a')).toBe(false);
  });

  it('does not normalize Unicode: composed and decomposed forms differ', () => {
    expect(safeEqual('café', 'café')).toBe(false);
    expect(safeEqual('café', 'café')).toBe(true);
  });
});

describe('requestUrl — the request target as a URL', () => {
  it('parses an origin-form target with its query', () => {
    const url = requestUrl(req({ url: '/api/events?topics=verse-sessions&client=x' }))!;
    expect(url.pathname).toBe('/api/events');
    expect(url.searchParams.get('topics')).toBe('verse-sessions');
    expect(url.searchParams.get('client')).toBe('x');
  });

  it('treats a missing target as /', () => {
    expect(requestUrl(req({}))!.pathname).toBe('/');
  });

  it('keeps percent-encoding in the pathname rather than decoding it', () => {
    expect(requestUrl(req({ url: '/api/run/a%2Fb/events' }))!.pathname).toBe('/api/run/a%2Fb/events');
  });

  it('resolves dot segments, so a route never sees ../ in its pathname', () => {
    expect(requestUrl(req({ url: '/static/../api/session' }))!.pathname).toBe('/api/session');
  });

  it('answers null for a target that is not a URL', () => {
    expect(requestUrl(req({ url: '//[' }))).toBeNull();
    expect(requestUrl(req({ url: 'http://exa mple/' }))).toBeNull();
  });
});

describe('sendJson — the response envelope', () => {
  it('writes the status, JSON body and fixed safety headers', () => {
    const { res, out } = fakeRes();
    sendJson(res, 201, { ok: true, items: [1, 2] });
    expect(out.status).toBe(201);
    expect(JSON.parse(out.body)).toEqual({ ok: true, items: [1, 2] });
    expect(out.headers).toEqual({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
  });

  it('adds caller headers beside the fixed ones', () => {
    const { res, out } = fakeRes();
    sendJson(res, 405, { error: 'method not allowed' }, { Allow: 'POST, DELETE' });
    expect(out.headers['Allow']).toBe('POST, DELETE');
    expect(out.headers['Cache-Control']).toBe('no-store');
    expect(JSON.parse(out.body)).toEqual({ error: 'method not allowed' });
  });

  it('a non-string error is stringified, and other fields ride along unchanged', () => {
    const { res, out } = fakeRes();
    sendJson(res, 401, { code: 'SESSION_REQUIRED', error: 42 });
    expect(JSON.parse(out.body)).toEqual({ code: 'SESSION_REQUIRED', error: '42' });
  });

  it('an undefined body (a 204) writes no JSON payload', () => {
    const { res, out } = fakeRes();
    sendJson(res, 204, undefined, { 'Set-Cookie': 'x=; Max-Age=0' });
    expect(out.status).toBe(204);
    expect(out.body).toBe('');
    expect(out.headers['Set-Cookie']).toBe('x=; Max-Age=0');
  });
});
