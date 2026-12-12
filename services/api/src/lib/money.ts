import { Decimal } from 'decimal.js';

/**
 * Money helpers. Never use JS floating point for money. Amounts travel as strings over the API
 * ("125.50"), are parsed into Decimal, and are stored as NUMERIC(20,4).
 */
Decimal.set({ precision: 34, rounding: Decimal.ROUND_HALF_EVEN });

export const MONEY_REGEX = /^(0|[1-9]\d{0,13})(\.\d{1,2})?$/;

export function parseAmount(value: string): Decimal {
  if (!MONEY_REGEX.test(value)) throw new Error('Amount must be a positive decimal string with at most 2 dp');
  const d = new Decimal(value);
  if (d.lte(0)) throw new Error('Amount must be greater than zero');
  return d;
}

/** Banker's rounding to 2 dp — same rule as the Python calculation service. */
export function round2(d: Decimal.Value): Decimal {
  return new Decimal(d).toDecimalPlaces(2, Decimal.ROUND_HALF_EVEN);
}

/** fee = fixed + amount * bps / 10_000, rounded half-even to 2 dp */
export function computeFee(amount: Decimal, fixed: string, bps: number): Decimal {
  return round2(new Decimal(fixed).plus(amount.times(bps).div(10_000)));
}

export const fmt = (d: Decimal.Value) => new Decimal(d).toFixed(2);
export { Decimal };
