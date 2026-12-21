import {
  assertSafePaiseInteger,
  assertValidYearMonth,
  type FlatMaintenanceGridRowDto,
  type FlatOpenDueDto,
  MAX_AMOUNT_PAISE,
  MIN_AMOUNT_PAISE,
  paiseToDecimalString,
  SYSTEM_CATEGORY_SLUGS,
  type UserRole,
  UuidSchema,
  YearMonthSchema,
} from '@repo/shared';
import { z } from 'zod';

export const OFFLINE_COLLECT_CUE =
  'Go online to sync flat dues, or save a Voice/Text draft now' as const;

export type CollectShortcutRow =
  | Pick<FlatMaintenanceGridRowDto, 'status' | 'flat_pending_paise'>
  | { status: FlatMaintenanceGridRowDto['status']; pending_paise: number };

export interface CollectButtonState {
  visible: boolean;
  disabled: boolean;
  offlineCue: string | null;
}

export interface MaintenanceCollectPrefill {
  type: 'credit';
  categorySlug: 'monthly_maintenance';
  flatId: string;
  flatNumber: string;
  billingMonth: string;
  suggestedAmountPaise: number;
  suggestedAmountInr: string;
  preferredMonths: string[];
  openDues: FlatOpenDueDto[];
  description: string;
}

export interface MaintenanceCollectRpcClient {
  rpc(
    fn: string,
    args?: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: { message: string } | null }>;
}

export interface LoadMaintenanceCollectPrefillParams {
  client: MaintenanceCollectRpcClient;
  flatId: string;
  flatNumber: string;
  selectedMonth: string;
  fallbackPendingPaise: number;
  isOnline: boolean;
}

export const FlatOpenDueSchema = z.object({
  flat_id: UuidSchema,
  billing_month: YearMonthSchema,
  due_paise: z.number().int().safe().nonnegative(),
  net_paid_paise: z.number().int().safe(),
  pending_paise: z.number().int().safe().nonnegative(),
  is_vacant: z.boolean(),
  is_exempt: z.boolean(),
});

const FlatOpenDuesArraySchema = z.array(FlatOpenDueSchema);

function resolveRowPendingPaise(row: CollectShortcutRow): number {
  if ('flat_pending_paise' in row) {
    return row.flat_pending_paise;
  }
  return row.pending_paise;
}

function isTreasurerOrAdmin(role: UserRole): boolean {
  switch (role) {
    case 'treasurer':
    case 'admin':
      return true;
    case 'member':
    case 'pending':
    case 'revoked':
      return false;
    default: {
      const exhaustiveCheck: never = role;
      return exhaustiveCheck;
    }
  }
}

function isCollectableStatus(status: FlatMaintenanceGridRowDto['status']): boolean {
  switch (status) {
    case 'Pending':
    case 'Partial':
      return true;
    case 'Paid':
    case 'Exempt':
      return false;
    default: {
      const exhaustiveCheck: never = status;
      return exhaustiveCheck;
    }
  }
}

/**
 * Returns `true` only when the user is an active Treasurer/Admin and the flat
 * has an unpaid (`Pending` or `Partial`) balance (`> 0` paise).
 */
export function canShowCollectShortcut(role: UserRole, row: CollectShortcutRow): boolean {
  if (!isTreasurerOrAdmin(role)) {
    return false;
  }
  if (!isCollectableStatus(row.status)) {
    return false;
  }
  const pendingPaise = resolveRowPendingPaise(row);
  return Number.isSafeInteger(pendingPaise) && pendingPaise > 0;
}

/** Computes visibility, disabled state, and optional offline cue for the 1-tap Collect shortcut. */
export function getCollectButtonState(params: {
  role: UserRole;
  row: CollectShortcutRow;
  isOnline: boolean;
}): CollectButtonState {
  if (!canShowCollectShortcut(params.role, params.row)) {
    return {
      visible: false,
      disabled: true,
      offlineCue: null,
    };
  }

  if (!params.isOnline) {
    return {
      visible: true,
      disabled: true,
      offlineCue: OFFLINE_COLLECT_CUE,
    };
  }

  return {
    visible: true,
    disabled: false,
    offlineCue: null,
  };
}

/** Strictly validates an untrusted JSONB response from `public.get_flat_open_dues(p_flat_id)`. */
export function parseFlatOpenDues(raw: unknown, expectedFlatId?: string): FlatOpenDueDto[] {
  const parsed = FlatOpenDuesArraySchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid get_flat_open_dues() payload: ${parsed.error.message}`);
  }

  if (expectedFlatId !== undefined) {
    for (const due of parsed.data) {
      if (due.flat_id !== expectedFlatId) {
        throw new Error(
          `Invalid get_flat_open_dues() payload: expected flat_id ${expectedFlatId}, received ${due.flat_id}.`,
        );
      }
    }
  }

  return parsed.data;
}

function resolveSuggestedAmountPaise(
  openDues: readonly FlatOpenDueDto[],
  selectedMonth: string,
  fallbackPendingPaise: number,
): number {
  const selectedDue = openDues.find(
    (due) => due.billing_month === selectedMonth && !due.is_exempt && due.pending_paise > 0,
  );
  if (selectedDue) {
    return selectedDue.pending_paise;
  }

  if (fallbackPendingPaise > 0) {
    return fallbackPendingPaise;
  }

  const firstOpenDue = openDues.find((due) => !due.is_exempt && due.pending_paise > 0);
  if (firstOpenDue) {
    return firstOpenDue.pending_paise;
  }

  return 0;
}

/**
 * Fetches live open dues for a flat via `get_flat_open_dues` and builds a typed
 * prefill payload for the Transaction Editor (`MOB-06`).
 */
export async function loadMaintenanceCollectPrefill(
  params: LoadMaintenanceCollectPrefillParams,
): Promise<MaintenanceCollectPrefill> {
  if (!params.isOnline) {
    throw new Error(OFFLINE_COLLECT_CUE);
  }

  const flatIdResult = UuidSchema.safeParse(params.flatId);
  if (!flatIdResult.success) {
    throw new Error(`Invalid flatId: ${flatIdResult.error.message}`);
  }

  const trimmedFlatNumber = params.flatNumber.trim();
  if (trimmedFlatNumber.length === 0) {
    throw new Error('flatNumber must be a non-empty string.');
  }

  assertValidYearMonth(params.selectedMonth, 'selectedMonth');
  assertSafePaiseInteger(params.fallbackPendingPaise, 'fallbackPendingPaise');
  if (params.fallbackPendingPaise < 0) {
    throw new Error('fallbackPendingPaise cannot be negative.');
  }

  const { data, error } = await params.client.rpc('get_flat_open_dues', {
    p_flat_id: flatIdResult.data,
  });

  if (error !== null) {
    throw new Error(
      `Failed to load open dues for Flat ${trimmedFlatNumber}: ${error.message}`,
    );
  }

  const openDues = parseFlatOpenDues(data, flatIdResult.data);
  const suggestedAmountPaise = resolveSuggestedAmountPaise(
    openDues,
    params.selectedMonth,
    params.fallbackPendingPaise,
  );

  if (
    suggestedAmountPaise < MIN_AMOUNT_PAISE ||
    suggestedAmountPaise > MAX_AMOUNT_PAISE
  ) {
    throw new Error(
      `No collectable maintenance due found for Flat ${trimmedFlatNumber} (${params.selectedMonth}).`,
    );
  }

  return {
    type: 'credit',
    categorySlug: SYSTEM_CATEGORY_SLUGS.MONTHLY_MAINTENANCE,
    flatId: flatIdResult.data,
    flatNumber: trimmedFlatNumber,
    billingMonth: params.selectedMonth,
    suggestedAmountPaise,
    suggestedAmountInr: paiseToDecimalString(suggestedAmountPaise),
    preferredMonths: [params.selectedMonth],
    openDues,
    description: `Maintenance - Flat ${trimmedFlatNumber} (${params.selectedMonth})`,
  };
}
