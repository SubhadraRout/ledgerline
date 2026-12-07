import { describe, expect, it } from 'vitest';
import {
  MAX_AMOUNT_MINOR,
  formatMinor,
  isCurrencyCode,
  parseMajorToMinor,
  toAmountMinor,
  toJsonAmount,
} from '../src/money.js';

describe('toAmountMinor', () => {
  it('accepts positive integer numbers', () => {
    expect(toAmountMinor(1)).toBe(1n);
    expect(toAmountMinor(123456)).toBe(123456n);
  });

  it('accepts digit-only strings up to the safe integer limit', () => {
    expect(toAmountMinor('9007199254740991')).toBe(9007199254740991n);
    expect(() => toAmountMinor('9007199254740993')).toThrow(/safe integer/);
  });

  it('rejects floating point amounts', () => {
    expect(() => toAmountMinor(10.5)).toThrow(/integer/);
    expect(() => toAmountMinor(0.1 + 0.2)).toThrow(/integer/);
  });

  it('rejects zero, negatives and non-numeric strings', () => {
    expect(() => toAmountMinor(0)).toThrow(/greater than zero/);
    expect(() => toAmountMinor(-5)).toThrow(/greater than zero/);
    expect(() => toAmountMinor('1.5')).toThrow(/digit-only/);
    expect(() => toAmountMinor('-100')).toThrow(/digit-only/);
    expect(() => toAmountMinor('12abc')).toThrow(/digit-only/);
  });

  it('rejects unsafe integers', () => {
    expect(() => toAmountMinor(2 ** 53)).toThrow(/safe integer/);
    expect(() => toAmountMinor(String(BigInt(MAX_AMOUNT_MINOR) + 1n))).toThrow(/safe integer/);
  });

  it('rejects missing values', () => {
    expect(() => toAmountMinor(undefined)).toThrow(/required/);
    expect(() => toAmountMinor(null)).toThrow(/required/);
  });
});

describe('parseMajorToMinor', () => {
  it('parses two-decimal currencies exactly', () => {
    expect(parseMajorToMinor('12.34', 'USD')).toBe(1234n);
    expect(parseMajorToMinor('1000', 'USD')).toBe(100000n);
    expect(parseMajorToMinor('0.05', 'USD')).toBe(5n);
    expect(parseMajorToMinor('0.1', 'USD')).toBe(10n);
    expect(parseMajorToMinor('-2.50', 'USD')).toBe(-250n);
  });

  it('honours zero-decimal currencies', () => {
    expect(parseMajorToMinor('500', 'JPY')).toBe(500n);
    expect(() => parseMajorToMinor('500.5', 'JPY')).toThrow(/0 decimal places/);
  });

  it('rejects malformed input', () => {
    expect(() => parseMajorToMinor('1.2.3', 'USD')).toThrow(/invalid amount/);
    expect(() => parseMajorToMinor('abc', 'USD')).toThrow(/invalid amount/);
    expect(() => parseMajorToMinor('1.234', 'USD')).toThrow(/2 decimal places/);
  });
});

describe('formatMinor', () => {
  it('renders minor units without floating point', () => {
    expect(formatMinor(1234n, 'USD')).toBe('12.34 USD');
    expect(formatMinor(5n, 'USD')).toBe('0.05 USD');
    expect(formatMinor(-5n, 'USD')).toBe('-0.05 USD');
    expect(formatMinor(-1234n, 'USD')).toBe('-12.34 USD');
    expect(formatMinor(500n, 'JPY')).toBe('500 JPY');
    expect(formatMinor(0n, 'USD')).toBe('0.00 USD');
  });
});

describe('currency and JSON guards', () => {
  it('validates ISO-4217 style codes', () => {
    expect(isCurrencyCode('USD')).toBe(true);
    expect(isCurrencyCode('usd')).toBe(false);
    expect(isCurrencyCode('US')).toBe(false);
    expect(isCurrencyCode(840)).toBe(false);
  });

  it('refuses to serialise amounts outside the safe integer range', () => {
    expect(toJsonAmount(123n)).toBe(123);
    expect(() => toJsonAmount(BigInt(MAX_AMOUNT_MINOR) + 1n)).toThrow(/safe integer/);
  });
});
