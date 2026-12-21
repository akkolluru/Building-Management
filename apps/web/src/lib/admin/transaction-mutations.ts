import {
  type FlatOpenDueDto,
  isValidIsoDate,
  type MaintenanceAllocationInput,
  type PaymentMode,
  SYSTEM_CATEGORY_SLUGS,
  type TransactionType,
  type TransferDirection,
} from '@repo/shared';
import {
  type AdminLedgerSettings,
  type ClosedMonthWarning,
  getClosedMonthWarning,
  type ManualEntryDraft,
  parseManualAmountInr,
} from '@/lib/admin/manual-entry';
import type { LedgerCategoryOption, LedgerItemDto } from '@/lib/member/ledger';

export const VERSION_CONFLICT_MESSAGE =
  'This transaction was updated by someone else — Reload latest.';

export const MAINTENANCE_REFUND_EDIT_LOCK_MESSAGE =
  'Refund transactions cannot be edited; soft-delete and issue a new refund instead.';

export interface RpcErrorLike {
  code?: string | null | undefined;
  message?: string | null | undefined;
}

export interface RpcClientLike {
  rpc: (
    fn: string,
    params?: Record<string, unknown>,
  ) => PromiseLike<{ data: unknown; error: RpcErrorLike | null }>;
}

export interface TransactionMutationErrorResult {
  isVersionConflict: boolean;
  message: string;
}

export type TransactionMutationResult<T = unknown> =
  { ok: true; data: T } | { ok: false; isVersionConflict: boolean; message: string };

export interface EditTransactionDraft extends ManualEntryDraft {
  reason: string;
}

export interface EditTransactionFieldsPayload {
  type: TransactionType;
  transfer_direction: TransferDirection | null;
  payment_mode: PaymentMode | null;
  amount_paise: number;
  category_id: string | null;
  description?: string | undefined;
  transaction_date: string;
}

export interface EditTransactionFieldErrors {
  amount_inr?: string | undefined;
  category_id?: string | undefined;
  transaction_date?: string | undefined;
  description?: string | undefined;
  allocations?: string | undefined;
  reason?: string | undefined;
  form?: string | undefined;
}

export type BuildEditTransactionPayloadResult =
  | {
      ok: true;
      fields: EditTransactionFieldsPayload;
      allocations: MaintenanceAllocationInput[];
      reason: string;
      amountPaise: number;
      isHighAmount: boolean;
    }
  | {
      ok: false;
      fieldErrors: EditTransactionFieldErrors;
      firstErrorField: keyof EditTransactionFieldErrors;
      message: string;
    };

/**
 * Unified optimistic concurrency conflict detector for all ledger mutation RPCs.
 * Matches PostgreSQL SQLSTATE `40001` or a `"Version mismatch"` error message.
 */
export function isVersionConflictError(error: RpcErrorLike | null | undefined): boolean {
  if (!error) {
    return false;
  }
  const code = error.code?.trim() ?? '';
  const message = error.message?.trim() ?? '';
  return code === '40001' || /version mismatch/i.test(message);
}

/**
 * Classifies an RPC error from any audited transaction mutation into a consistent
 * user-facing message and `isVersionConflict` flag.
 */
export function parseTransactionMutationError(
  error: RpcErrorLike | null | undefined,
  fallbackMessage: string,
): TransactionMutationErrorResult {
  if (isVersionConflictError(error)) {
    return {
      isVersionConflict: true,
      message: VERSION_CONFLICT_MESSAGE,
    };
  }

  const rawMessage = error?.message?.trim() ?? '';
  return {
    isVersionConflict: false,
    message: rawMessage || fallbackMessage,
  };
}

/**
 * Returns true if the transaction is a `maintenance_refund` row, which is locked from editing.
 */
export function isMaintenanceRefundTransaction(
  transaction: Pick<LedgerItemDto, 'category_slug'> | null | undefined,
): boolean {
  return transaction?.category_slug === SYSTEM_CATEGORY_SLUGS.MAINTENANCE_REFUND;
}

/**
 * Computes deduplicated closed-month warnings for one or more transaction dates
 * (e.g. both original and new `transaction_date` during an Edit, or a single date during Soft-Delete/Restore).
 */
export function getMutationClosedMonthWarnings(
  dates: readonly (string | null | undefined)[],
  currentIstMonth: string,
): ClosedMonthWarning[] {
  const byMonth = new Map<string, ClosedMonthWarning>();

  for (const rawDate of dates) {
    if (!rawDate) {
      continue;
    }
    const warning = getClosedMonthWarning(rawDate, currentIstMonth);
    if (warning && !byMonth.has(warning.monthYm)) {
      byMonth.set(warning.monthYm, warning);
    }
  }

  return Array.from(byMonth.values()).sort((a, b) => a.monthYm.localeCompare(b.monthYm));
}

/**
 * Convenience wrapper for Edit Transaction: warns if either the original or edited
 * `transaction_date` falls in a prior IST month (`< currentIstMonth`).
 */
export function getEditClosedMonthWarnings(
  originalTransactionDate: string,
  nextTransactionDate: string,
  currentIstMonth: string,
): ClosedMonthWarning[] {
  return getMutationClosedMonthWarnings(
    [originalTransactionDate, nextTransactionDate],
    currentIstMonth,
  );
}

/**
 * Filters categories for editing a Credit/Debit transaction:
 * - Matches `kind === type`
 * - Always excludes `maintenance_refund` (cannot convert to refund)
 * - Includes all active categories PLUS the transaction's own current category
 *   even if it has been retired (`is_active === false`), while hiding all other inactive categories.
 */
export function filterSelectableEditCategories(
  categories: readonly LedgerCategoryOption[],
  type: 'credit' | 'debit',
  currentCategoryId: string | null,
): LedgerCategoryOption[] {
  return categories.filter((category) => {
    if (category.kind !== type) {
      return false;
    }
    if (category.slug === SYSTEM_CATEGORY_SLUGS.MAINTENANCE_REFUND) {
      return false;
    }
    if (category.is_active) {
      return true;
    }
    return currentCategoryId !== null && category.id === currentCategoryId;
  });
}

/**
 * Credits back an edited transaction's own existing positive maintenance allocations
 * into `get_flat_open_dues` results for the matching flat, so the Admin can edit or re-split
 * amounts without hitting false over-allocation errors in the UI.
 */
export function creditBackTransactionAllocationsToOpenDues(
  openDues: readonly FlatOpenDueDto[],
  existingAllocations: readonly Pick<
    MaintenanceAllocationInput,
    'flat_id' | 'billing_month' | 'amount_paise'
  >[],
  selectedFlatId: string,
): FlatOpenDueDto[] {
  if (!selectedFlatId || existingAllocations.length === 0 || openDues.length === 0) {
    return [...openDues];
  }

  const creditByMonth = new Map<string, number>();
  for (const alloc of existingAllocations) {
    if (alloc.flat_id !== selectedFlatId || alloc.amount_paise <= 0) {
      continue;
    }
    creditByMonth.set(
      alloc.billing_month,
      (creditByMonth.get(alloc.billing_month) ?? 0) + alloc.amount_paise,
    );
  }

  if (creditByMonth.size === 0) {
    return [...openDues];
  }

  return openDues.map((due) => {
    const creditBack = creditByMonth.get(due.billing_month) ?? 0;
    if (creditBack <= 0) {
      return due;
    }

    const adjustedNetPaid = due.net_paid_paise - creditBack;
    const adjustedPending = due.is_exempt
      ? 0
      : Math.min(due.due_paise, Math.max(0, due.due_paise - adjustedNetPaid));

    return {
      ...due,
      net_paid_paise: adjustedNetPaid,
      pending_paise: adjustedPending,
    };
  });
}

export interface BuildEditTransactionPayloadInput {
  transaction: Pick<LedgerItemDto, 'category_id' | 'category_slug' | 'deleted_at'>;
  draft: EditTransactionDraft;
  categories: readonly LedgerCategoryOption[];
  settings: AdminLedgerSettings;
  todayIst: string;
  allocations: readonly MaintenanceAllocationInput[];
  allocationError: string | null;
  isLoadingAllocations: boolean;
}

/**
 * Validates an Edit Transaction draft and builds `p_fields`, `p_allocations`, and `p_reason`
 * for `public.admin_edit_transaction(...)`.
 */
export function buildEditTransactionPayload(
  input: BuildEditTransactionPayloadInput,
): BuildEditTransactionPayloadResult {
  const { transaction, draft, categories, settings, todayIst } = input;
  const fieldErrors: EditTransactionFieldErrors = {};

  if (transaction.deleted_at !== null && transaction.deleted_at !== undefined) {
    return {
      ok: false,
      fieldErrors: {
        form: 'Soft-deleted transactions cannot be edited. Restore the transaction first.',
      },
      firstErrorField: 'form',
      message: 'Soft-deleted transactions cannot be edited. Restore the transaction first.',
    };
  }

  if (isMaintenanceRefundTransaction(transaction)) {
    return {
      ok: false,
      fieldErrors: { form: MAINTENANCE_REFUND_EDIT_LOCK_MESSAGE },
      firstErrorField: 'form',
      message: MAINTENANCE_REFUND_EDIT_LOCK_MESSAGE,
    };
  }

  // 1. Amount
  const amountResult = parseManualAmountInr(draft.amount_inr);
  if (!amountResult.ok) {
    fieldErrors.amount_inr = amountResult.error;
  }

  // 2. Date bounds: opening_balance_date <= transaction_date <= todayIst
  const trimmedDate = draft.transaction_date.trim();
  if (!isValidIsoDate(trimmedDate)) {
    fieldErrors.transaction_date = 'Select a valid transaction date (YYYY-MM-DD).';
  } else if (trimmedDate < settings.opening_balance_date) {
    fieldErrors.transaction_date = `Date cannot precede opening balance date (${settings.opening_balance_date}).`;
  } else if (trimmedDate > todayIst) {
    fieldErrors.transaction_date = `Date cannot be in the future (today IST is ${todayIst}).`;
  }

  // 3. Description (optional, trimmed <= 500)
  const trimmedDescription = draft.description.trim();
  if (trimmedDescription.length > 500) {
    fieldErrors.description = 'Description must be 500 characters or fewer.';
  }

  // 4. Category (allows retaining current retired category, rejects other inactive or maintenance_refund)
  let selectedCategory: LedgerCategoryOption | null = null;
  if (draft.type !== 'transfer') {
    const selectable = filterSelectableEditCategories(
      categories,
      draft.type,
      transaction.category_id,
    );
    selectedCategory = selectable.find((cat) => cat.id === draft.category_id) ?? null;
    if (!selectedCategory) {
      fieldErrors.category_id =
        'Select an active category (or keep the existing retired category) for this transaction.';
    }
  }

  const isMaintenanceCredit =
    draft.type === 'credit' && selectedCategory?.slug === SYSTEM_CATEGORY_SLUGS.MONTHLY_MAINTENANCE;

  let finalAllocations: MaintenanceAllocationInput[] = [];
  if (isMaintenanceCredit) {
    if (input.isLoadingAllocations) {
      fieldErrors.allocations = 'Waiting for flat open dues to finish loading.';
    } else if (input.allocationError) {
      fieldErrors.allocations = input.allocationError;
    } else if (input.allocations.length === 0) {
      fieldErrors.allocations =
        'Select a flat with open maintenance dues to allocate this payment.';
    } else if (amountResult.ok) {
      const allocSum = input.allocations.reduce((sum, row) => sum + row.amount_paise, 0);
      if (allocSum !== amountResult.amountPaise) {
        fieldErrors.allocations =
          'Allocated maintenance total does not match the entered transaction amount.';
      } else {
        finalAllocations = input.allocations.map((row) => ({
          flat_id: row.flat_id,
          billing_month: row.billing_month,
          amount_paise: row.amount_paise,
        }));
      }
    }
  }

  // 5. Mandatory audit reason
  const trimmedReason = draft.reason.trim();
  if (trimmedReason.length === 0) {
    fieldErrors.reason = 'Please enter a mandatory audit reason for this edit.';
  } else if (trimmedReason.length > 500) {
    fieldErrors.reason = 'Audit reason must be 500 characters or fewer.';
  }

  const errorKeys = Object.keys(fieldErrors) as Array<keyof EditTransactionFieldErrors>;
  if (errorKeys.length > 0 || !amountResult.ok) {
    const firstErrorField = errorKeys[0] ?? 'amount_inr';
    const message =
      fieldErrors[firstErrorField] ?? 'Please fix the highlighted fields before saving.';
    return {
      ok: false,
      fieldErrors,
      firstErrorField,
      message,
    };
  }

  const amountPaise = amountResult.amountPaise;
  const fields: EditTransactionFieldsPayload =
    draft.type === 'transfer'
      ? {
          type: 'transfer',
          transfer_direction: draft.transfer_direction,
          payment_mode: null,
          amount_paise: amountPaise,
          category_id: null,
          ...(trimmedDescription.length > 0 ? { description: trimmedDescription } : {}),
          transaction_date: trimmedDate,
        }
      : {
          type: draft.type,
          transfer_direction: null,
          payment_mode: draft.payment_mode,
          amount_paise: amountPaise,
          category_id: selectedCategory!.id,
          ...(trimmedDescription.length > 0 ? { description: trimmedDescription } : {}),
          transaction_date: trimmedDate,
        };

  return {
    ok: true,
    fields,
    allocations: finalAllocations,
    reason: trimmedReason,
    amountPaise,
    isHighAmount: amountPaise >= settings.high_amount_warning_paise,
  };
}

export interface AdminEditTransactionParams {
  transactionId: string;
  fields: EditTransactionFieldsPayload;
  allocations: MaintenanceAllocationInput[];
  reason: string;
  expectedVersion: number;
}

export async function adminEditTransaction(
  supabase: RpcClientLike,
  params: AdminEditTransactionParams,
): Promise<TransactionMutationResult> {
  const { data, error } = await supabase.rpc('admin_edit_transaction', {
    p_transaction_id: params.transactionId,
    p_fields: params.fields,
    p_allocations: params.allocations,
    p_reason: params.reason,
    p_expected_version: params.expectedVersion,
  });

  if (error) {
    const parsed = parseTransactionMutationError(
      error,
      'Could not save changes to this transaction. Please try again.',
    );
    return { ok: false, ...parsed };
  }

  return { ok: true, data };
}

export interface AdminSoftDeleteTransactionParams {
  transactionId: string;
  reason: string;
  expectedVersion: number;
}

export async function adminSoftDeleteTransaction(
  supabase: RpcClientLike,
  params: AdminSoftDeleteTransactionParams,
): Promise<TransactionMutationResult> {
  const { data, error } = await supabase.rpc('admin_soft_delete_transaction', {
    p_transaction_id: params.transactionId,
    p_reason: params.reason,
    p_expected_version: params.expectedVersion,
  });

  if (error) {
    const parsed = parseTransactionMutationError(
      error,
      'Could not soft-delete this transaction. Please try again.',
    );
    return { ok: false, ...parsed };
  }

  return { ok: true, data };
}

export interface AdminRestoreTransactionParams {
  transactionId: string;
  reason: string;
  expectedVersion: number;
}

export async function adminRestoreTransaction(
  supabase: RpcClientLike,
  params: AdminRestoreTransactionParams,
): Promise<TransactionMutationResult> {
  const { data, error } = await supabase.rpc('admin_restore_transaction', {
    p_transaction_id: params.transactionId,
    p_reason: params.reason,
    p_expected_version: params.expectedVersion,
  });

  if (error) {
    const parsed = parseTransactionMutationError(
      error,
      'Could not restore this transaction. Please try again.',
    );
    return { ok: false, ...parsed };
  }

  return { ok: true, data };
}

export interface FlagTransactionParams {
  transactionId: string;
  flagNote: string;
  expectedVersion: number;
}

export async function flagTransaction(
  supabase: RpcClientLike,
  params: FlagTransactionParams,
): Promise<TransactionMutationResult> {
  const { data, error } = await supabase.rpc('flag_transaction', {
    p_transaction_id: params.transactionId,
    p_flag_note: params.flagNote,
    p_expected_version: params.expectedVersion,
  });

  if (error) {
    const parsed = parseTransactionMutationError(
      error,
      'Could not flag this transaction. Please try again.',
    );
    return { ok: false, ...parsed };
  }

  return { ok: true, data };
}
