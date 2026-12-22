import { describe, expect, it } from 'vitest';
import { busBodyFallbackSummary, busBodyInReplyTo, busBodyInReplyToMatch } from '../src/core/agents/bus-unified.js';

describe('busBodyFallbackSummary', () => {
  it('renders strings as single-line text and other values as raw JSON', () => {
    expect(busBodyFallbackSummary('  hello\n\tthere\u0007 world  ')).toBe('hello there world');
    expect(busBodyFallbackSummary({ a: 1 })).toBe('{"a":1}');
    expect(busBodyFallbackSummary(null)).toBe('null');
    expect(busBodyFallbackSummary(undefined)).toBe('null');
    expect(busBodyFallbackSummary([1, 'x'])).toBe('[1,"x"]');
  });

  it('clips to 512 characters with an ellipsis, never longer', () => {
    const long = busBodyFallbackSummary('x'.repeat(2000));
    expect(long).toHaveLength(512);
    expect(long.endsWith('…')).toBe(true);
    expect(busBodyFallbackSummary('y'.repeat(512))).toBe('y'.repeat(512));
    expect(busBodyFallbackSummary({ k: 'z'.repeat(2000) })).toHaveLength(512);
  });

  it('never surfaces a secret-shaped value from a string or object body', () => {
    const secret = `sk-ant-api03-${'A1b2C3d4E5'.repeat(6)}`;
    expect(busBodyFallbackSummary(`token ${secret} end`)).not.toContain(secret);
    expect(busBodyFallbackSummary({ note: `use ${secret}` })).not.toContain(secret);
  });
});

describe('busBodyInReplyTo / busBodyInReplyToMatch', () => {
  it('reads only an own string inReplyTo field of an object body', () => {
    expect(busBodyInReplyTo({ inReplyTo: 'env-1' })).toBe('env-1');
    expect(busBodyInReplyTo({ replyTo: 'env-1' })).toBeUndefined();
    expect(busBodyInReplyTo({ inReplyTo: 7 })).toBeUndefined();
    expect(busBodyInReplyTo([{ inReplyTo: 'env-1' }])).toBeUndefined();
    expect(busBodyInReplyTo('inReplyTo')).toBeUndefined();
    expect(busBodyInReplyTo(null)).toBeUndefined();
    expect(busBodyInReplyTo(Object.create({ inReplyTo: 'env-1' }))).toBeUndefined();
  });

  it('matches exactly and case-sensitively, never by substring or alias', () => {
    expect(busBodyInReplyToMatch({ inReplyTo: 'env-1' }, 'env-1')).toBe(true);
    expect(busBodyInReplyToMatch({ inReplyTo: 'ENV-1' }, 'env-1')).toBe(false);
    expect(busBodyInReplyToMatch({ inReplyTo: 'env-12' }, 'env-1')).toBe(false);
    expect(busBodyInReplyToMatch({ replyTo: 'env-1' }, 'env-1')).toBe(false);
    expect(busBodyInReplyToMatch('env-1', 'env-1')).toBe(false);
    expect(busBodyInReplyToMatch(null, 'env-1')).toBe(false);
    expect(busBodyInReplyToMatch({}, 'undefined')).toBe(false);
  });
});
