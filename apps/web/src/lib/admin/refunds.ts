import {
  formatPaiseToInr,
  isValidIsoDate,
  MAX_AMOUNT_PAISE,
  MoneyValidationError,
  type PaymentMode,
  parseInrStringToPaise,
} from '@repo/shared';
import type { SupabaseClient } from '@supabase/supabase-js';
import { parseFlatOpenDues } from '@/lib/admin/manual-entry';

export const MAX_REFUND_DESCRIPTION_LENGTH = 500;
export const MAX_REFUND_REASON_LENGTH = 500;

export interface RefundableMonth {
  billing_month: string;
  due_paise: number;
  net_paid_paise: number;
  pending_paise: number;
}

export interface ReversingAllocationInput {
  billing_month: string;
  /** Strictly negative integer paise (e.g. -100000 for ₹1,000 refund). */
  amount_paise: number;
}

export type BuildReversingAllocationsResult =
  | {
      ok: true;
      totalRefundPaise: number;
      allocations: ReversingAllocationInput[];
    }
  | {
      ok: false;
      totalRefundPaise: number;
      monthErrors: Record<string, string>;
      summaryError: string;
    };

export interface SubmitMaintenanceRefundPayload {
  p_client_request_id: string;
  p_flat_id: string;
  p_payment_mode: PaymentMode;
  p_transaction_date: string;
  p_description: string;
  p_reversing_allocations: ReversingAllocationInput[];
  p_reason: string;
}

export interface SubmitMaintenanceRefundResult {
  transactionId: string;
  isDuplicate: boolean;
}

export interface MaintenanceRefundFormDraft {
  flatId: string;
  paymentMode: PaymentMode;
  transactionDate: string;
  description: string;
  reason: string;
  inputByMonth: Record<string, string>;
}

export interface MaintenanceRefundFieldErrors {
  flatId?: string | undefined;
  allocations?: string | undefined;
  monthErrors?: Record<string, string> | undefined;
  transactionDate?: string | undefined;
  description?: string | undefined;
  reason?: string | undefined;
}

export type ValidateMaintenanceRefundResult =
  | {
      ok: true;
      totalRefundPaise: number;
      isHighAmount: boolean;
      payload: SubmitMaintenanceRefundPayload;
    }
  | {
      ok: false;
      fieldErrors: MaintenanceRefundFieldErrors;
      firstErrorField: keyof Omit<MaintenanceRefundFieldErrors, 'monthErrors'>;
      summaryError: string;
    };

const ZERO_INR_PATTERN = /^0+(?:\.0{1,2})?$/;

/**
 * Fetches all refundable months (`net_paid_paise > 0`) for a flat by invoking
 * `public.get_flat_open_dues(p_flat_id)`.
 */
export async function fetchFlatRefundableMonths(
  supabase: Pick<SupabaseClient, 'rpc'>,
  flatId: string,
): Promise<RefundableMonth[]> {
  const trimmedFlatId = flatId.trim();
  if (!trimmedFlatId) {
    return [];
  }

  const { data, error } = await supabase.rpc('get_flat_open_dues', {
    p_flat_id: trimmedFlatId,
  });

  if (error) {
    throw new Error(error.message || 'Could not load refundable months for this flat.');
  }

  const parsed = parseFlatOpenDues(data);

  return parsed
    .filter((row) => row.net_paid_paise > 0)
    .map((row) => ({
      billing_month: row.billing_month,
      due_paise: row.due_paise,
      net_paid_paise: row.net_paid_paise,
      pending_paise: row.pending_paise,
    }));
}

/**
 * Pure calculation and validation helper for per-month reversing allocations.
 *
 * - Parses non-empty, non-zero INR strings via `parseInrStringToPaise` (no floating-point math).
 * - Omits blank or zero (`0`, `0.00`) months.
 * - Rejects any month whose refund exceeds `net_paid_paise` or has an invalid decimal format.
 * - Auto-sums exact total refund paise and produces strictly negative `amount_paise` entries.
 */
export function buildReversingAllocations(
  refundableMonths: readonly RefundableMonth[],
  inputByMonth: Readonly<Record<string, string>>,
): BuildReversingAllocationsResult {
  const monthErrors: Record<string, string> = {};
  const allocations: ReversingAllocationInput[] = [];
  let totalRefundPaise = 0;

  for (const month of refundableMonths) {
    const raw = (inputByMonth[month.billing_month] ?? '').trim();
    if (raw.length === 0 || ZERO_INR_PATTERN.test(raw)) {
      continue;
    }

    let refundPaise: number;
    try {
      refundPaise = parseInrStringToPaise(raw);
    } catch (err) {
      if (err instanceof MoneyValidationError && err.code === 'AMOUNT_OUT_OF_RANGE') {
        monthErrors[month.billing_month] =
          'Refund amount must be greater than ₹0 and at most ₹1,00,00,000.';
      } else {
        monthErrors[month.billing_month] =
          'Enter a valid positive amount with up to 2 decimal places (e.g. 1000 or 500.50).';
      }
      continue;
    }

    if (refundPaise > month.net_paid_paise) {
      monthErrors[month.billing_month] =
        `Cannot exceed paid amount of ${formatPaiseToInr(month.net_paid_paise)}.`;
      continue;
    }

    totalRefundPaise += refundPaise;
    allocations.push({
      billing_month: month.billing_month,
      amount_paise: -refundPaise,
    });
  }

  if (Object.keys(monthErrors).length > 0) {
    return {
      ok: false,
      totalRefundPaise,
      monthErrors,
      summaryError: 'Fix the highlighted monthly refund amounts before submitting.',
    };
  }

  if (allocations.length === 0 || totalRefundPaise <= 0) {
    return {
      ok: false,
      totalRefundPaise: 0,
      monthErrors: {},
      summaryError: 'Enter a refund amount for at least one paid month.',
    };
  }

  if (totalRefundPaise > MAX_AMOUNT_PAISE) {
    return {
      ok: false,
      totalRefundPaise,
      monthErrors: {},
      summaryError: 'Total refund amount cannot exceed ₹1,00,00,000.',
    };
  }

  return {
    ok: true,
    totalRefundPaise,
    allocations,
  };
}

export interface ValidateMaintenanceRefundInput {
  clientRequestId: string;
  draft: MaintenanceRefundFormDraft;
  refundableMonths: readonly RefundableMonth[];
  openingBalanceDate: string;
  todayIst: string;
  highAmountWarningPaise: number;
}

/**
 * Validates the complete Maintenance Refund modal form and produces the exact RPC payload
 * for `public.admin_create_maintenance_refund(...)`.
 */
export function validateMaintenanceRefundForm(
  input: ValidateMaintenanceRefundInput,
): ValidateMaintenanceRefundResult {
  const {
    clientRequestId,
    draft,
    refundableMonths,
    openingBalanceDate,
    todayIst,
    highAmountWarningPaise,
  } = input;

  const fieldErrors: MaintenanceRefundFieldErrors = {};

  const trimmedFlatId = draft.flatId.trim();
  if (!trimmedFlatId) {
    fieldErrors.flatId = 'Select a flat to issue a maintenance refund.';
  }

  const allocResult = buildReversingAllocations(refundableMonths, draft.inputByMonth);
  if (!allocResult.ok) {
    fieldErrors.allocations = allocResult.summaryError;
    if (Object.keys(allocResult.monthErrors).length > 0) {
      fieldErrors.monthErrors = allocResult.monthErrors;
    }
  }

  const trimmedDate = draft.transactionDate.trim();
  if (!isValidIsoDate(trimmedDate)) {
    fieldErrors.transactionDate = 'Select a valid refund date (YYYY-MM-DD).';
  } else if (trimmedDate < openingBalanceDate) {
    fieldErrors.transactionDate = `Refund date cannot precede opening balance date (${openingBalanceDate}).`;
  } else if (trimmedDate > todayIst) {
    fieldErrors.transactionDate = `Refund date cannot be in the future (today IST is ${todayIst}).`;
  }

  const trimmedDescription = draft.description.trim();
  if (trimmedDescription.length === 0) {
    fieldErrors.description = 'Enter a short description for this maintenance refund.';
  } else if (trimmedDescription.length > MAX_REFUND_DESCRIPTION_LENGTH) {
    fieldErrors.description = `Description must be ${MAX_REFUND_DESCRIPTION_LENGTH} characters or fewer.`;
  }

  const trimmedReason = draft.reason.trim();
  if (trimmedReason.length === 0) {
    fieldErrors.reason = 'An audit reason is required to issue a maintenance refund.';
  } else if (trimmedReason.length > MAX_REFUND_REASON_LENGTH) {
    fieldErrors.reason = `Reason must be ${MAX_REFUND_REASON_LENGTH} characters or fewer.`;
  }

  const fieldOrder: Array<keyof Omit<MaintenanceRefundFieldErrors, 'monthErrors'>> = [
    'flatId',
    'allocations',
    'transactionDate',
    'description',
    'reason',
  ];

  const firstErrorField = fieldOrder.find((key) => fieldErrors[key] !== undefined);
  if (firstErrorField || !allocResult.ok) {
    const resolvedFirst = firstErrorField ?? 'allocations';
    return {
      ok: false,
      fieldErrors,
      firstErrorField: resolvedFirst,
      summaryError:
        fieldErrors[resolvedFirst] ?? 'Please fix the highlighted fields before recording refund.',
    };
  }

  return {
    ok: true,
    totalRefundPaise: allocResult.totalRefundPaise,
    isHighAmount: allocResult.totalRefundPaise >= highAmountWarningPaise,
    payload: {
      p_client_request_id: clientRequestId,
      p_flat_id: trimmedFlatId,
      p_payment_mode: draft.paymentMode,
      p_transaction_date: trimmedDate,
      p_description: trimmedDescription,
      p_reversing_allocations: allocResult.allocations,
      p_reason: trimmedReason,
    },
  };
}

/**
 * Maps PostgREST / PostgreSQL errors from `public.admin_create_maintenance_refund`
 * into clear user-facing messages.
 */
export function mapMaintenanceRefundRpcError(
  error: { code?: string | null; message?: string | null } | null | undefined,
): string {
  const message = error?.message?.trim() ?? '';
  if (!message) {
    return 'Could not record the maintenance refund. Please try again.';
  }
  if (/Forbidden|Admin role required/i.test(message)) {
    return 'Only active administrators may issue maintenance refunds.';
  }
  if (/exceeds net paid|net_paid|over-refund/i.test(message)) {
    return `Refund rejected: ${message}. Refresh refundable months and try again.`;
  }
  if (/non-empty.*reason|audit reason/i.test(message)) {
    return 'A non-empty audit reason is required to record a maintenance refund.';
  }
  return message;
}

/**
 * Submits a maintenance refund via `public.admin_create_maintenance_refund(...)` with
 * strict error handling and idempotency response parsing.
 */
export async function submitMaintenanceRefund(
  supabase: Pick<SupabaseClient, 'rpc'>,
  payload: SubmitMaintenanceRefundPayload,
): Promise<SubmitMaintenanceRefundResult> {
  const { data, error } = await supabase.rpc('admin_create_maintenance_refund', payload);

  if (error) {
    throw new Error(mapMaintenanceRefundRpcError(error));
  }

  if (typeof data === 'string' && data.trim().length > 0) {
    return { transactionId: data.trim(), isDuplicate: false };
  }

  const rpcData = data as { id?: unknown; transaction_id?: unknown; is_duplicate?: unknown } | null;
  const transactionId =
    typeof rpcData?.id === 'string'
      ? rpcData.id
      : typeof rpcData?.transaction_id === 'string'
        ? rpcData.transaction_id
        : '';
  const isDuplicate = Boolean(rpcData?.is_duplicate);

  return {
    transactionId,
    isDuplicate,
  };
}
