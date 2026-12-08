import {
  type FlatOpenDueDto,
  isValidIsoDate,
  isValidYearMonth,
  type MaintenanceAllocationInput,
  MoneyValidationError,
  type PaymentMode,
  parseInrStringToPaise,
  SYSTEM_CATEGORY_SLUGS,
  type TransactionType,
  type TransferDirection,
  UuidSchema,
  YearMonthSchema,
} from '@repo/shared';
import { z } from 'zod';
import { isStorageObjectNotFoundError } from '@/lib/admin/receipt-upload';
import { formatAllocationMonthLabel, type LedgerCategoryOption } from '@/lib/member/ledger';

export interface AdminLedgerSettings {
  opening_balance_date: string;
  billing_start_month: string;
  high_amount_warning_paise: number;
}

export interface ManualEntryDraft {
  type: TransactionType;
  transfer_direction: TransferDirection;
  payment_mode: PaymentMode;
  category_id: string;
  amount_inr: string;
  description: string;
  transaction_date: string;
}

export interface CreateTransactionFieldsPayload {
  type: TransactionType;
  transfer_direction: TransferDirection | null;
  payment_mode: PaymentMode | null;
  amount_paise: number;
  category_id: string | null;
  description: string | null;
  transaction_date: string;
  receipt_storage_path: string | null;
}

export interface ClosedMonthWarning {
  monthYm: string;
  monthLabel: string;
  message: string;
}

export interface ManualEntryFieldErrors {
  amount_inr?: string | undefined;
  category_id?: string | undefined;
  transaction_date?: string | undefined;
  description?: string | undefined;
  allocations?: string | undefined;
}

export type BuildCreateTransactionPayloadResult =
  | {
      ok: true;
      fields: CreateTransactionFieldsPayload;
      allocations: MaintenanceAllocationInput[];
      amountPaise: number;
      isHighAmount: boolean;
    }
  | {
      ok: false;
      fieldErrors: ManualEntryFieldErrors;
      firstErrorField: keyof ManualEntryFieldErrors;
      message: string;
    };

export interface CreateTransactionErrorResult {
  isStorageObjectNotFound: boolean;
  message: string;
}

export interface AttachReceiptErrorResult {
  isVersionConflict: boolean;
  isStorageObjectNotFound: boolean;
  message: string;
}

const FlatOpenDueSchema = z.object({
  flat_id: UuidSchema,
  billing_month: YearMonthSchema,
  due_paise: z.number().int().safe().nonnegative(),
  net_paid_paise: z.number().int().safe(),
  pending_paise: z.number().int().safe().nonnegative(),
  is_vacant: z.boolean(),
  is_exempt: z.boolean(),
});

/**
 * Validates and parses the JSONB array returned by `public.get_flat_open_dues(p_flat_id)`.
 */
export function parseFlatOpenDues(raw: unknown): FlatOpenDueDto[] {
  const parsed = z.array(FlatOpenDueSchema).safeParse(raw ?? []);
  if (!parsed.success) {
    throw new Error(`Invalid get_flat_open_dues() payload: ${parsed.error.message}`);
  }
  return parsed.data;
}

/**
 * Filters categories for manual Credit/Debit creation:
 * active categories matching `type`, strictly excluding `maintenance_refund`.
 */
export function filterSelectableManualCategories(
  categories: readonly LedgerCategoryOption[],
  type: 'credit' | 'debit',
): LedgerCategoryOption[] {
  return categories.filter(
    (category) =>
      category.kind === type &&
      category.is_active &&
      category.slug !== SYSTEM_CATEGORY_SLUGS.MAINTENANCE_REFUND,
  );
}

/**
 * Returns a prominent closed-month warning when `transactionDate` falls in any IST month
 * strictly prior to `currentIstMonth` (`transaction_date.slice(0, 7) < currentIstMonth`).
 */
export function getClosedMonthWarning(
  transactionDate: string,
  currentIstMonth: string,
): ClosedMonthWarning | null {
  const trimmed = transactionDate.trim();
  if (!isValidIsoDate(trimmed) || !isValidYearMonth(currentIstMonth)) {
    return null;
  }

  const monthYm = trimmed.slice(0, 7);
  if (monthYm >= currentIstMonth) {
    return null;
  }

  const monthLabel = formatAllocationMonthLabel(monthYm);
  return {
    monthYm,
    monthLabel,
    message: `Affects prior month ${monthLabel} and changes its closing balance vs. previously shared PDFs.`,
  };
}

/**
 * Parses an exact INR decimal string into integer paise without floating-point math.
 */
export function parseManualAmountInr(
  rawAmount: string,
): { ok: true; amountPaise: number } | { ok: false; error: string } {
  const trimmed = rawAmount.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'Enter an amount in rupees (e.g. 1500 or 1250.50).' };
  }

  try {
    const amountPaise = parseInrStringToPaise(trimmed);
    return { ok: true, amountPaise };
  } catch (err) {
    if (err instanceof MoneyValidationError) {
      if (err.code === 'AMOUNT_OUT_OF_RANGE') {
        return {
          ok: false,
          error: 'Amount must be greater than ₹0 and at most ₹1,00,00,000.',
        };
      }
      return {
        ok: false,
        error: 'Enter a valid positive amount with up to 2 decimal places (e.g. 2500 or 2500.50).',
      };
    }
    return { ok: false, error: 'Invalid amount.' };
  }
}

export interface BuildCreateTransactionPayloadInput {
  draft: ManualEntryDraft;
  categories: readonly LedgerCategoryOption[];
  settings: AdminLedgerSettings;
  todayIst: string;
  receiptStoragePath: string | null;
  allocations: readonly MaintenanceAllocationInput[];
  allocationError: string | null;
  isLoadingAllocations: boolean;
}

/**
 * Validates a manual entry draft and builds the exact `p_fields` and `p_allocations`
 * payload expected by `public.create_transaction(...)`.
 */
export function buildCreateTransactionPayload(
  input: BuildCreateTransactionPayloadInput,
): BuildCreateTransactionPayloadResult {
  const { draft, categories, settings, todayIst, receiptStoragePath } = input;
  const fieldErrors: ManualEntryFieldErrors = {};

  // 1. Amount (strict decimal string -> integer paise)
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

  // 4. Category & Maintenance Allocations (for credit/debit)
  let selectedCategory: LedgerCategoryOption | null = null;
  if (draft.type !== 'transfer') {
    const selectable = filterSelectableManualCategories(categories, draft.type);
    selectedCategory = selectable.find((cat) => cat.id === draft.category_id) ?? null;
    if (!selectedCategory) {
      fieldErrors.category_id = 'Select an active category for this transaction.';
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

  const errorKeys = Object.keys(fieldErrors) as Array<keyof ManualEntryFieldErrors>;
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
  const fields: CreateTransactionFieldsPayload =
    draft.type === 'transfer'
      ? {
          type: 'transfer',
          transfer_direction: draft.transfer_direction,
          payment_mode: null,
          amount_paise: amountPaise,
          category_id: null,
          description: trimmedDescription.length > 0 ? trimmedDescription : null,
          transaction_date: trimmedDate,
          receipt_storage_path: receiptStoragePath,
        }
      : {
          type: draft.type,
          transfer_direction: null,
          payment_mode: draft.payment_mode,
          amount_paise: amountPaise,
          category_id: selectedCategory!.id,
          description: trimmedDescription.length > 0 ? trimmedDescription : null,
          transaction_date: trimmedDate,
          receipt_storage_path: receiptStoragePath,
        };

  return {
    ok: true,
    fields,
    allocations: finalAllocations,
    amountPaise,
    isHighAmount: amountPaise >= settings.high_amount_warning_paise,
  };
}

/**
 * Classifies errors returned by `public.create_transaction(...)`.
 */
export function parseCreateTransactionError(
  error: { code?: string | null; message?: string | null } | null | undefined,
): CreateTransactionErrorResult {
  const rawMessage = error?.message?.trim() ?? '';
  if (isStorageObjectNotFoundError(error)) {
    return {
      isStorageObjectNotFound: true,
      message: 'Uploaded receipt was not found in storage. Retrying upload...',
    };
  }

  return {
    isStorageObjectNotFound: false,
    message: rawMessage || 'Could not save the transaction. Please try again.',
  };
}

/**
 * Classifies errors returned by `public.attach_transaction_receipt(...)`.
 * Explicitly recognizes Postgres `40001` version conflict and `STORAGE_OBJECT_NOT_FOUND`.
 */
export function parseAttachReceiptError(
  error: { code?: string | null; message?: string | null } | null | undefined,
): AttachReceiptErrorResult {
  const code = error?.code?.trim() ?? '';
  const rawMessage = error?.message?.trim() ?? '';

  if (code === '40001' || /version mismatch/i.test(rawMessage)) {
    return {
      isVersionConflict: true,
      isStorageObjectNotFound: false,
      message:
        'This transaction was modified by another session since you opened it. Reload the latest ledger data and try again.',
    };
  }

  if (isStorageObjectNotFoundError(error)) {
    return {
      isVersionConflict: false,
      isStorageObjectNotFound: true,
      message: 'Uploaded receipt was not found in storage. Retrying upload...',
    };
  }

  return {
    isVersionConflict: false,
    isStorageObjectNotFound: false,
    message: rawMessage || 'Could not attach the receipt photo. Please try again.',
  };
}
