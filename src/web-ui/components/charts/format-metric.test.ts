/**
 * Contract for the display-precision formatters every spend, KPI and credit
 * readout in the web UI goes through: two significant digits, an em dash for
 * missing or non-finite readings, and exact decimal-string rounding for
 * balances too large for a JS number.
 */
import { describe, expect, it } from 'vitest';
import { formatDecimalMetric, formatMetric, formatMetricUsd } from './format-metric.js';

describe('formatMetric', () => {
  it('rounds to two significant digits with en-US grouping', () => {
    expect(formatMetric(1234)).toBe('1,200');
    expect(formatMetric(0.0456)).toBe('0.046');
    expect(formatMetric(999.9)).toBe('1,000');
    expect(formatMetric(-12.5)).toBe('-13');
  });

  it('renders missing and non-finite readings as an em dash', () => {
    for (const v of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(formatMetric(v)).toBe('—');
    }
  });

  it('never prints negative zero', () => {
    expect(formatMetric(-0)).toBe('0');
    expect(formatMetric(0)).toBe('0');
  });
});

describe('formatMetricUsd', () => {
  it('puts the sign before the dollar symbol', () => {
    expect(formatMetricUsd(1234)).toBe('$1,200');
    expect(formatMetricUsd(-12.5)).toBe('-$13');
    expect(formatMetricUsd(0.0456)).toBe('$0.046');
  });

  it('treats zero, negative zero and missing readings consistently', () => {
    expect(formatMetricUsd(0)).toBe('$0');
    expect(formatMetricUsd(-0)).toBe('$0');
    expect(formatMetricUsd(null)).toBe('—');
    expect(formatMetricUsd(Number.NaN)).toBe('—');
  });
});

describe('formatDecimalMetric', () => {
  it('rounds plain decimal strings to two significant digits', () => {
    expect(formatDecimalMetric('12345')).toBe('12,000');
    expect(formatDecimalMetric('1234.5678')).toBe('1,200');
    expect(formatDecimalMetric('99.5')).toBe('100');
    expect(formatDecimalMetric('9.96')).toBe('10');
    expect(formatDecimalMetric('0.0995')).toBe('0.1');
    expect(formatDecimalMetric('0.004')).toBe('0.004');
    expect(formatDecimalMetric('1.00')).toBe('1');
  });

  it('formats zero in any spelling as "0"', () => {
    expect(formatDecimalMetric('0')).toBe('0');
    expect(formatDecimalMetric('0.000')).toBe('0');
  });

  it('keeps precision beyond Number.MAX_SAFE_INTEGER', () => {
    expect(formatDecimalMetric('123456789012345678901234567890')).toBe('120,000,000,000,000,000,000,000,000,000');
    expect(formatDecimalMetric('9007199254740993')).toBe('9,000,000,000,000,000');
  });

  it('returns null for anything that is not a canonical non-negative decimal string', () => {
    for (const v of ['007', '1.', '.5', '-1', '1e3', ' 1', '', 'abc', 12, null, undefined, '1'.repeat(129)]) {
      expect(formatDecimalMetric(v)).toBeNull();
    }
  });
});
