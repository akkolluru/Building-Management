import { describe, expect, it } from 'vitest';
import {
  addDaysIsoDate,
  addMonthsYm,
  assertValidIsoDate,
  assertValidYearMonth,
  compareIsoDate,
  compareYm,
  DateValidationError,
  daysInMonth,
  getCurrentIstMonth,
  getIstWeekday,
  getTodayIst,
  isValidIsoDate,
  isValidYearMonth,
  isWithinTreasurerBackdatingWindow,
  monthEndDate,
  monthRange,
  monthStartDate,
} from '../src/dates.js';

describe('IST date and month helpers', () => {
  it('rolls over UTC 18:30-23:59 into next IST calendar day and month', () => {
    // 2026-12-31T18:29:59Z == 2026-12-31T23:59:59+05:30 (IST)
    const beforeMidnightIst = new Date('2026-12-31T18:29:59.000Z');
    expect(getTodayIst(beforeMidnightIst)).toBe('2026-12-31');
    expect(getCurrentIstMonth(beforeMidnightIst)).toBe('2026-12');

    // 2026-12-31T18:30:00Z == 2027-01-01T00:00:00+05:30 (IST)
    const atMidnightIst = new Date('2026-12-31T18:30:00.000Z');
    expect(getTodayIst(atMidnightIst)).toBe('2027-01-01');
    expect(getCurrentIstMonth(atMidnightIst)).toBe('2027-01');

    // Default Date invocation works cleanly
    expect(isValidIsoDate(getTodayIst())).toBe(true);
    expect(isValidYearMonth(getCurrentIstMonth())).toBe(true);
  });

  it('validates leap years and calendar dates strictly', () => {
    expect(daysInMonth(2024, 2)).toBe(29); // leap year divisible by 4
    expect(daysInMonth(2000, 2)).toBe(29); // century leap year divisible by 400
    expect(daysInMonth(1900, 2)).toBe(28); // century non-leap year
    expect(daysInMonth(2026, 2)).toBe(28);
    expect(daysInMonth(2026, 4)).toBe(30);
    expect(daysInMonth(2026, 1)).toBe(31);
    expect(() => daysInMonth(2026, 13)).toThrowError(DateValidationError);

    expect(isValidIsoDate('2024-02-29')).toBe(true);
    expect(isValidIsoDate('2026-02-29')).toBe(false);
    expect(isValidIsoDate('2026-04-31')).toBe(false);
    expect(isValidIsoDate('2026-13-01')).toBe(false);
    expect(isValidIsoDate('2026-1-01')).toBe(false);
    expect(assertValidIsoDate('2026-12-06')).toBe('2026-12-06');
    expect(() => assertValidIsoDate('2026-02-30', 'txDate')).toThrowError(/txDate/);

    expect(isValidYearMonth('2026-01')).toBe(true);
    expect(isValidYearMonth('2026-00')).toBe(false);
    expect(isValidYearMonth('2026-13')).toBe(false);
    expect(assertValidYearMonth('2026-12')).toBe('2026-12');
    expect(() => assertValidYearMonth('2026-1', 'month')).toThrowError(/month/);
  });

  it('computes month boundaries, ranges, offsets, weekdays, and comparisons', () => {
    expect(getIstWeekday('2026-12-06')).toBe('Sunday');
    expect(addMonthsYm('2026-12', 1)).toBe('2027-01');
    expect(addMonthsYm('2026-01', -1)).toBe('2025-12');
    expect(addMonthsYm('2026-12', 12)).toBe('2027-12');
    expect(() => addMonthsYm('2026-12', 1.5)).toThrowError(DateValidationError);
    expect(() => addMonthsYm('0000-01', -1)).toThrowError(DateValidationError);

    expect(addDaysIsoDate('2024-02-28', 1)).toBe('2024-02-29');
    expect(addDaysIsoDate('2026-02-28', 1)).toBe('2026-03-01');
    expect(addDaysIsoDate('2026-01-01', -1)).toBe('2025-12-31');
    expect(() => addDaysIsoDate('2026-01-01', 0.5)).toThrowError(DateValidationError);
    expect(() => addDaysIsoDate('0000-01-01', -1)).toThrowError(DateValidationError);
    expect(() => addDaysIsoDate('2026-01-01', Number.MAX_SAFE_INTEGER)).toThrowError(
      DateValidationError,
    );
    expect(() => addDaysIsoDate('2026-01-01', -Number.MAX_SAFE_INTEGER)).toThrowError(
      DateValidationError,
    );

    expect(monthStartDate('2024-02')).toBe('2024-02-01');
    expect(monthEndDate('2024-02')).toBe('2024-02-29');
    expect(monthEndDate('2026-02')).toBe('2026-02-28');
    expect(monthEndDate('2026-11')).toBe('2026-11-30');
    expect(monthEndDate('2026-12')).toBe('2026-12-31');

    expect(monthRange('2026-11', '2027-02')).toEqual(['2026-11', '2026-12', '2027-01', '2027-02']);
    expect(monthRange('2027-02', '2026-11')).toEqual([]);

    expect(compareYm('2026-11', '2026-12')).toBe(-1);
    expect(compareYm('2026-12', '2026-12')).toBe(0);
    expect(compareYm('2027-01', '2026-12')).toBe(1);

    expect(compareIsoDate('2026-12-01', '2026-12-06')).toBe(-1);
    expect(compareIsoDate('2026-12-06', '2026-12-06')).toBe(0);
    expect(compareIsoDate('2026-12-07', '2026-12-06')).toBe(1);
  });

  it('enforces Treasurer 7-day grace window, year wrap, and inception/today clamps', () => {
    // Jan 1-7 allows Dec of prior year
    expect(isWithinTreasurerBackdatingWindow('2026-12-15', '2027-01-07', '2026-11-01')).toBe(true);
    expect(isWithinTreasurerBackdatingWindow('2026-11-30', '2027-01-07', '2026-11-01')).toBe(false);

    // Jan 8 locks out Dec of prior year
    expect(isWithinTreasurerBackdatingWindow('2026-12-31', '2027-01-08', '2026-11-01')).toBe(false);
    expect(isWithinTreasurerBackdatingWindow('2027-01-01', '2027-01-08', '2026-11-01')).toBe(true);

    // Clamped to [openingBalanceDate, todayIst]
    expect(isWithinTreasurerBackdatingWindow('2026-12-14', '2027-01-05', '2026-12-15')).toBe(false);
    expect(isWithinTreasurerBackdatingWindow('2027-01-06', '2027-01-05', '2026-12-15')).toBe(false);
  });
});
