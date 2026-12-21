import {
  ACCOUNTING_TIMEZONE,
  type ActiveUserDisplayNameDto,
  addMonthsYm,
  assertValidIsoDate,
  assertValidYearMonth,
  CategoryKindSchema,
  compareYm,
  type FlatMaintenanceGridDto,
  type FlatMaintenanceGridRowDto,
  type FlatMaintenanceStatus,
  formatPaiseToInr,
  IsoDateSchema,
  type LedgerCursor,
  LedgerCursorSchema,
  type LedgerFilter,
  type LiveBalancesDto,
  MAX_ADVANCE_MONTHS,
  type PaymentMode,
  PaymentModeSchema,
  type TransactionType,
  TransactionTypeSchema,
  type TransferDirection,
  TransferDirectionSchema,
  UuidSchema,
  YearMonthSchema,
} from '@repo/shared';
import { z } from 'zod';
import type { StatusBadgeKind } from '../ui/index.js';

const ActiveUserRoleSchema = z.enum(['member', 'treasurer', 'admin']);
const FlatMaintenanceStatusSchema = z.enum(['Exempt', 'Paid', 'Partial', 'Pending']);

export const LiveBalancesSchema = z.object({
  cash_paise: z.number().int().safe(),
  bank_paise: z.number().int().safe(),
  total_paise: z.number().int().safe(),
  has_negative_cash: z.boolean(),
  has_negative_bank: z.boolean(),
  as_of_date: IsoDateSchema,
});

export const ActiveUserDisplayNameSchema = z.object({
  id: UuidSchema,
  full_name: z.string(),
  role: ActiveUserRoleSchema,
});

export const LedgerAllocationSchema = z.object({
  id: UuidSchema,
  flat_id: UuidSchema,
  flat_number: z.string().min(1),
  billing_month: YearMonthSchema,
  amount_paise: z.number().int().safe(),
});

export const LedgerItemSchema = z.object({
  id: UuidSchema,
  client_request_id: UuidSchema,
  type: TransactionTypeSchema,
  transfer_direction: TransferDirectionSchema.nullable(),
  payment_mode: PaymentModeSchema.nullable(),
  amount_paise: z.number().int().safe(),
  category_id: UuidSchema.nullable(),
  category_slug: z.string().nullable(),
  category_name: z.string().nullable(),
  category_kind: CategoryKindSchema.nullable(),
  description: z.string(),
  transaction_date: IsoDateSchema,
  receipt_storage_path: z.string().nullable(),
  ai_parse_log_id: UuidSchema.nullable(),
  ai_parse_entry_index: z.number().int().nullable(),
  is_flagged: z.boolean(),
  flag_note: z.string().nullable(),
  flagged_by: UuidSchema.nullable(),
  flagged_at: z.string().nullable(),
  deleted_at: z.string().nullable().optional(),
  deleted_by: UuidSchema.nullable().optional(),
  delete_reason: z.string().nullable().optional(),
  version: z.number().int().min(1),
  created_by: UuidSchema,
  created_at: z.string().min(1),
  updated_by: UuidSchema,
  updated_at: z.string().min(1),
  allocations: z.array(LedgerAllocationSchema),
});

export const LedgerPageSchema = z.object({
  items: z.array(LedgerItemSchema),
  next_cursor: LedgerCursorSchema.nullable(),
  has_more: z.boolean(),
});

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

export const AppSettingsBillingStartSchema = z.object({
  billing_start_month: YearMonthSchema,
});

export type LedgerAllocationDto = z.infer<typeof LedgerAllocationSchema>;
export type LedgerItemDto = z.infer<typeof LedgerItemSchema>;
export type LedgerPageDto = z.infer<typeof LedgerPageSchema>;
export type AppSettingsBillingStartDto = z.infer<typeof AppSettingsBillingStartSchema>;
export type MemberLedgerFilter = Omit<LedgerFilter, 'include_deleted'>;

export interface MaintenanceMonthBounds {
  minMonth: string;
  maxMonth: string;
}

export interface NegativeBalanceWarning {
  bucket: 'cash' | 'bank';
  message: string;
}

const IST_HHMM_FORMATTER = new Intl.DateTimeFormat('en-IN', {
  timeZone: ACCOUNTING_TIMEZONE,
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

const UTC_DATE_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
});

const UTC_MONTH_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  month: 'short',
  year: 'numeric',
});

/** Validates and narrows an untrusted RPC response from `public.get_live_balances()`. */
export function parseLiveBalances(raw: unknown): LiveBalancesDto {
  const parsed = LiveBalancesSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid get_live_balances() payload: ${parsed.error.message}`);
  }
  assertValidIsoDate(parsed.data.as_of_date, 'as_of_date');
  return parsed.data;
}

/** Validates and narrows an untrusted RPC response from `public.get_ledger_page()`. */
export function parseLedgerPage(raw: unknown): LedgerPageDto {
  const parsed = LedgerPageSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid get_ledger_page() payload: ${parsed.error.message}`);
  }
  return parsed.data;
}

/** Validates and narrows an untrusted RPC response from `public.get_active_user_display_names()`. */
export function parseActiveUserDisplayNames(raw: unknown): ActiveUserDisplayNameDto[] {
  const parsed = z.array(ActiveUserDisplayNameSchema).safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid get_active_user_display_names() payload: ${parsed.error.message}`);
  }
  return parsed.data;
}

/** Validates and narrows an untrusted RPC response from `public.get_flat_maintenance_grid(p_month)`. */
export function parseFlatMaintenanceGrid(raw: unknown): FlatMaintenanceGridDto {
  const parsed = FlatMaintenanceGridSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid get_flat_maintenance_grid() payload: ${parsed.error.message}`);
  }
  return parsed.data;
}

/** Validates and narrows an `app_settings` row containing `billing_start_month`. */
export function parseAppSettingsBillingStart(raw: unknown): AppSettingsBillingStartDto {
  const parsed = AppSettingsBillingStartSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid app_settings billing_start_month payload: ${parsed.error.message}`);
  }
  return parsed.data;
}

/**
 * Deduplicates keyset-paginated ledger items by `id` while preserving order.
 * Existing items always win over incoming duplicates.
 */
export function deduplicateLedgerItems<T extends { id: string }>(
  existing: readonly T[],
  incoming: readonly T[],
): T[] {
  const seen = new Set<string>();
  const result: T[] = [];

  for (const item of existing) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      result.push(item);
    }
  }

  for (const item of incoming) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      result.push(item);
    }
  }

  return result;
}

/**
 * Bounds the maintenance month picker strictly to
 * `[billing_start_month .. addMonthsYm(current_ist_month, MAX_ADVANCE_MONTHS)]` (`<= +12m`).
 * If `billing_start_month` exceeds `current_ist_month + 12`, `maxMonth` is clamped up to
 * `billing_start_month` so the range is always non-empty.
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

/** Clamps a YYYY-MM month strictly within `[minMonth .. maxMonth]`. */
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

/** Steps a YYYY-MM month by `delta` months, clamped strictly to `[minMonth .. maxMonth]`. */
export function stepBillingMonth(
  month: string,
  delta: number,
  minMonth: string,
  maxMonth: string,
): string {
  const candidate = addMonthsYm(month, delta);
  return clampBillingMonth(candidate, minMonth, maxMonth);
}

/**
 * Formats an ISO-8601 timestamp into 24-hour `"HH:MM"` in `Asia/Kolkata` (`ACCOUNTING_TIMEZONE`)
 * for the calm `"Offline — showing data from HH:MM"` banner.
 * Returns `null` if the input is empty or not a valid timestamp.
 */
export function formatOfflineTimestampIst(isoString: string | null | undefined): string | null {
  if (!isoString || isoString.trim().length === 0) {
    return null;
  }
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return IST_HHMM_FORMATTER.format(date);
}

/**
 * Builds non-blocking amber warning messages when `has_negative_cash` or `has_negative_bank` is true.
 */
export function buildNegativeBalanceWarnings(balances: LiveBalancesDto): NegativeBalanceWarning[] {
  const warnings: NegativeBalanceWarning[] = [];

  if (balances.has_negative_cash) {
    warnings.push({
      bucket: 'cash',
      message: `Cash in Hand is negative (${formatPaiseToInr(balances.cash_paise)}) — check if a withdrawal or receipt is unlogged.`,
    });
  }

  if (balances.has_negative_bank) {
    warnings.push({
      bucket: 'bank',
      message: `Bank / UPI balance is negative (${formatPaiseToInr(balances.bank_paise)}) — check if a deposit or receipt is unlogged.`,
    });
  }

  return warnings;
}

/** Formats an IST YYYY-MM-DD calendar date as "DD MMM YYYY" using UTC-noon pinning. */
export function formatIstDateLabel(isoDate: string): string {
  assertValidIsoDate(isoDate, 'isoDate');
  const year = Number(isoDate.slice(0, 4));
  const month = Number(isoDate.slice(5, 7));
  const day = Number(isoDate.slice(8, 10));
  const pinned = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  return UTC_DATE_FORMATTER.format(pinned);
}

/** Formats a YYYY-MM billing month as "MMM YYYY" (e.g. "Dec 2026") using UTC-noon pinning. */
export function formatYearMonthLabel(month: string): string {
  assertValidYearMonth(month, 'month');
  const year = Number(month.slice(0, 4));
  const monthNum = Number(month.slice(5, 7));
  const pinned = new Date(Date.UTC(year, monthNum - 1, 15, 12, 0, 0));
  return UTC_MONTH_FORMATTER.format(pinned);
}

/** Formats collection rate percentage (`XX.X%`) or `'N/A'` when `total_due_paise === 0`. */
export function formatCollectionRate(
  collectionRatePercent: number | null,
  totalDuePaise?: number,
): string {
  if (totalDuePaise === 0 || collectionRatePercent === null) {
    return 'N/A';
  }
  return `${collectionRatePercent.toFixed(1)}%`;
}

/** Formats payment mode for display. */
export function formatPaymentMode(mode: PaymentMode | null): string | null {
  if (mode === null) {
    return null;
  }
  switch (mode) {
    case 'cash':
      return 'Cash';
    case 'upi_bank':
      return 'UPI / Bank';
    default: {
      const exhaustiveCheck: never = mode;
      return exhaustiveCheck;
    }
  }
}

/** Formats internal transfer direction for display. */
export function formatTransferDirection(direction: TransferDirection | null): string | null {
  if (direction === null) {
    return null;
  }
  switch (direction) {
    case 'cash_to_bank':
      return 'Cash → Bank';
    case 'bank_to_cash':
      return 'Bank → Cash';
    default: {
      const exhaustiveCheck: never = direction;
      return exhaustiveCheck;
    }
  }
}

/** Formats transaction type for display. */
export function formatTransactionType(type: TransactionType): string {
  switch (type) {
    case 'credit':
      return 'Credit';
    case 'debit':
      return 'Debit';
    case 'transfer':
      return 'Transfer';
    default: {
      const exhaustiveCheck: never = type;
      return exhaustiveCheck;
    }
  }
}

/** Formats category or transfer primary label for a ledger entry row. */
export function formatLedgerEntrySubtitle(
  item: Pick<LedgerItemDto, 'type' | 'category_name' | 'transfer_direction'>,
): string {
  if (item.type === 'transfer') {
    return formatTransferDirection(item.transfer_direction) ?? 'Internal Transfer';
  }
  const trimmedCategory = item.category_name?.trim();
  return trimmedCategory && trimmedCategory.length > 0
    ? trimmedCategory
    : formatTransactionType(item.type);
}

/** Builds a privacy-safe userId -> full_name lookup (never includes emails). */
export function buildDisplayNameLookup(
  users: readonly ActiveUserDisplayNameDto[],
): Record<string, string> {
  const lookup: Record<string, string> = {};
  for (const user of users) {
    const trimmed = user.full_name.trim();
    if (trimmed.length > 0) {
      lookup[user.id] = trimmed;
    }
  }
  return lookup;
}

/** Resolves a userId to a display name without ever exposing email addresses. */
export function resolveDisplayName(
  userId: string | null | undefined,
  lookup: Readonly<Record<string, string>>,
): string {
  if (!userId) {
    return 'Committee Member';
  }
  const name = lookup[userId];
  return name && name.trim().length > 0 ? name : 'Committee Member';
}

/**
 * Returns the orthogonal badge list for a maintenance grid flat row.
 * `Vacant` is rendered independently of payment status (`Exempt` | `Paid` | `Partial` | `Pending`).
 */
export function getFlatDisplayBadges(
  row: Pick<FlatMaintenanceGridRowDto, 'is_vacant' | 'status'>,
): StatusBadgeKind[] {
  const badges: StatusBadgeKind[] = [row.status];
  if (row.is_vacant) {
    badges.push('Vacant');
  }
  return badges;
}

export type {
  ActiveUserDisplayNameDto,
  FlatMaintenanceGridDto,
  FlatMaintenanceGridRowDto,
  FlatMaintenanceStatus,
  LedgerCursor,
  LiveBalancesDto,
};
