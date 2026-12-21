import { ACCOUNTING_TIMEZONE, TREASURER_GRACE_DAYS } from './constants.js';

export type DateValidationErrorCode =
  'INVALID_ISO_DATE' | 'INVALID_YEAR_MONTH' | 'INVALID_DATE_DELTA';

/** Error thrown when an IST calendar date, YYYY-MM month, or date offset is invalid. */
export class DateValidationError extends Error {
  readonly code: DateValidationErrorCode;

  constructor(code: DateValidationErrorCode, message: string) {
    super(message);
    this.name = 'DateValidationError';
    this.code = code;
  }
}

const YEAR_MONTH_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

const IST_DATE_PARTS_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: ACCOUNTING_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const UTC_WEEKDAY_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC',
  weekday: 'long',
});

/** Returns true if the string is a valid YYYY-MM calendar month. */
export function isValidYearMonth(ym: string): boolean {
  return YEAR_MONTH_PATTERN.test(ym);
}

/** Validates and returns a YYYY-MM string or throws DateValidationError. */
export function assertValidYearMonth(ym: string, label = 'yearMonth'): string {
  if (!isValidYearMonth(ym)) {
    throw new DateValidationError(
      'INVALID_YEAR_MONTH',
      `${label} must be a valid YYYY-MM string (got "${ym}").`,
    );
  }
  return ym;
}

/** Returns the number of days in a Gregorian calendar month (1..12). */
export function daysInMonth(year: number, month: number): number {
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    throw new DateValidationError(
      'INVALID_YEAR_MONTH',
      `Invalid year/month pair: ${year}-${month}.`,
    );
  }

  switch (month) {
    case 2: {
      const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
      return isLeap ? 29 : 28;
    }
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

/** Returns true if the string is a valid real Gregorian YYYY-MM-DD calendar date. */
export function isValidIsoDate(isoDate: string): boolean {
  const match = ISO_DATE_PATTERN.exec(isoDate);
  if (!match) {
    return false;
  }

  const year = Number(match[1]!);
  const month = Number(match[2]!);
  const day = Number(match[3]!);
  if (month < 1 || month > 12) {
    return false;
  }

  return day >= 1 && day <= daysInMonth(year, month);
}

/** Validates and returns a real Gregorian YYYY-MM-DD date string or throws DateValidationError. */
export function assertValidIsoDate(isoDate: string, label = 'date'): string {
  if (!isValidIsoDate(isoDate)) {
    throw new DateValidationError(
      'INVALID_ISO_DATE',
      `${label} must be a valid YYYY-MM-DD calendar date (got "${isoDate}").`,
    );
  }
  return isoDate;
}

/** Returns the current calendar date in Asia/Kolkata (IST) as YYYY-MM-DD. */
export function getTodayIst(now: Date = new Date()): string {
  const parts = IST_DATE_PARTS_FORMATTER.formatToParts(now);
  let year = '';
  let month = '';
  let day = '';
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
  }
  return `${year}-${month}-${day}`;
}

/** Returns the current calendar month in Asia/Kolkata (IST) as YYYY-MM. */
export function getCurrentIstMonth(now: Date = new Date()): string {
  return getTodayIst(now).slice(0, 7);
}

/** Returns the English weekday name (e.g. "Sunday") for an IST YYYY-MM-DD calendar date. */
export function getIstWeekday(isoDate: string): string {
  assertValidIsoDate(isoDate, 'isoDate');
  const year = Number(isoDate.slice(0, 4));
  const month = Number(isoDate.slice(5, 7));
  const day = Number(isoDate.slice(8, 10));
  const utcDate = new Date(0);
  utcDate.setUTCFullYear(year, month - 1, day);
  utcDate.setUTCHours(12, 0, 0, 0);
  return UTC_WEEKDAY_FORMATTER.format(utcDate);
}

/** Adds an integer number of months to a YYYY-MM string without OS timezone leakage. */
export function addMonthsYm(ym: string, deltaMonths: number): string {
  assertValidYearMonth(ym, 'ym');
  if (!Number.isSafeInteger(deltaMonths)) {
    throw new DateValidationError('INVALID_DATE_DELTA', 'deltaMonths must be a safe integer.');
  }

  const year = Number(ym.slice(0, 4));
  const monthIndex = Number(ym.slice(5, 7)) - 1;
  const totalMonths = year * 12 + monthIndex + deltaMonths;
  const nextYear = Math.floor(totalMonths / 12);
  if (nextYear < 0 || nextYear > 9999) {
    throw new DateValidationError(
      'INVALID_DATE_DELTA',
      `Resulting year ${nextYear} is outside 0000..9999.`,
    );
  }
  const nextMonth = (totalMonths % 12) + 1;
  return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}`;
}

/** Adds an integer number of days to a YYYY-MM-DD calendar date without OS timezone leakage. */
export function addDaysIsoDate(isoDate: string, deltaDays: number): string {
  assertValidIsoDate(isoDate, 'isoDate');
  if (!Number.isSafeInteger(deltaDays)) {
    throw new DateValidationError('INVALID_DATE_DELTA', 'deltaDays must be a safe integer.');
  }

  const year = Number(isoDate.slice(0, 4));
  const month = Number(isoDate.slice(5, 7));
  const day = Number(isoDate.slice(8, 10));
  const shifted = new Date(0);
  shifted.setUTCFullYear(year, month - 1, day + deltaDays);
  const outYear = shifted.getUTCFullYear();
  if (
    Number.isNaN(shifted.getTime()) ||
    !Number.isInteger(outYear) ||
    outYear < 0 ||
    outYear > 9999
  ) {
    throw new DateValidationError(
      'INVALID_DATE_DELTA',
      `Resulting year ${outYear} is outside 0000..9999.`,
    );
  }
  const outMonth = shifted.getUTCMonth() + 1;
  const outDay = shifted.getUTCDate();
  return `${String(outYear).padStart(4, '0')}-${String(outMonth).padStart(2, '0')}-${String(outDay).padStart(2, '0')}`;
}

/** Compares two validated YYYY-MM strings (-1, 0, or 1). */
export function compareYm(a: string, b: string): -1 | 0 | 1 {
  assertValidYearMonth(a, 'a');
  assertValidYearMonth(b, 'b');
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** Compares two validated YYYY-MM-DD strings (-1, 0, or 1). */
export function compareIsoDate(a: string, b: string): -1 | 0 | 1 {
  assertValidIsoDate(a, 'a');
  assertValidIsoDate(b, 'b');
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** Returns the first calendar day (YYYY-MM-01) of a YYYY-MM month. */
export function monthStartDate(ym: string): string {
  assertValidYearMonth(ym, 'ym');
  return `${ym}-01`;
}

/** Returns the last calendar day (YYYY-MM-DD) of a YYYY-MM month. */
export function monthEndDate(ym: string): string {
  assertValidYearMonth(ym, 'ym');
  const year = Number(ym.slice(0, 4));
  const month = Number(ym.slice(5, 7));
  return `${ym}-${String(daysInMonth(year, month)).padStart(2, '0')}`;
}

/** Returns all YYYY-MM strings inclusively in [startYm .. endYm] (empty array if startYm > endYm). */
export function monthRange(startYm: string, endYm: string): string[] {
  assertValidYearMonth(startYm, 'startYm');
  assertValidYearMonth(endYm, 'endYm');
  if (startYm > endYm) {
    return [];
  }

  const result: string[] = [];
  let cursor = startYm;
  while (cursor <= endYm) {
    result.push(cursor);
    cursor = addMonthsYm(cursor, 1);
  }
  return result;
}

/**
 * Checks whether a Treasurer may record a transaction on txDate given todayIst and openingBalanceDate:
 * - Bounded strictly to [openingBalanceDate, todayIst]
 * - Days 1..7 of todayIst allow current IST month and immediately preceding month (M-1)
 * - Day 8+ restricts Treasurer to current IST month (M)
 */
export function isWithinTreasurerBackdatingWindow(
  txDate: string,
  todayIst: string,
  openingBalanceDate: string,
): boolean {
  assertValidIsoDate(txDate, 'txDate');
  assertValidIsoDate(todayIst, 'todayIst');
  assertValidIsoDate(openingBalanceDate, 'openingBalanceDate');

  if (txDate < openingBalanceDate || txDate > todayIst) {
    return false;
  }

  const dayOfMonth = Number(todayIst.slice(8, 10));
  const todayYm = todayIst.slice(0, 7);
  const earliestAllowedYm = dayOfMonth <= TREASURER_GRACE_DAYS ? addMonthsYm(todayYm, -1) : todayYm;

  return txDate.slice(0, 7) >= earliestAllowedYm;
}
