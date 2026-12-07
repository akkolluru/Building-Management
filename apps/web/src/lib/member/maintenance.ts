import {
  addMonthsYm,
  assertValidYearMonth,
  compareYm,
  type FlatMaintenanceGridDto,
  type FlatMaintenanceGridRowDto,
  type FlatMaintenanceStatus,
  MAX_ADVANCE_MONTHS,
  monthRange,
  UuidSchema,
  YearMonthSchema,
} from '@repo/shared';
import { z } from 'zod';

const FlatMaintenanceStatusSchema = z.enum(['Exempt', 'Paid', 'Partial', 'Pending']);

export const FlatMaintenanceGridRowSchema = z.object({
  flat_id: UuidSchema,
  flat_number: z.string().min(1),
  sort_order: z.number().int(),
  resident_name_snapshot: z.string(),
  is_vacant: z.boolean(),
  due_paise: z.number().int().safe(),
  net_paid_paise: z.number().int().safe(),
  flat_collected_paise: z.number().int().safe(),
  flat_pending_paise: z.number().int().safe(),
  is_exempt: z.boolean(),
  status: FlatMaintenanceStatusSchema,
  cumulative_arrears_paise: z.number().int().safe(),
});

export const FlatMaintenanceGridSchema = z.object({
  billing_month: YearMonthSchema,
  rows: z.array(FlatMaintenanceGridRowSchema),
  total_due_paise: z.number().int().safe(),
  total_collected_paise: z.number().int().safe(),
  total_pending_dues_paise: z.number().int().safe(),
  collection_rate_percent: z.number().finite().nullable(),
  total_cumulative_arrears_paise: z.number().int().safe(),
});

export interface MaintenanceMonthBounds {
  minMonth: string;
  maxMonth: string;
}

export interface MonthSelectOption {
  value: string;
  label: string;
}

const UTC_YEAR_MONTH_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  month: 'short',
  year: 'numeric',
});

/**
 * Validates and narrows an untrusted RPC response from `public.get_flat_maintenance_grid(p_month)`.
 */
export function parseFlatMaintenanceGrid(raw: unknown): FlatMaintenanceGridDto {
  const parsed = FlatMaintenanceGridSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid get_flat_maintenance_grid() payload: ${parsed.error.message}`);
  }
  return parsed.data;
}

/**
 * Computes the allowed billing month bounds: `[billing_start_month .. current_ist_month + 12]`.
 * If `billing_start_month` is somehow greater than `current_ist_month + 12`, `maxMonth` is clamped
 * up to `billing_start_month` so the range is always non-empty.
 */
export function getMaintenanceMonthBounds(
  billingStartMonth: string,
  currentIstMonth: string,
): MaintenanceMonthBounds {
  assertValidYearMonth(billingStartMonth, 'billingStartMonth');
  assertValidYearMonth(currentIstMonth, 'currentIstMonth');

  const computedMax = addMonthsYm(currentIstMonth, MAX_ADVANCE_MONTHS);
  const maxMonth = compareYm(computedMax, billingStartMonth) < 0 ? billingStartMonth : computedMax;

  return {
    minMonth: billingStartMonth,
    maxMonth,
  };
}

/**
 * Clamps a YYYY-MM string strictly within `[minMonth .. maxMonth]`.
 */
export function clampBillingMonth(month: string, minMonth: string, maxMonth: string): string {
  assertValidYearMonth(month, 'month');
  assertValidYearMonth(minMonth, 'minMonth');
  assertValidYearMonth(maxMonth, 'maxMonth');

  if (compareYm(minMonth, maxMonth) > 0) {
    throw new Error(`minMonth (${minMonth}) must be <= maxMonth (${maxMonth}).`);
  }

  if (compareYm(month, minMonth) < 0) {
    return minMonth;
  }
  if (compareYm(month, maxMonth) > 0) {
    return maxMonth;
  }
  return month;
}

/**
 * Steps a billing month by `delta` (-1 or +1) clamped strictly to `[minMonth .. maxMonth]`.
 */
export function stepMonth(
  month: string,
  delta: number,
  minMonth: string,
  maxMonth: string,
): string {
  const candidate = addMonthsYm(month, delta);
  return clampBillingMonth(candidate, minMonth, maxMonth);
}

/**
 * Formats a YYYY-MM string into "MMM YYYY" (e.g. "Dec 2026") using UTC-noon pinning.
 */
export function formatYearMonthLabel(month: string): string {
  assertValidYearMonth(month, 'month');
  const year = Number(month.slice(0, 4));
  const monthNum = Number(month.slice(5, 7));
  const pinned = new Date(Date.UTC(year, monthNum - 1, 15, 12, 0, 0));
  return UTC_YEAR_MONTH_FORMATTER.format(pinned);
}

/**
 * Builds clamped month picker options in chronological order.
 */
export function buildMaintenanceMonthOptions(
  minMonth: string,
  maxMonth: string,
): MonthSelectOption[] {
  return monthRange(minMonth, maxMonth).map((ym) => ({
    value: ym,
    label: formatYearMonthLabel(ym),
  }));
}

/**
 * Formats collection rate percent (`XX.X%`) or `'N/A'` when `total_due_paise === 0`.
 */
export function formatCollectionRate(percent: number | null): string {
  if (percent === null) {
    return 'N/A';
  }
  return `${percent.toFixed(1)}%`;
}

/**
 * Returns non-color-only visual symbol + label metadata for a flat's payment status.
 */
export function getPaymentStatusMeta(status: FlatMaintenanceStatus): {
  label: FlatMaintenanceStatus;
  symbol: string;
  toneClass: string;
} {
  switch (status) {
    case 'Paid':
      return { label: 'Paid', symbol: '✓', toneClass: 'status-badge--paid' };
    case 'Partial':
      return { label: 'Partial', symbol: '◐', toneClass: 'status-badge--partial' };
    case 'Pending':
      return { label: 'Pending', symbol: '!', toneClass: 'status-badge--pending' };
    case 'Exempt':
      return { label: 'Exempt', symbol: '—', toneClass: 'status-badge--exempt' };
    default: {
      const exhaustiveCheck: never = status;
      return exhaustiveCheck;
    }
  }
}

/**
 * Checks whether a maintenance grid row belongs to the logged-in resident's own flat.
 */
export function isOwnFlatRow(
  row: Pick<FlatMaintenanceGridRowDto, 'flat_id'>,
  userFlatId: string | null,
): boolean {
  return userFlatId !== null && row.flat_id === userFlatId;
}
