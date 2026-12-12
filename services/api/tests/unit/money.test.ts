import { describe, expect, it } from 'vitest';
import { computeFee, parseAmount, round2, Decimal } from '../../src/lib/money.js';

describe('money (Decimal, half-even)', () => {
  it.each([['0.125', '0.12'], ['0.135', '0.14'], ['2.675', '2.68'], ['-0.125', '-0.12'], ['1.005', '1.00']])('round2(%s) = %s', (a, b) => {
    expect(round2(a).toFixed(2)).toBe(b);
  });
  it('avoids binary float error', () => {
    expect(new Decimal('0.1').plus('0.2').toFixed(2)).toBe('0.30');
    expect(0.1 + 0.2).not.toBe(0.3);
  });
  it('computes fees: fixed + bps', () => {
    expect(computeFee(new Decimal('100'), '0.25', 50).toFixed(2)).toBe('0.75');
    expect(computeFee(new Decimal('0.01'), '0.00', 50).toFixed(2)).toBe('0.00');
    expect(computeFee(new Decimal('1.00'), '0.00', 50).toFixed(2)).toBe('0.00'); // 0.005 -> half-even -> 0.00
    expect(computeFee(new Decimal('3.00'), '0.00', 50).toFixed(2)).toBe('0.02'); // 0.015 -> 0.02
  });
  it.each(['0', '-1', '1.234', '01.00', 'abc', '', '1e5', '100000000000000'])('rejects %s', (v) => {
    expect(() => parseAmount(v)).toThrow();
  });
  it('accepts boundary amounts', () => {
    expect(parseAmount('0.01').toFixed(2)).toBe('0.01');
    expect(parseAmount('99999999999999.99').toFixed(2)).toBe('99999999999999.99');
  });
});
