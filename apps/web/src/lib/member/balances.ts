import {
  ACCOUNTING_TIMEZONE,
  assertValidIsoDate,
  formatPaiseToInr,
  type LiveBalancesDto,
} from '@repo/shared';
import { z } from 'zod';

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export const LiveBalancesSchema = z.object({
  cash_paise: z.number().int().safe(),
  bank_paise: z.number().int().safe(),
  total_paise: z.number().int().safe(),
  has_negative_cash: z.boolean(),
  has_negative_bank: z.boolean(),
  as_of_date: z.string().regex(ISO_DATE_REGEX, 'as_of_date must be YYYY-MM-DD'),
});

const UTC_AS_OF_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
});

const IST_TIME_FORMATTER = new Intl.DateTimeFormat('en-IN', {
  timeZone: ACCOUNTING_TIMEZONE,
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export interface NegativeBucketWarning {
  bucket: 'cash' | 'bank';
  message: string;
}

/**
 * Validates and narrows an untrusted RPC response from `public.get_live_balances()`
 * into a strict `LiveBalancesDto`.
 */
export function parseLiveBalances(raw: unknown): LiveBalancesDto {
  const parsed = LiveBalancesSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid get_live_balances() payload: ${parsed.error.message}`);
  }

  assertValidIsoDate(parsed.data.as_of_date, 'as_of_date');
  return parsed.data;
}

/**
 * Formats an IST YYYY-MM-DD calendar date into "DD MMM YYYY" (e.g. "07 Dec 2026")
 * using UTC-noon pinning so OS local timezone never shifts the calendar day.
 */
export function formatAsOfDateIst(isoDate: string): string {
  assertValidIsoDate(isoDate, 'as_of_date');
  const year = Number(isoDate.slice(0, 4));
  const month = Number(isoDate.slice(5, 7));
  const day = Number(isoDate.slice(8, 10));
  const pinned = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  return UTC_AS_OF_FORMATTER.format(pinned);
}

/**
 * Formats a JS Date into 24-hour "HH:MM IST" in Asia/Kolkata.
 */
export function formatUpdatedTimeIst(date: Date): string {
  if (Number.isNaN(date.getTime())) {
    throw new Error('Invalid Date passed to formatUpdatedTimeIst.');
  }
  return `${IST_TIME_FORMATTER.format(date)} IST`;
}

/**
 * Builds non-blocking amber warning messages whenever Cash in Hand or Bank / UPI
 * is negative (§3.1.2).
 */
export function buildNegativeBucketWarnings(balances: LiveBalancesDto): NegativeBucketWarning[] {
  const warnings: NegativeBucketWarning[] = [];

  if (balances.has_negative_cash || balances.cash_paise < 0) {
    const formattedCash = formatPaiseToInr(balances.cash_paise);
    warnings.push({
      bucket: 'cash',
      message: `Cash in Hand is negative (${formattedCash}) — check if a withdrawal or receipt is unlogged`,
    });
  }

  if (balances.has_negative_bank || balances.bank_paise < 0) {
    const formattedBank = formatPaiseToInr(balances.bank_paise);
    warnings.push({
      bucket: 'bank',
      message: `Bank / UPI balance is negative (${formattedBank}) — check if a deposit or receipt is unlogged`,
    });
  }

  return warnings;
}
