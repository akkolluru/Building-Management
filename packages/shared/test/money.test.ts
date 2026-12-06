import { describe, expect, it } from 'vitest';
import {
  assertSafePaiseInteger,
  formatPaiseToInr,
  MoneyValidationError,
  paiseToDecimalString,
  parseInrStringToPaise,
} from '../src/money.js';

describe('parseInrStringToPaise', () => {
  it('parses exact integer and decimal INR strings without floating-point drift', () => {
    expect(parseInrStringToPaise('0.01')).toBe(1);
    expect(parseInrStringToPaise('19.99')).toBe(1999);
    expect(parseInrStringToPaise('1200.5')).toBe(120050);
    expect(parseInrStringToPaise(' 12000 ')).toBe(1_200_000);
    expect(parseInrStringToPaise('10000000.00')).toBe(1_000_000_000);
    expect(parseInrStringToPaise('0012.30')).toBe(1230);
  });

  it('rejects malformed decimal strings, >2 decimal places, negatives, and scientific notation', () => {
    const invalidInputs = [
      '',
      '   ',
      '0.001',
      '19.999',
      '-100',
      '+100',
      '1e5',
      '12,000',
      'abc',
      '.50',
      '12.',
      'NaN',
    ];
    for (const input of invalidInputs) {
      expect(() => parseInrStringToPaise(input)).toThrowError(MoneyValidationError);
      try {
        parseInrStringToPaise(input);
      } catch (err) {
        expect((err as MoneyValidationError).code).toBe('INVALID_MONEY_FORMAT');
      }
    }
  });

  it('rejects amounts below MIN_AMOUNT_PAISE or above MAX_AMOUNT_PAISE', () => {
    const outOfRange = ['0', '0.00', '10000000.01', '999999999999999999999'];
    for (const input of outOfRange) {
      expect(() => parseInrStringToPaise(input)).toThrowError(MoneyValidationError);
      try {
        parseInrStringToPaise(input);
      } catch (err) {
        expect((err as MoneyValidationError).code).toBe('AMOUNT_OUT_OF_RANGE');
      }
    }
  });
});

describe('assertSafePaiseInteger', () => {
  it('accepts safe integers and rejects floats, NaN, and Infinity', () => {
    expect(assertSafePaiseInteger(0)).toBe(0);
    expect(assertSafePaiseInteger(-12500050)).toBe(-12500050);
    expect(() => assertSafePaiseInteger(19.99, 'fee')).toThrowError(/fee must be a finite/);
    expect(() => assertSafePaiseInteger(Number.NaN)).toThrowError(MoneyValidationError);
    expect(() => assertSafePaiseInteger(Number.POSITIVE_INFINITY)).toThrowError(
      MoneyValidationError,
    );
  });
});

describe('formatPaiseToInr', () => {
  it('formats positive, zero, and negative balances in en-IN grouping', () => {
    expect(formatPaiseToInr(0)).toBe('₹0');
    expect(formatPaiseToInr(0, { alwaysShowPaise: true })).toBe('₹0.00');
    expect(formatPaiseToInr(1)).toBe('₹0.01');
    expect(formatPaiseToInr(1200000)).toBe('₹12,000');
    expect(formatPaiseToInr(1200000, { alwaysShowPaise: true })).toBe('₹12,000.00');
    expect(formatPaiseToInr(-1200000)).toBe('-₹12,000');
    expect(formatPaiseToInr(-12500050)).toBe('-₹1,25,000.50');
    expect(formatPaiseToInr(1000000000)).toBe('₹1,00,00,000');
  });

  it('rejects non-integer paise', () => {
    expect(() => formatPaiseToInr(10.5)).toThrowError(MoneyValidationError);
  });
});

describe('paiseToDecimalString', () => {
  it('converts non-negative safe integer paise to ungrouped decimal strings', () => {
    expect(paiseToDecimalString(0)).toBe('0');
    expect(paiseToDecimalString(1)).toBe('0.01');
    expect(paiseToDecimalString(1999)).toBe('19.99');
    expect(paiseToDecimalString(120050)).toBe('1200.50');
    expect(paiseToDecimalString(120000)).toBe('1200');
  });

  it('rejects negative or non-integer inputs', () => {
    expect(() => paiseToDecimalString(-1)).toThrowError(MoneyValidationError);
    expect(() => paiseToDecimalString(12.3)).toThrowError(MoneyValidationError);
  });
});
