import {
  ACCOUNTING_TIMEZONE,
  CategoryKindSchema,
  IsoDateSchema,
  type LedgerFilter,
  LedgerFilterSchema,
  PaymentModeSchema,
  TransactionTypeSchema,
  TransferDirectionSchema,
  UuidSchema,
  YearMonthSchema,
} from '@repo/shared';
import { z } from 'zod';
import { isVersionConflictError } from '@/lib/admin/transaction-mutations';
import {
  EMPTY_LEDGER_FILTER_DRAFT,
  type LedgerAllocationDto,
  type LedgerFilterDraft,
  type LedgerItemDto,
} from '@/lib/member/ledger';

export interface AdminLedgerFilterDraft extends LedgerFilterDraft {
  include_deleted: boolean;
}

export const EMPTY_ADMIN_LEDGER_FILTER_DRAFT: AdminLedgerFilterDraft = {
  ...EMPTY_LEDGER_FILTER_DRAFT,
  include_deleted: false,
};

export type AdminLedgerFilterParseResult =
  { ok: true; filter: LedgerFilter } | { ok: false; error: string };

export type TransactionRowState = 'active' | 'flagged' | 'deleted';

export interface DismissFlagErrorResult {
  isVersionConflict: boolean;
  message: string;
}

const IST_TIMESTAMP_FORMATTER = new Intl.DateTimeFormat('en-IN', {
  timeZone: ACCOUNTING_TIMEZONE,
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: true,
});

const JoinedCategorySchema = z.object({
  slug: z.string(),
  name: z.string(),
  kind: CategoryKindSchema,
});

const JoinedFlatSchema = z.object({
  flat_number: z.string().min(1),
});

const RawFlaggedAllocationSchema = z.object({
  id: UuidSchema,
  flat_id: UuidSchema,
  billing_month: YearMonthSchema,
  amount_paise: z.number().int().safe(),
  flat: z.union([JoinedFlatSchema, z.array(JoinedFlatSchema), z.null()]).optional(),
});

const RawFlaggedTransactionRowSchema = z.object({
  id: UuidSchema,
  client_request_id: UuidSchema,
  type: TransactionTypeSchema,
  transfer_direction: TransferDirectionSchema.nullable(),
  payment_mode: PaymentModeSchema.nullable(),
  amount_paise: z.number().int().safe(),
  category_id: UuidSchema.nullable(),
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
  category: z.union([JoinedCategorySchema, z.array(JoinedCategorySchema), z.null()]).optional(),
  maintenance_allocations: z.array(RawFlaggedAllocationSchema).optional(),
});

/**
 * Shared Supabase select projection for querying active flagged transactions
 * directly under caller RLS (ordered `flagged_at DESC`).
 */
export const FLAGGED_QUEUE_SELECT = [
  'id',
  'client_request_id',
  'type',
  'transfer_direction',
  'payment_mode',
  'amount_paise',
  'category_id',
  'description',
  'transaction_date',
  'receipt_storage_path',
  'ai_parse_log_id',
  'ai_parse_entry_index',
  'is_flagged',
  'flag_note',
  'flagged_by',
  'flagged_at',
  'deleted_at',
  'deleted_by',
  'delete_reason',
  'version',
  'created_by',
  'created_at',
  'updated_by',
  'updated_at',
  'category:categories(slug, name, kind)',
  'maintenance_allocations(id, flat_id, billing_month, amount_paise, flat:flats(flat_number))',
].join(', ');

/**
 * Serializes and validates Admin Ledger filter inputs via `@repo/shared` `LedgerFilterSchema`.
 * Supports all member filters plus Admin-only `include_deleted`.
 */
export function serializeAdminLedgerFilter(
  input: Partial<AdminLedgerFilterDraft>,
): AdminLedgerFilterParseResult {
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

  if (input.include_deleted === true) {
    candidate.include_deleted = true;
  }

  const parsed = LedgerFilterSchema.safeParse(candidate);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    return {
      ok: false,
      error: firstIssue?.message ?? 'Invalid filter values.',
    };
  }

  const sanitized: LedgerFilter = {};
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
  if (parsed.data.include_deleted === true) sanitized.include_deleted = true;

  return { ok: true, filter: sanitized };
}

/**
 * Counts how many active filter criteria are currently applied in Admin Ledger.
 */
export function countActiveAdminLedgerFilters(filter: LedgerFilter): number {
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
  if (filter.include_deleted) count += 1;
  return count;
}

/**
 * Resolves the primary visual row state for an Admin ledger transaction.
 * Soft-deleted takes precedence over flagged/active.
 */
export function getTransactionRowState(
  item: Pick<LedgerItemDto, 'deleted_at' | 'is_flagged'>,
): TransactionRowState {
  if (item.deleted_at) {
    return 'deleted';
  }
  if (item.is_flagged) {
    return 'flagged';
  }
  return 'active';
}

/**
 * Formats an ISO-8601 timestamp into IST ("DD MMM YYYY, HH:MM am/pm IST").
 */
export function formatIstTimestamp(isoTimestamp: string | null | undefined): string {
  if (!isoTimestamp) {
    return '—';
  }
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) {
    return '—';
  }
  return `${IST_TIMESTAMP_FORMATTER.format(date)} IST`;
}

/**
 * Normalizes PostgREST rows from `transactions` (with joined `categories` and
 * `maintenance_allocations` -> `flats`) into standard `LedgerItemDto[]`.
 */
export function parseFlaggedTransactions(raw: unknown): LedgerItemDto[] {
  const parsed = z.array(RawFlaggedTransactionRowSchema).safeParse(raw ?? []);
  if (!parsed.success) {
    throw new Error(`Invalid flagged queue payload: ${parsed.error.message}`);
  }

  return parsed.data.map((row) => {
    const categoryObj = Array.isArray(row.category)
      ? (row.category[0] ?? null)
      : (row.category ?? null);

    const allocations: LedgerAllocationDto[] = (row.maintenance_allocations ?? [])
      .map((alloc) => {
        const flatObj = Array.isArray(alloc.flat) ? (alloc.flat[0] ?? null) : (alloc.flat ?? null);
        return {
          id: alloc.id,
          flat_id: alloc.flat_id,
          flat_number: flatObj?.flat_number ?? '—',
          billing_month: alloc.billing_month,
          amount_paise: alloc.amount_paise,
        };
      })
      .sort((a, b) => a.billing_month.localeCompare(b.billing_month));

    return {
      id: row.id,
      client_request_id: row.client_request_id,
      type: row.type,
      transfer_direction: row.transfer_direction,
      payment_mode: row.payment_mode,
      amount_paise: row.amount_paise,
      category_id: row.category_id,
      category_slug: categoryObj?.slug ?? null,
      category_name: categoryObj?.name ?? null,
      category_kind: categoryObj?.kind ?? null,
      description: row.description,
      transaction_date: row.transaction_date,
      receipt_storage_path: row.receipt_storage_path,
      ai_parse_log_id: row.ai_parse_log_id,
      ai_parse_entry_index: row.ai_parse_entry_index,
      is_flagged: row.is_flagged,
      flag_note: row.flag_note,
      flagged_by: row.flagged_by,
      flagged_at: row.flagged_at,
      deleted_at: row.deleted_at ?? null,
      deleted_by: row.deleted_by ?? null,
      delete_reason: row.delete_reason ?? null,
      version: row.version,
      created_by: row.created_by,
      created_at: row.created_at,
      updated_by: row.updated_by,
      updated_at: row.updated_at,
      allocations,
    };
  });
}

/**
 * Classifies errors returned by `public.admin_dismiss_flag(...)`.
 * Explicitly recognizes Postgres `40001` optimistic concurrency version mismatch.
 */
export function parseAdminDismissFlagError(
  error: { code?: string | null; message?: string | null } | null | undefined,
): DismissFlagErrorResult {
  const rawMessage = error?.message?.trim() ?? '';

  if (isVersionConflictError(error)) {
    return {
      isVersionConflict: true,
      message:
        'This transaction was modified by another session since you opened it. Reload the latest ledger data and try again.',
    };
  }

  return {
    isVersionConflict: false,
    message: rawMessage || 'Could not dismiss the flag. Please try again.',
  };
}
