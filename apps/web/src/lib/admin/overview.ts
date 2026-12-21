import {
  addMonthsYm,
  assertValidIsoDate,
  assertValidYearMonth,
  compareYm,
  isValidYearMonth,
  type MonthlySummaryCategoryTotalDto,
  type MonthlySummaryDto,
  monthEndDate,
  monthRange,
  UuidSchema,
  YearMonthSchema,
} from '@repo/shared';
import { z } from 'zod';
import { formatYearMonthLabel } from '@/lib/member/maintenance';

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const MIN_OVERVIEW_YEAR = 1970;
const MAX_OVERVIEW_YEAR = 2100;

const MonthlySummaryCategoryTotalSchema = z.object({
  category_id: UuidSchema,
  slug: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(['credit', 'debit']),
  total_paise: z.number().int().safe(),
});

const MonthlySummaryReconciliationSchema = z.object({
  cash_maintenance_credits_paise: z.number().int().safe(),
  cash_maintenance_refunds_paise: z.number().int().safe(),
  net_cash_maintenance_paise: z.number().int().safe(),
  in_month_for_month_net_paise: z.number().int().safe(),
  in_month_for_other_months_net_paise: z.number().int().safe(),
  in_month_for_prior_months_net_paise: z.number().int().safe(),
  in_month_for_future_months_net_paise: z.number().int().safe(),
  other_months_for_month_net_paise: z.number().int().safe(),
  prior_months_for_month_net_paise: z.number().int().safe(),
  future_months_for_month_net_paise: z.number().int().safe(),
  table_net_collected_paise: z.number().int().safe(),
});

export const MonthlySummarySchema = z.object({
  month: YearMonthSchema,
  is_partial_inception: z.boolean(),
  period_start_date: z.string().regex(ISO_DATE_REGEX, 'period_start_date must be YYYY-MM-DD'),
  period_end_date: z.string().regex(ISO_DATE_REGEX, 'period_end_date must be YYYY-MM-DD'),
  opening_cash_paise: z.number().int().safe(),
  opening_bank_paise: z.number().int().safe(),
  opening_total_paise: z.number().int().safe(),
  credits_cash_paise: z.number().int().safe(),
  credits_bank_paise: z.number().int().safe(),
  total_credits_paise: z.number().int().safe(),
  debits_cash_paise: z.number().int().safe(),
  debits_bank_paise: z.number().int().safe(),
  total_debits_paise: z.number().int().safe(),
  transfers_cash_to_bank_paise: z.number().int().safe(),
  transfers_bank_to_cash_paise: z.number().int().safe(),
  closing_cash_paise: z.number().int().safe(),
  closing_bank_paise: z.number().int().safe(),
  closing_total_paise: z.number().int().safe(),
  category_totals: z.array(MonthlySummaryCategoryTotalSchema),
  reconciliation: MonthlySummaryReconciliationSchema,
  post_month_adjustments_detected: z.boolean().nullable(),
});

export interface OverviewMonthOption {
  value: string;
  label: string;
  isPreInception: boolean;
}

export interface SixMonthSeriesPoint {
  month: string;
  label: string;
  isPreInception: boolean;
  totalCreditsPaise: number;
  totalDebitsPaise: number;
}

export interface CategoryBreakdownItem {
  categoryId: string;
  slug: string;
  name: string;
  totalPaise: number;
  sharePercent: number;
}

export interface DownloadAuthenticatedExportOptions {
  url: string;
  fallbackFilename: string;
  getAccessToken: () => Promise<string | null>;
  fetchImpl?: typeof fetch;
  triggerDownload?: (blob: Blob, filename: string) => void;
}

export type DownloadAuthenticatedExportResult =
  | {
      ok: true;
      filename: string;
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Validates and narrows an untrusted RPC response from `public.get_monthly_summary(p_month)`
 * into a strict `MonthlySummaryDto`.
 */
export function parseMonthlySummary(raw: unknown): MonthlySummaryDto {
  const parsed = MonthlySummarySchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid get_monthly_summary() payload: ${parsed.error.message}`);
  }

  assertValidIsoDate(parsed.data.period_start_date, 'period_start_date');
  assertValidIsoDate(parsed.data.period_end_date, 'period_end_date');
  return parsed.data;
}

/**
 * Resolves and validates an optional `?month=` query parameter, falling back to `currentIstMonth`.
 */
export function resolveOverviewMonthParam(
  rawMonth: string | string[] | undefined,
  currentIstMonth: string,
): string {
  assertValidYearMonth(currentIstMonth, 'currentIstMonth');
  const candidate = Array.isArray(rawMonth) ? rawMonth[0] : rawMonth;
  if (typeof candidate === 'string' && isValidYearMonth(candidate)) {
    const year = Number.parseInt(candidate.slice(0, 4), 10);
    if (year >= MIN_OVERVIEW_YEAR && year <= MAX_OVERVIEW_YEAR) {
      return candidate;
    }
  }
  return currentIstMonth;
}

/**
 * Returns true if the entire calendar month ends strictly before `openingBalanceDate`
 * (`endOfMonth(month) < openingBalanceDate`).
 * A month containing `openingBalanceDate` is a partial inception month and returns `false`.
 */
export function isPreInceptionMonth(month: string, openingBalanceDate: string): boolean {
  assertValidYearMonth(month, 'month');
  assertValidIsoDate(openingBalanceDate, 'openingBalanceDate');
  return monthEndDate(month) < openingBalanceDate;
}

/**
 * Builds the list of overview months from `min(openingMonth - 1, currentIstMonth - 11)`
 * up to `max(currentIstMonth, openingMonth)`, marking any pre-inception months with
 * `isPreInception: true` so the selector can display and disable them cleanly.
 */
export function buildSelectableOverviewMonths(
  openingBalanceDate: string,
  currentIstMonth: string,
): OverviewMonthOption[] {
  assertValidIsoDate(openingBalanceDate, 'openingBalanceDate');
  assertValidYearMonth(currentIstMonth, 'currentIstMonth');

  const openingMonth = openingBalanceDate.slice(0, 7);
  const openingPriorMonth = addMonthsYm(openingMonth, -1);
  const trailingYearStart = addMonthsYm(currentIstMonth, -11);

  const startMonth =
    compareYm(openingPriorMonth, trailingYearStart) <= 0 ? openingPriorMonth : trailingYearStart;
  const endMonth = compareYm(currentIstMonth, openingMonth) >= 0 ? currentIstMonth : openingMonth;

  return monthRange(startMonth, endMonth).map((ym) => ({
    value: ym,
    label: formatYearMonthLabel(ym),
    isPreInception: isPreInceptionMonth(ym, openingBalanceDate),
  }));
}

/**
 * Returns the 6 consecutive YYYY-MM months ending at `selectedMonth`: `[M-5, M-4, M-3, M-2, M-1, M]`.
 */
export function buildSixMonthWindow(selectedMonth: string): string[] {
  assertValidYearMonth(selectedMonth, 'selectedMonth');
  return [-5, -4, -3, -2, -1, 0].map((offset) => addMonthsYm(selectedMonth, offset));
}

/**
 * Builds sorted category breakdown rows with percentage shares for either `debit` or `credit`.
 */
export function buildCategoryBreakdown(
  categoryTotals: readonly MonthlySummaryCategoryTotalDto[],
  kind: 'debit' | 'credit',
): CategoryBreakdownItem[] {
  const filtered = categoryTotals
    .filter((row) => row.kind === kind && row.total_paise > 0)
    .slice()
    .sort((a, b) => b.total_paise - a.total_paise || a.name.localeCompare(b.name));

  const grandTotal = filtered.reduce((sum, row) => sum + row.total_paise, 0);
  if (grandTotal <= 0) {
    return [];
  }

  return filtered.map((row) => ({
    categoryId: row.category_id,
    slug: row.slug,
    name: row.name,
    totalPaise: row.total_paise,
    sharePercent: Math.round((row.total_paise / grandTotal) * 1000) / 10,
  }));
}

function sanitizeFilename(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .replace(/[/\\]/g, '_');
  return cleaned;
}

/**
 * Extracts a download filename from a `Content-Disposition` header (supporting both RFC 5987
 * `filename*=` and standard `filename=`), falling back to `fallbackFilename`.
 */
export function parseContentDispositionFilename(
  headerValue: string | null,
  fallbackFilename: string,
): string {
  if (!headerValue) {
    return fallbackFilename;
  }

  const extendedMatch = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(headerValue);
  if (extendedMatch?.[1]) {
    try {
      const decoded = sanitizeFilename(decodeURIComponent(extendedMatch[1].trim()));
      if (decoded.length > 0) {
        return decoded;
      }
    } catch {
      // Fall through to standard filename parsing
    }
  }

  const quotedMatch = /filename\s*=\s*"([^"]+)"/i.exec(headerValue);
  if (quotedMatch?.[1]) {
    const sanitized = sanitizeFilename(quotedMatch[1]);
    if (sanitized.length > 0) {
      return sanitized;
    }
  }

  const unquotedMatch = /filename\s*=\s*([^;\r\n]+)/i.exec(headerValue);
  if (unquotedMatch?.[1]) {
    const sanitized = sanitizeFilename(unquotedMatch[1]);
    if (sanitized.length > 0) {
      return sanitized;
    }
  }

  return fallbackFilename;
}

function triggerBrowserBlobDownload(blob: Blob, filename: string): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    throw new Error('Browser download API is unavailable in this environment.');
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function extractErrorMessage(response: Response): Promise<string> {
  const fallback = `Export failed (HTTP ${response.status}).`;
  try {
    const body: unknown = await response.json();
    if (body && typeof body === 'object') {
      const record = body as Record<string, unknown>;
      if (typeof record.error === 'string' && record.error.trim().length > 0) {
        return record.error.trim();
      }
      if (typeof record.message === 'string' && record.message.trim().length > 0) {
        return record.message.trim();
      }
    }
  } catch {
    // Non-JSON error response; return status fallback
  }
  return fallback;
}

/**
 * Performs a Bearer-authenticated export GET request (`cache: 'no-store'`),
 * validates the response, extracts the filename from `Content-Disposition`,
 * and triggers a clean browser file download.
 */
export async function downloadAuthenticatedExport(
  options: DownloadAuthenticatedExportOptions,
): Promise<DownloadAuthenticatedExportResult> {
  let token: string | null;
  try {
    token = await options.getAccessToken();
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Unable to read session token.';
    return { ok: false, error: message };
  }

  const trimmedToken = token?.trim() ?? '';
  if (trimmedToken.length === 0) {
    return {
      ok: false,
      error: 'Authentication session expired. Please sign in again to download exports.',
    };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchFn(options.url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${trimmedToken}`,
      },
      cache: 'no-store',
    });
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : 'Network error while requesting export file.';
    return { ok: false, error: message };
  }

  if (!response.ok) {
    const errorMessage = await extractErrorMessage(response);
    return { ok: false, error: errorMessage };
  }

  const filename = parseContentDispositionFilename(
    response.headers.get('content-disposition'),
    options.fallbackFilename,
  );

  try {
    const blob = await response.blob();
    const trigger = options.triggerDownload ?? triggerBrowserBlobDownload;
    trigger(blob, filename);
    return { ok: true, filename };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to save downloaded export file.';
    return { ok: false, error: message };
  }
}
