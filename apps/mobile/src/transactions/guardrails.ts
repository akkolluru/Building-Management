import {
  addDaysIsoDate,
  addMonthsYm,
  assertValidIsoDate,
  assertValidYearMonth,
  CalculatorError,
  type CategoryKind,
  type CategoryRow,
  compareIsoDate,
  DEFAULT_HIGH_AMOUNT_WARNING_PAISE,
  type FlatOpenDueDto,
  formatPaiseToInr,
  isValidIsoDate,
  isWithinTreasurerBackdatingWindow,
  type MaintenanceAllocationInput,
  MAX_ADVANCE_MONTHS,
  MAX_AMOUNT_PAISE,
  MoneyValidationError,
  monthStartDate,
  parseInrStringToPaise,
  type PaymentMode,
  type SkippedArrearWarning,
  splitMaintenanceAllocations,
  SYSTEM_CATEGORY_SLUGS,
  type TransactionType,
  type TransferDirection,
  TREASURER_GRACE_DAYS,
  type UserRole,
} from '@repo/shared';
import { formatYearMonthLabel, type LedgerItemDto } from '../data/rpc-parsers.js';

export const NEAR_DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const DEACTIVATED_CATEGORY_WARNING_LABEL = 'Tap to choose' as const;

export type AmountValidationResult =
  | { ok: true; paise: number }
  | {
      ok: false;
      code: 'EMPTY' | 'INVALID_MONEY_FORMAT' | 'AMOUNT_OUT_OF_RANGE';
      message: string;
    };

/**
 * Validates a user-entered INR decimal string into integer paise via `@repo/shared`
 * `parseInrStringToPaise`. Rejects >2 decimal places, `<= 0`, or `> MAX_AMOUNT_PAISE`.
 */
export function validateInrAmountInput(rawInput: string): AmountValidationResult {
  const trimmed = rawInput.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      code: 'EMPTY',
      message: 'Please enter an amount in rupees.',
    };
  }

  try {
    const paise = parseInrStringToPaise(trimmed);
    return { ok: true, paise };
  } catch (error) {
    if (error instanceof MoneyValidationError) {
      if (error.code === 'AMOUNT_OUT_OF_RANGE') {
        return {
          ok: false,
          code: 'AMOUNT_OUT_OF_RANGE',
          message: `Amount must be greater than ₹0 and at most ${formatPaiseToInr(MAX_AMOUNT_PAISE)}.`,
        };
      }
      return {
        ok: false,
        code: 'INVALID_MONEY_FORMAT',
        message: 'Enter a valid rupee amount with at most 2 decimal places (e.g. 2500 or 2500.50).',
      };
    }
    return {
      ok: false,
      code: 'INVALID_MONEY_FORMAT',
      message: 'Enter a valid rupee amount.',
    };
  }
}

export interface AllowedTransactionDateBounds {
  minDate: string;
  maxDate: string;
  isGraceWindowActive: boolean;
}

/**
 * Computes the allowed IST calendar date bounds for creating a transaction:
 * - Admin: `[openingBalanceDate, todayIst]`
 * - Treasurer: `current_ist_month` + days 1..7 grace into `previous_ist_month`,
 *   clamped to `[openingBalanceDate, todayIst]`.
 */
export function getAllowedTransactionDateBounds(
  role: UserRole,
  todayIst: string,
  openingBalanceDate: string,
): AllowedTransactionDateBounds {
  assertValidIsoDate(todayIst, 'todayIst');
  assertValidIsoDate(openingBalanceDate, 'openingBalanceDate');

  const maxDate = todayIst;

  if (role === 'admin') {
    const minDate =
      compareIsoDate(openingBalanceDate, maxDate) > 0 ? maxDate : openingBalanceDate;
    return {
      minDate,
      maxDate,
      isGraceWindowActive: false,
    };
  }

  const dayOfMonth = Number(todayIst.slice(8, 10));
  const todayYm = todayIst.slice(0, 7);
  const isGraceWindowActive = dayOfMonth <= TREASURER_GRACE_DAYS;
  const earliestAllowedYm = isGraceWindowActive ? addMonthsYm(todayYm, -1) : todayYm;
  const roleFloorDate = monthStartDate(earliestAllowedYm);
  const rawMinDate =
    compareIsoDate(roleFloorDate, openingBalanceDate) > 0 ? roleFloorDate : openingBalanceDate;
  const minDate = compareIsoDate(rawMinDate, maxDate) > 0 ? maxDate : rawMinDate;

  return {
    minDate,
    maxDate,
    isGraceWindowActive,
  };
}

export type DateGuardrailValidationResult =
  | { ok: true }
  | { ok: false; message: string };

/**
 * Validates a transaction date against role-specific IST backdating bounds.
 */
export function validateTransactionDateForRole(
  txDate: string,
  role: UserRole,
  todayIst: string,
  openingBalanceDate: string,
): DateGuardrailValidationResult {
  if (!isValidIsoDate(txDate)) {
    return { ok: false, message: 'Please select a valid date (YYYY-MM-DD).' };
  }
  assertValidIsoDate(todayIst, 'todayIst');
  assertValidIsoDate(openingBalanceDate, 'openingBalanceDate');

  if (compareIsoDate(txDate, todayIst) > 0) {
    return { ok: false, message: 'Transaction date cannot be in the future.' };
  }
  if (compareIsoDate(txDate, openingBalanceDate) < 0) {
    return {
      ok: false,
      message: `Transaction date cannot be earlier than society opening date (${openingBalanceDate}).`,
    };
  }

  if (role === 'admin') {
    return { ok: true };
  }

  if (!isWithinTreasurerBackdatingWindow(txDate, todayIst, openingBalanceDate)) {
    const dayOfMonth = Number(todayIst.slice(8, 10));
    if (dayOfMonth <= TREASURER_GRACE_DAYS) {
      return {
        ok: false,
        message: 'Treasurers can only record entries for the current month or previous month during days 1–7.',
      };
    }
    return {
      ok: false,
      message: 'After the 7th of the month, Treasurers can only record entries for the current month.',
    };
  }

  return { ok: true };
}

/**
 * Steps a YYYY-MM-DD date by `deltaDays`, strictly clamped within `bounds`.
 */
export function stepTransactionDate(
  currentDate: string,
  deltaDays: number,
  bounds: AllowedTransactionDateBounds,
): string {
  assertValidIsoDate(currentDate, 'currentDate');
  const candidate = addDaysIsoDate(currentDate, deltaDays);
  if (compareIsoDate(candidate, bounds.minDate) < 0) {
    return bounds.minDate;
  }
  if (compareIsoDate(candidate, bounds.maxDate) > 0) {
    return bounds.maxDate;
  }
  return candidate;
}

export interface HighAmountGuardrailResult {
  triggered: boolean;
  thresholdPaise: number;
  message: string | null;
}

/**
 * Detects whether an amount meets or exceeds the configured high-amount warning threshold
 * (defaults to `DEFAULT_HIGH_AMOUNT_WARNING_PAISE` = ₹25,000).
 */
export function evaluateHighAmountGuardrail(
  amountPaise: number,
  highAmountWarningPaise?: number | null,
): HighAmountGuardrailResult {
  const threshold =
    highAmountWarningPaise !== undefined && highAmountWarningPaise !== null
      ? highAmountWarningPaise
      : DEFAULT_HIGH_AMOUNT_WARNING_PAISE;

  if (threshold > 0 && amountPaise >= threshold) {
    return {
      triggered: true,
      thresholdPaise: threshold,
      message: `High amount check: ${formatPaiseToInr(amountPaise)} is at or above the ${formatPaiseToInr(threshold)} confirmation limit. Please double-check the digits before saving.`,
    };
  }

  return {
    triggered: false,
    thresholdPaise: threshold,
    message: null,
  };
}

export interface NearDuplicateCandidate {
  amount_paise: number;
  type: TransactionType;
  payment_mode: PaymentMode | null;
  transaction_date: string;
}

export interface NearDuplicateGuardrailResult {
  isDuplicate: boolean;
  match: LedgerItemDto | null;
  message: string | null;
}

/**
 * Checks whether an active transaction with identical `(amount_paise, type, payment_mode, transaction_date)`
 * was already created within the last 24 hours.
 */
export function findNearDuplicateTransaction(
  candidate: NearDuplicateCandidate,
  recentItems: readonly LedgerItemDto[],
  nowIso: string = new Date().toISOString(),
): NearDuplicateGuardrailResult {
  const nowMs = Date.parse(nowIso);
  if (Number.isNaN(nowMs)) {
    return { isDuplicate: false, match: null, message: null };
  }

  for (const item of recentItems) {
    if (item.deleted_at !== null && item.deleted_at !== undefined) {
      continue;
    }
    if (
      item.amount_paise !== candidate.amount_paise ||
      item.type !== candidate.type ||
      item.payment_mode !== candidate.payment_mode ||
      item.transaction_date !== candidate.transaction_date
    ) {
      continue;
    }

    const createdMs = Date.parse(item.created_at);
    if (Number.isNaN(createdMs)) {
      continue;
    }

    const ageMs = nowMs - createdMs;
    if (ageMs >= -60_000 && ageMs <= NEAR_DUPLICATE_WINDOW_MS) {
      return {
        isDuplicate: true,
        match: item,
        message: `Possible duplicate: a matching ${formatPaiseToInr(item.amount_paise)} entry ("${item.description}") for ${item.transaction_date} was already recorded in the last 24 hours.`,
      };
    }
  }

  return { isDuplicate: false, match: null, message: null };
}

export interface MaintenanceAllocationPreviewInput {
  flatNumber: string;
  amountPaise: number;
  openDues: readonly FlatOpenDueDto[];
  currentIstMonth: string;
  selectedMonths?: readonly string[] | undefined;
}

export type MaintenanceAllocationPreviewResult =
  | {
      ok: true;
      allocations: MaintenanceAllocationInput[];
      summaryText: string;
      skippedArrearsWarning: SkippedArrearWarning[];
      skippedArrearsHints: string[];
    }
  | {
      ok: false;
      code:
        | 'ALLOCATION_HORIZON_EXCEEDED'
        | 'ADVANCE_HORIZON_EXCEEDED'
        | 'SPOKEN_MONTH_OUT_OF_RANGE'
        | 'INVALID_ALLOCATION_AMOUNT'
        | 'NO_OPEN_DUES';
      errorMessage: string;
    };

/** Formats allocations into a senior-friendly single-line summary (e.g. `"Flat 101 · Dec 2026 (₹2,500)"`). */
export function formatAllocationSummary(
  flatNumber: string,
  allocations: readonly MaintenanceAllocationInput[],
): string {
  const parts = allocations.map(
    (alloc) => `${formatYearMonthLabel(alloc.billing_month)} (${formatPaiseToInr(alloc.amount_paise)})`,
  );
  return `Flat ${flatNumber} · ${parts.join(' + ')}`;
}

/** Formats skipped-arrears warnings into calm non-blocking amber hints. */
export function formatSkippedArrearsHints(
  flatNumber: string,
  warnings: readonly SkippedArrearWarning[],
): string[] {
  return warnings.map(
    (w) =>
      `Note: Flat ${flatNumber} still has ${formatPaiseToInr(w.pending_paise)} unpaid for ${formatYearMonthLabel(w.billing_month)}`,
  );
}

/**
 * Wraps `@repo/shared` `splitMaintenanceAllocations` to produce:
 * - Clean default summary text
 * - Blocking error on 12-month advance horizon overflow or exempt flat
 * - Calm non-blocking amber hints when explicit month selection skips older unpaid arrears
 */
export function computeMaintenanceAllocationPreview(
  input: MaintenanceAllocationPreviewInput,
): MaintenanceAllocationPreviewResult {
  assertValidYearMonth(input.currentIstMonth, 'currentIstMonth');

  if (input.openDues.length === 0) {
    return {
      ok: false,
      code: 'NO_OPEN_DUES',
      errorMessage: `No open maintenance dues found for Flat ${input.flatNumber}.`,
    };
  }

  try {
    const split = splitMaintenanceAllocations({
      amountPaise: input.amountPaise,
      openDues: input.openDues,
      currentIstMonth: input.currentIstMonth,
      ...(input.selectedMonths !== undefined && input.selectedMonths.length > 0
        ? { spokenMonths: input.selectedMonths }
        : {}),
    });

    return {
      ok: true,
      allocations: split.allocations,
      summaryText: formatAllocationSummary(input.flatNumber, split.allocations),
      skippedArrearsWarning: split.skippedArrearsWarning,
      skippedArrearsHints: formatSkippedArrearsHints(input.flatNumber, split.skippedArrearsWarning),
    };
  } catch (error) {
    if (error instanceof CalculatorError) {
      switch (error.code) {
        case 'ALLOCATION_HORIZON_EXCEEDED':
          return {
            ok: false,
            code: 'ALLOCATION_HORIZON_EXCEEDED',
            errorMessage: `Flat ${input.flatNumber} cannot absorb ${formatPaiseToInr(input.amountPaise)} within the ${MAX_ADVANCE_MONTHS}-month advance limit (flat may be exempt or already paid ahead).`,
          };
        case 'ADVANCE_HORIZON_EXCEEDED':
          return {
            ok: false,
            code: 'ADVANCE_HORIZON_EXCEEDED',
            errorMessage: `Selected billing month exceeds the ${MAX_ADVANCE_MONTHS}-month advance limit.`,
          };
        case 'SPOKEN_MONTH_OUT_OF_RANGE':
          return {
            ok: false,
            code: 'SPOKEN_MONTH_OUT_OF_RANGE',
            errorMessage: 'Selected billing month is outside the flat’s open billing range.',
          };
        case 'INVALID_ALLOCATION_AMOUNT':
        case 'MIXED_FLAT_IDS':
        case 'PRE_INCEPTION_MONTH':
          return {
            ok: false,
            code: 'INVALID_ALLOCATION_AMOUNT',
            errorMessage: error.message,
          };
      }
    }

    return {
      ok: false,
      code: 'INVALID_ALLOCATION_AMOUNT',
      errorMessage:
        error instanceof Error ? error.message : 'Unable to calculate maintenance allocations.',
    };
  }
}

/**
 * Returns active categories matching `kind`, excluding `maintenance_refund`, sorted by `sort_order`.
 */
export function getSelectableCategories(
  categories: readonly CategoryRow[],
  kind: CategoryKind,
): CategoryRow[] {
  return categories
    .filter(
      (cat) =>
        cat.is_active &&
        cat.kind === kind &&
        cat.slug !== SYSTEM_CATEGORY_SLUGS.MAINTENANCE_REFUND,
    )
    .sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name));
}

/**
 * Returns true if the given `categoryId` refers to a category that was deactivated (`is_active === false`)
 * or is no longer present in the live category list.
 */
export function isCategoryDeactivated(
  categoryId: string | null | undefined,
  categories: readonly CategoryRow[],
): boolean {
  if (!categoryId) {
    return false;
  }
  const match = categories.find((cat) => cat.id === categoryId);
  if (!match) {
    return true;
  }
  return !match.is_active;
}

export interface TransactionFormDraftInput {
  type: TransactionType;
  transferDirection: TransferDirection | null;
  paymentMode: PaymentMode | null;
  amountInput: string;
  categoryId: string | null;
  description: string;
  transactionDate: string;
  flatId: string | null;
  allocations: readonly MaintenanceAllocationInput[];
  receiptStoragePath?: string | null | undefined;
}

export interface CreateTransactionFieldsPayload {
  type: TransactionType;
  transfer_direction: TransferDirection | null;
  payment_mode: PaymentMode | null;
  amount_paise: number;
  category_id: string | null;
  description: string;
  transaction_date: string;
  receipt_storage_path: string | null;
}

export type BuildCreateTransactionPayloadResult =
  | {
      ok: true;
      p_fields: CreateTransactionFieldsPayload;
      p_allocations: MaintenanceAllocationInput[];
    }
  | {
      ok: false;
      fieldErrors: Record<string, string>;
      summaryError: string;
    };

/**
 * Validates and builds the exact `p_fields` and `p_allocations` payloads for `create_transaction`,
 * enforcing Transfer mode clearing (`payment_mode = null`, `category_id = null`, `allocations = []`),
 * role-aware IST date bounds, active category rules, and maintenance allocation invariants.
 */
export function buildCreateTransactionPayload(input: {
  form: TransactionFormDraftInput;
  categories: readonly CategoryRow[];
  role: UserRole;
  todayIst: string;
  openingBalanceDate: string;
  isOffline?: boolean | undefined;
}): BuildCreateTransactionPayloadResult {
  const { form, categories, role, todayIst, openingBalanceDate, isOffline = false } = input;
  const fieldErrors: Record<string, string> = {};

  const amountResult = validateInrAmountInput(form.amountInput);
  if (!amountResult.ok) {
    fieldErrors.amount = amountResult.message;
  }

  const dateResult = validateTransactionDateForRole(
    form.transactionDate,
    role,
    todayIst,
    openingBalanceDate,
  );
  if (!dateResult.ok) {
    fieldErrors.transactionDate = dateResult.message;
  }

  const trimmedDescription = form.description.trim();
  if (trimmedDescription.length > 500) {
    fieldErrors.description = 'Description must be 500 characters or fewer.';
  }

  if (form.type === 'transfer') {
    if (
      form.transferDirection !== 'cash_to_bank' &&
      form.transferDirection !== 'bank_to_cash'
    ) {
      fieldErrors.transferDirection = 'Please choose transfer direction.';
    }

    if (Object.keys(fieldErrors).length > 0 || !amountResult.ok) {
      const firstError = Object.values(fieldErrors)[0] ?? 'Please fix the highlighted fields.';
      return { ok: false, fieldErrors, summaryError: firstError };
    }

    const defaultTransferDesc =
      form.transferDirection === 'cash_to_bank'
        ? 'Cash to Bank transfer'
        : 'Bank to Cash transfer';

    return {
      ok: true,
      p_fields: {
        type: 'transfer',
        transfer_direction: form.transferDirection,
        payment_mode: null,
        amount_paise: amountResult.paise,
        category_id: null,
        description: trimmedDescription.length > 0 ? trimmedDescription : defaultTransferDesc,
        transaction_date: form.transactionDate,
        receipt_storage_path: form.receiptStoragePath ?? null,
      },
      p_allocations: [],
    };
  }

  // Credit / Debit branch
  if (form.paymentMode !== 'cash' && form.paymentMode !== 'upi_bank') {
    fieldErrors.paymentMode = 'Please select Cash or UPI / Bank.';
  }

  const selectedCategory = form.categoryId
    ? categories.find((cat) => cat.id === form.categoryId) ?? null
    : null;

  if (!form.categoryId || !selectedCategory) {
    fieldErrors.category = 'Please choose a category.';
  } else if (!selectedCategory.is_active) {
    fieldErrors.category = `This category is no longer active. ${DEACTIVATED_CATEGORY_WARNING_LABEL}.`;
  } else if (selectedCategory.kind !== form.type) {
    fieldErrors.category = 'Selected category does not match the transaction type.';
  } else if (selectedCategory.slug === SYSTEM_CATEGORY_SLUGS.MAINTENANCE_REFUND) {
    fieldErrors.category = 'Maintenance refunds must be created from Admin Refunds.';
  }

  const isMonthlyMaintenance =
    form.type === 'credit' &&
    selectedCategory?.slug === SYSTEM_CATEGORY_SLUGS.MONTHLY_MAINTENANCE;

  if (isMonthlyMaintenance) {
    if (!form.flatId) {
      fieldErrors.flat = 'Please choose a flat for Monthly Maintenance.';
    }
    if (!isOffline && amountResult.ok) {
      if (form.allocations.length === 0) {
        fieldErrors.allocations = 'Unable to allocate maintenance payment to open months.';
      } else {
        const allocSum = form.allocations.reduce((sum, a) => sum + a.amount_paise, 0);
        if (allocSum !== amountResult.paise) {
          fieldErrors.allocations = 'Allocation total must match the entered amount.';
        }
      }
    }
  }

  if (Object.keys(fieldErrors).length > 0 || !amountResult.ok || !selectedCategory) {
    const firstError = Object.values(fieldErrors)[0] ?? 'Please fix the highlighted fields.';
    return { ok: false, fieldErrors, summaryError: firstError };
  }

  return {
    ok: true,
    p_fields: {
      type: form.type,
      transfer_direction: null,
      payment_mode: form.paymentMode,
      amount_paise: amountResult.paise,
      category_id: selectedCategory.id,
      description: trimmedDescription.length > 0 ? trimmedDescription : selectedCategory.name,
      transaction_date: form.transactionDate,
      receipt_storage_path: form.receiptStoragePath ?? null,
    },
    p_allocations: isMonthlyMaintenance ? [...form.allocations] : [],
  };
}
