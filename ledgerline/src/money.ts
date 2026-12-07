/**
 * Money is always an integer number of minor units plus an ISO-4217 currency.
 * Nothing in this file, or anywhere else in Ledgerline, performs arithmetic on
 * floating point amounts: every operation is bigint addition/subtraction.
 */

export const MAX_AMOUNT_MINOR = Number.MAX_SAFE_INTEGER;

/**
 * Minor-unit exponents for currencies whose smallest unit is not 1/100.
 * Anything not listed is a two-decimal currency.
 */
const MINOR_UNIT_EXPONENTS: Record<string, number> = {
  BHD: 3,
  BIF: 0,
  CLP: 0,
  DJF: 0,
  GNF: 0,
  IQD: 3,
  ISK: 0,
  JOD: 3,
  JPY: 0,
  KMF: 0,
  KRW: 0,
  KWD: 3,
  LYD: 3,
  OMR: 3,
  PYG: 0,
  RWF: 0,
  TND: 3,
  UGX: 0,
  VND: 0,
  VUV: 0,
  XAF: 0,
  XOF: 0,
  XPF: 0,
};

export function minorUnitExponent(currency: string): number {
  return MINOR_UNIT_EXPONENTS[currency] ?? 2;
}

export function isCurrencyCode(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Z]{3}$/.test(value);
}

/**
 * Coerce a JSON value to a positive bigint amount.
 * Accepts integer numbers and digit-only strings; rejects floats, negatives,
 * zero, and values beyond the safe integer range.
 */
export function toAmountMinor(value: unknown): bigint {
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) {
      throw new Error(`amount_minor must be an integer number of minor units, received ${value}`);
    }
    if (!Number.isSafeInteger(value)) {
      throw new Error(`amount_minor exceeds the safe integer range: ${value}`);
    }
    if (value <= 0) throw new Error('amount_minor must be greater than zero');
    return BigInt(value);
  }
  if (typeof value === 'string') {
    if (!/^\d+$/.test(value)) {
      throw new Error(`amount_minor must be a digit-only string, received ${JSON.stringify(value)}`);
    }
    const amount = BigInt(value);
    if (amount <= 0n) throw new Error('amount_minor must be greater than zero');
    if (amount > BigInt(MAX_AMOUNT_MINOR)) {
      throw new Error(`amount_minor exceeds the safe integer range: ${value}`);
    }
    return amount;
  }
  throw new Error('amount_minor is required');
}

/** Human-readable rendering for reports only; never used for arithmetic. */
export function formatMinor(amountMinor: bigint, currency: string): string {
  const exponent = minorUnitExponent(currency);
  if (exponent === 0) return `${amountMinor.toString()} ${currency}`;
  const negative = amountMinor < 0n;
  const digits = (negative ? -amountMinor : amountMinor).toString().padStart(exponent + 1, '0');
  const whole = digits.slice(0, digits.length - exponent);
  const fraction = digits.slice(digits.length - exponent);
  return `${negative ? '-' : ''}${whole}.${fraction} ${currency}`;
}

/** Parse a decimal string such as "12.34" into minor units. Used by seed data and tests. */
export function parseMajorToMinor(input: string, currency: string): bigint {
  const exponent = minorUnitExponent(currency);
  const match = /^(-)?(\d+)(?:\.(\d+))?$/.exec(input);
  if (!match) throw new Error(`invalid amount: ${input}`);
  const sign = match[1] === '-' ? -1n : 1n;
  const whole = match[2] ?? '0';
  const fraction = (match[3] ?? '').padEnd(exponent, '0');
  if (fraction.length > exponent) {
    throw new Error(`${currency} has ${exponent} decimal places, received ${input}`);
  }
  return sign * (BigInt(whole) * 10n ** BigInt(exponent) + BigInt(fraction === '' ? '0' : fraction));
}

export function toJsonAmount(amountMinor: bigint): number {
  if (amountMinor > BigInt(MAX_AMOUNT_MINOR) || amountMinor < -BigInt(MAX_AMOUNT_MINOR)) {
    throw new Error('amount does not fit in a JSON safe integer');
  }
  return Number(amountMinor);
}
