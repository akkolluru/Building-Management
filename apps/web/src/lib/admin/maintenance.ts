import {
  compareYm,
  computeClampedCollectionMetrics,
  type FlatMaintenanceGridRowDto,
  formatPaiseToInr,
  paiseToDecimalString,
} from '@repo/shared';
import { parseNonNegativeInrStringToPaise } from '@/lib/admin/settings';
import {
  buildMaintenanceMonthOptions,
  clampBillingMonth,
  formatCollectionRate,
  formatYearMonthLabel,
  getMaintenanceMonthBounds,
  getPaymentStatusMeta,
  parseFlatMaintenanceGrid,
  stepMonth,
} from '@/lib/member/maintenance';

export {
  buildMaintenanceMonthOptions,
  clampBillingMonth,
  formatCollectionRate,
  formatYearMonthLabel,
  getMaintenanceMonthBounds,
  getPaymentStatusMeta,
  parseFlatMaintenanceGrid,
  stepMonth,
};

export const MAX_DUE_OVERRIDE_REASON_LENGTH = 500;

export type MaintenanceStatusFilter = 'all' | 'paid' | 'partial' | 'pending' | 'exempt';

export type MaintenanceOccupancyFilter = 'all' | 'occupied' | 'vacant';

export interface MaintenanceGridFilters {
  status: MaintenanceStatusFilter;
  occupancy: MaintenanceOccupancyFilter;
  search: string;
}

export interface AdminMaintenanceSummaryKpis {
  totalDuePaise: number;
  totalCollectedPaise: number;
  totalPendingPaise: number;
  collectionRatePercent: number | null;
  totalCumulativeArrearsPaise: number;
  paidCount: number;
  partialCount: number;
  pendingCount: number;
  exemptCount: number;
  vacantCount: number;
  overriddenCount: number;
}

export interface DueOverrideFormValues {
  dueInr: string;
  isExempt: boolean;
  isVacant: boolean;
  reason: string;
}

export type DueOverrideFieldName = 'dueInr' | 'reason';

export type DueOverrideFieldErrors = Partial<Record<DueOverrideFieldName, string>>;

export interface AdminUpdateMonthlyDuePayload {
  p_flat_id: string;
  p_billing_month: string;
  p_due_paise: number;
  p_is_vacant: boolean;
  p_is_exempt: boolean;
  p_reason: string;
}

export type DueOverrideValidationResult =
  | {
      ok: true;
      payload: AdminUpdateMonthlyDuePayload;
    }
  | {
      ok: false;
      fieldErrors: DueOverrideFieldErrors;
      firstInvalidField: DueOverrideFieldName | null;
      summaryError: string;
    };

export interface MonthlyDueRpcErrorLike {
  code?: string | undefined;
  message?: string | undefined;
}

export interface OverrideReasonRow {
  flat_id: string;
  override_reason: string | null;
}

/**
 * Converts `maintenance_monthly_dues` rows with non-empty `override_reason` into a flat_id map.
 */
export function parseOverrideReasonMap(
  rows: readonly OverrideReasonRow[] | null | undefined,
): Record<string, string> {
  const map: Record<string, string> = {};
  if (!rows) {
    return map;
  }
  for (const row of rows) {
    const trimmed = row.override_reason?.trim() ?? '';
    if (trimmed.length > 0) {
      map[row.flat_id] = trimmed;
    }
  }
  return map;
}

/**
 * Computes clamped collection KPIs via `@repo/shared` along with per-status, vacancy,
 * and manual override counts for the 20-flat maintenance grid.
 */
export function computeAdminMaintenanceSummary(
  rows: readonly FlatMaintenanceGridRowDto[],
  overrideReasons: Readonly<Record<string, string>>,
): AdminMaintenanceSummaryKpis {
  const clamped = computeClampedCollectionMetrics(
    rows.map((row) => ({
      duePaise: row.due_paise,
      netPaidPaise: row.net_paid_paise,
    })),
  );

  let paidCount = 0;
  let partialCount = 0;
  let pendingCount = 0;
  let exemptCount = 0;
  let vacantCount = 0;
  let overriddenCount = 0;
  let totalCumulativeArrearsPaise = 0;

  for (const row of rows) {
    switch (row.status) {
      case 'Paid':
        paidCount += 1;
        break;
      case 'Partial':
        partialCount += 1;
        break;
      case 'Pending':
        pendingCount += 1;
        break;
      case 'Exempt':
        exemptCount += 1;
        break;
      default: {
        const exhaustive: never = row.status;
        void exhaustive;
      }
    }

    if (row.is_vacant) {
      vacantCount += 1;
    }
    if ((overrideReasons[row.flat_id]?.trim().length ?? 0) > 0) {
      overriddenCount += 1;
    }
    totalCumulativeArrearsPaise += row.cumulative_arrears_paise;
  }

  return {
    totalDuePaise: clamped.total_due_paise,
    totalCollectedPaise: clamped.total_collected_paise,
    totalPendingPaise: clamped.total_pending_dues_paise,
    collectionRatePercent: clamped.collection_rate_percent,
    totalCumulativeArrearsPaise,
    paidCount,
    partialCount,
    pendingCount,
    exemptCount,
    vacantCount,
    overriddenCount,
  };
}

/**
 * Filters 20-flat maintenance rows by payment status, occupancy, and case-insensitive search
 * matching either `flat_number` or `resident_name_snapshot`.
 */
export function filterMaintenanceRows(
  rows: readonly FlatMaintenanceGridRowDto[],
  filters: MaintenanceGridFilters,
): FlatMaintenanceGridRowDto[] {
  const query = filters.search.trim().toLowerCase();

  return rows.filter((row) => {
    if (filters.status !== 'all' && row.status.toLowerCase() !== filters.status) {
      return false;
    }

    if (filters.occupancy === 'occupied' && row.is_vacant) {
      return false;
    }
    if (filters.occupancy === 'vacant' && !row.is_vacant) {
      return false;
    }

    if (query.length > 0) {
      const flatMatch = row.flat_number.toLowerCase().includes(query);
      const residentMatch = row.resident_name_snapshot.toLowerCase().includes(query);
      if (!flatMatch && !residentMatch) {
        return false;
      }
    }

    return true;
  });
}

/**
 * Returns true when `selectedMonth` is strictly earlier than `currentIstMonth` (a closed month).
 */
export function isClosedBillingMonth(selectedMonth: string, currentIstMonth: string): boolean {
  return compareYm(selectedMonth, currentIstMonth) < 0;
}

/**
 * Returns the non-negative `net_active_allocated` floor in paise for a grid row.
 */
export function getNetActiveAllocatedFloorPaise(
  row: Pick<FlatMaintenanceGridRowDto, 'net_paid_paise'>,
): number {
  return Math.max(0, row.net_paid_paise);
}

/**
 * Returns true when a ₹0 exemption is permitted (no net active payments allocated to the month).
 */
export function canToggleZeroExemption(netActiveAllocatedPaise: number): boolean {
  return netActiveAllocatedPaise <= 0;
}

/**
 * Initializes the per-month due override modal form state from a maintenance grid row.
 */
export function createDueOverrideFormValues(
  row: Pick<FlatMaintenanceGridRowDto, 'due_paise' | 'is_exempt' | 'is_vacant'>,
): DueOverrideFormValues {
  const isExempt = row.is_exempt || row.due_paise === 0;
  return {
    dueInr: isExempt ? '0' : paiseToDecimalString(row.due_paise),
    isExempt,
    isVacant: row.is_vacant,
    reason: '',
  };
}

/**
 * Applies a ₹0 Exemption toggle change while enforcing the `net_active_allocated` floor.
 * When unchecked from ₹0, restores `fallbackDueInr` so the admin can quickly edit the amount.
 */
export function applyZeroExemptionToggle(
  values: DueOverrideFormValues,
  nextIsExempt: boolean,
  netActiveAllocatedPaise: number,
  fallbackDueInr: string,
): DueOverrideFormValues {
  if (nextIsExempt) {
    if (!canToggleZeroExemption(netActiveAllocatedPaise)) {
      return values;
    }
    return {
      ...values,
      isExempt: true,
      dueInr: '0',
    };
  }

  return {
    ...values,
    isExempt: false,
    dueInr: values.dueInr.trim() === '0' ? fallbackDueInr : values.dueInr,
  };
}

const OVERRIDE_FIELD_ORDER: readonly DueOverrideFieldName[] = ['dueInr', 'reason'];

/**
 * Validates a single field in the per-month due override modal.
 */
export function validateDueOverrideField(
  field: DueOverrideFieldName,
  values: DueOverrideFormValues,
  netActiveAllocatedPaise: number,
): string | null {
  switch (field) {
    case 'dueInr': {
      if (values.isExempt) {
        if (!canToggleZeroExemption(netActiveAllocatedPaise)) {
          return `Cannot apply ₹0 exemption: ${formatPaiseToInr(netActiveAllocatedPaise)} is already allocated to this month. Refund or edit existing allocations first.`;
        }
        return null;
      }

      const parsed = parseNonNegativeInrStringToPaise(values.dueInr);
      if (!parsed.ok) {
        return parsed.error;
      }

      if (parsed.paise < netActiveAllocatedPaise) {
        return `Monthly due cannot be below the net active allocated floor of ${formatPaiseToInr(netActiveAllocatedPaise)}.`;
      }

      return null;
    }
    case 'reason': {
      const trimmed = values.reason.trim();
      if (trimmed.length === 0) {
        return 'A brief audit reason is required to override a monthly due.';
      }
      if (trimmed.length > MAX_DUE_OVERRIDE_REASON_LENGTH) {
        return `Reason must be ${MAX_DUE_OVERRIDE_REASON_LENGTH} characters or fewer.`;
      }
      return null;
    }
  }
}

/**
 * Validates all fields and constructs the exact RPC payload for `public.admin_update_monthly_due`.
 */
export function validateAndBuildDueOverridePayload(
  values: DueOverrideFormValues,
  context: {
    flatId: string;
    billingMonth: string;
    netActiveAllocatedPaise: number;
  },
): DueOverrideValidationResult {
  const fieldErrors: DueOverrideFieldErrors = {};

  for (const field of OVERRIDE_FIELD_ORDER) {
    const err = validateDueOverrideField(field, values, context.netActiveAllocatedPaise);
    if (err !== null) {
      fieldErrors[field] = err;
    }
  }

  const firstInvalidField =
    OVERRIDE_FIELD_ORDER.find((field) => fieldErrors[field] !== undefined) ?? null;

  if (firstInvalidField !== null) {
    return {
      ok: false,
      fieldErrors,
      firstInvalidField,
      summaryError: 'Please fix the highlighted fields before saving the monthly due override.',
    };
  }

  let duePaise = 0;
  if (!values.isExempt) {
    const parsed = parseNonNegativeInrStringToPaise(values.dueInr);
    if (!parsed.ok) {
      return {
        ok: false,
        fieldErrors: { dueInr: parsed.error },
        firstInvalidField: 'dueInr',
        summaryError: 'Monthly due amount could not be parsed.',
      };
    }
    duePaise = parsed.paise;
  }

  if (duePaise < context.netActiveAllocatedPaise) {
    const floorError = `Monthly due cannot be below the net active allocated floor of ${formatPaiseToInr(context.netActiveAllocatedPaise)}.`;
    return {
      ok: false,
      fieldErrors: { dueInr: floorError },
      firstInvalidField: 'dueInr',
      summaryError: floorError,
    };
  }

  const trimmedReason = values.reason.trim();

  return {
    ok: true,
    payload: {
      p_flat_id: context.flatId,
      p_billing_month: context.billingMonth,
      p_due_paise: duePaise,
      p_is_vacant: values.isVacant,
      p_is_exempt: duePaise === 0,
      p_reason: trimmedReason,
    },
  };
}

/**
 * Maps PostgREST / PostgreSQL errors from `public.admin_update_monthly_due` into clear UI text.
 */
export function mapMonthlyDueRpcError(error: MonthlyDueRpcErrorLike | null | undefined): string {
  const message = error?.message?.trim() ?? '';
  if (!message) {
    return 'Unable to save monthly due override right now. Please try again.';
  }
  if (/Cannot set monthly due for flat/i.test(message)) {
    return `Override rejected: ${message}. Refund or adjust allocated transactions first.`;
  }
  if (/precedes billing_start_month/i.test(message)) {
    return 'This billing month precedes the apartment billing start month.';
  }
  if (/exceeds max advance horizon/i.test(message)) {
    return 'This billing month exceeds the 12-month advance horizon.';
  }
  if (/p_is_exempt.*must match/i.test(message)) {
    return 'Exemption status must match a ₹0 due amount.';
  }
  if (/non-empty override reason/i.test(message)) {
    return 'A non-empty audit reason is required to save a monthly due override.';
  }
  if (/Forbidden|Admin role required/i.test(message)) {
    return 'Only active administrators may override monthly maintenance dues.';
  }
  return message;
}
