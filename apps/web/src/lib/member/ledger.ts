import {
  type ActiveUserDisplayNameDto,
  assertValidIsoDate,
  assertValidYearMonth,
  CategoryKindSchema,
  formatPaiseToInr,
  IsoDateSchema,
  type LedgerCursor,
  LedgerCursorSchema,
  type LedgerFilter,
  LedgerFilterSchema,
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

const ActiveUserRoleSchema = z.enum(['member', 'treasurer', 'admin']);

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

export type LedgerAllocationDto = z.infer<typeof LedgerAllocationSchema>;
export type LedgerItemDto = z.infer<typeof LedgerItemSchema>;
export type LedgerPageDto = z.infer<typeof LedgerPageSchema>;

export interface LedgerCategoryOption {
  id: string;
  slug: string;
  name: string;
  kind: 'credit' | 'debit';
  is_active: boolean;
}

export interface LedgerFlatOption {
  id: string;
  flat_number: string;
  resident_name: string;
}

export interface LedgerFilterDraft {
  search: string;
  month: string;
  date_from: string;
  date_to: string;
  type: '' | TransactionType;
  payment_mode: '' | PaymentMode;
  category_id: string;
  flat_id: string;
  is_flagged: boolean;
}

export const EMPTY_LEDGER_FILTER_DRAFT: LedgerFilterDraft = {
  search: '',
  month: '',
  date_from: '',
  date_to: '',
  type: '',
  payment_mode: '',
  category_id: '',
  flat_id: '',
  is_flagged: false,
};

export type MemberLedgerFilter = Omit<LedgerFilter, 'include_deleted'>;

export type MemberLedgerFilterParseResult =
  { ok: true; filter: MemberLedgerFilter } | { ok: false; error: string };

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

/**
 * Validates and narrows an untrusted RPC response from `public.get_ledger_page()`.
 */
export function parseLedgerPage(raw: unknown): LedgerPageDto {
  const parsed = LedgerPageSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid get_ledger_page() payload: ${parsed.error.message}`);
  }
  return parsed.data;
}

/**
 * Validates and narrows an untrusted RPC response from `public.get_active_user_display_names()`.
 */
export function parseActiveUserDisplayNames(raw: unknown): ActiveUserDisplayNameDto[] {
  const parsed = z.array(ActiveUserDisplayNameSchema).safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid get_active_user_display_names() payload: ${parsed.error.message}`);
  }
  return parsed.data;
}

/**
 * Serializes and validates Member Ledger filter inputs via `@repo/shared` `LedgerFilterSchema`.
 * Explicitly strips `include_deleted` so Member UI can never request soft-deleted entries.
 */
export function serializeMemberLedgerFilter(
  input: Partial<LedgerFilterDraft> & { include_deleted?: unknown },
): MemberLedgerFilterParseResult {
  const candidate: Record<string, unknown> = {};

  const trimmedSearch = input.search?.trim() ?? '';
  if (trimmedSearch.length > 0) {
    candidate.search = trimmedSearch;
  }

  const trimmedMonth = input.month?.trim() ?? '';
  if (trimmedMonth.length > 0) {
    candidate.month = trimmedMonth;
  }

  const trimmedDateFrom = input.date_from?.trim() ?? '';
  if (trimmedDateFrom.length > 0) {
    candidate.date_from = trimmedDateFrom;
  }

  const trimmedDateTo = input.date_to?.trim() ?? '';
  if (trimmedDateTo.length > 0) {
    candidate.date_to = trimmedDateTo;
  }

  if (input.type) {
    candidate.type = input.type;
  }

  if (input.payment_mode) {
    candidate.payment_mode = input.payment_mode;
  }

  const trimmedCategoryId = input.category_id?.trim() ?? '';
  if (trimmedCategoryId.length > 0) {
    candidate.category_id = trimmedCategoryId;
  }

  const trimmedFlatId = input.flat_id?.trim() ?? '';
  if (trimmedFlatId.length > 0) {
    candidate.flat_id = trimmedFlatId;
  }

  if (input.is_flagged === true) {
    candidate.is_flagged = true;
  }

  const parsed = LedgerFilterSchema.safeParse(candidate);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    return {
      ok: false,
      error: firstIssue?.message ?? 'Invalid filter values.',
    };
  }

  const sanitized: MemberLedgerFilter = {};
  if (parsed.data.date_from !== undefined) sanitized.date_from = parsed.data.date_from;
  if (parsed.data.date_to !== undefined) sanitized.date_to = parsed.data.date_to;
  if (parsed.data.month !== undefined) sanitized.month = parsed.data.month;
  if (parsed.data.type !== undefined) sanitized.type = parsed.data.type;
  if (parsed.data.payment_mode !== undefined) sanitized.payment_mode = parsed.data.payment_mode;
  if (parsed.data.category_id !== undefined) sanitized.category_id = parsed.data.category_id;
  if (parsed.data.flat_id !== undefined) sanitized.flat_id = parsed.data.flat_id;
  if (parsed.data.search !== undefined && parsed.data.search.length > 0) {
    sanitized.search = parsed.data.search;
  }
  if (parsed.data.is_flagged === true) sanitized.is_flagged = true;

  return { ok: true, filter: sanitized };
}

/**
 * Counts how many active filter criteria are currently applied.
 */
export function countActiveLedgerFilters(filter: MemberLedgerFilter): number {
  let count = 0;
  if (filter.search) count += 1;
  if (filter.month) count += 1;
  if (filter.date_from) count += 1;
  if (filter.date_to) count += 1;
  if (filter.type) count += 1;
  if (filter.payment_mode) count += 1;
  if (filter.category_id) count += 1;
  if (filter.flat_id) count += 1;
  if (filter.is_flagged) count += 1;
  return count;
}

/**
 * Appends a paginated batch of ledger items while deduplicating by `id` safely.
 */
export function mergeLedgerItems(
  existing: readonly LedgerItemDto[],
  incoming: readonly LedgerItemDto[],
): LedgerItemDto[] {
  const seen = new Set<string>();
  const merged: LedgerItemDto[] = [];

  for (const item of existing) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }

  for (const item of incoming) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }

  return merged;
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

/** Formats signed INR amount for a ledger entry (`+₹...`, `-₹...`, or `₹...` for transfer). */
export function formatSignedLedgerAmount(type: TransactionType, amountPaise: number): string {
  const formatted = formatPaiseToInr(Math.abs(amountPaise));
  switch (type) {
    case 'credit':
      return `+${formatted}`;
    case 'debit':
      return `-${formatted}`;
    case 'transfer':
      return formatted;
    default: {
      const exhaustiveCheck: never = type;
      return exhaustiveCheck;
    }
  }
}

/** Formats an IST YYYY-MM-DD date as "DD MMM YYYY" (UTC-noon pinned). */
export function formatLedgerDateIst(isoDate: string): string {
  assertValidIsoDate(isoDate, 'transaction_date');
  const year = Number(isoDate.slice(0, 4));
  const month = Number(isoDate.slice(5, 7));
  const day = Number(isoDate.slice(8, 10));
  const pinned = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  return UTC_DATE_FORMATTER.format(pinned);
}

/** Formats a YYYY-MM billing month as "MMM YYYY" (e.g. "Dec 2026"). */
export function formatAllocationMonthLabel(billingMonth: string): string {
  assertValidYearMonth(billingMonth, 'billing_month');
  const year = Number(billingMonth.slice(0, 4));
  const month = Number(billingMonth.slice(5, 7));
  const pinned = new Date(Date.UTC(year, month - 1, 15, 12, 0, 0));
  return UTC_MONTH_FORMATTER.format(pinned);
}

/** Builds a lookup map of active user IDs to display names (never emails). */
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

/** Resolves a user ID to a privacy-safe display name, falling back gracefully. */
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

/** Formats a category or transfer primary subtitle for a ledger card. */
export function formatLedgerEntrySubtitle(
  item: Pick<LedgerItemDto, 'type' | 'category_name' | 'transfer_direction'>,
): string {
  if (item.type === 'transfer') {
    return formatTransferDirection(item.transfer_direction) ?? 'Internal Transfer';
  }
  return item.category_name?.trim() || formatTransactionType(item.type);
}

export type { LedgerCursor };
