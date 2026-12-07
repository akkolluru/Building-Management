import {
  type AdminUpdateFlatPatch,
  AdminUpdateFlatPatchSchema,
  addMonthsYm,
  type FlatRow,
  formatPaiseToInr,
  MAX_REQUESTED_NAME_LENGTH,
  paiseToDecimalString,
} from '@repo/shared';
import { formatYearMonthLabel, parseNonNegativeInrStringToPaise } from './settings';

export const MAX_FLAT_REASON_LENGTH = 500;
export const MIN_FLAT_SORT_ORDER = 1;
export const MAX_FLAT_SORT_ORDER = 100;

export type FlatFeeMode = 'default' | 'override';

export interface FlatFormValues {
  residentName: string;
  isVacant: boolean;
  feeMode: FlatFeeMode;
  feeOverrideInr: string;
  sortOrder: string;
  applyToCurrentMonth: boolean;
  reason: string;
}

export type FlatFieldName = 'residentName' | 'feeOverrideInr' | 'sortOrder' | 'reason';

export type FlatFieldErrors = Partial<Record<FlatFieldName, string>>;

export type FlatValidationResult =
  | {
      ok: true;
      patch: AdminUpdateFlatPatch;
      applyToCurrentMonth: boolean;
      reason: string;
      dueFieldsChanged: boolean;
    }
  | {
      ok: false;
      fieldErrors: FlatFieldErrors;
      firstInvalidField: FlatFieldName | null;
      summaryError: string;
    };

export interface FlatPropagationPreview {
  effectiveStartMonth: string;
  effectiveStartLabel: string;
  frozenThroughMonth: string;
  frozenThroughLabel: string;
  headline: string;
  bullets: string[];
}

export interface FlatRpcErrorLike {
  code?: string | undefined;
  message?: string | undefined;
}

const INTEGER_PATTERN = /^\d+$/;

/** Returns the effective monthly fee in paise for a flat given the building default. */
export function getEffectiveFlatFeePaise(flat: FlatRow, defaultMonthlyFeePaise: number): number {
  return flat.fee_override_paise !== null ? flat.fee_override_paise : defaultMonthlyFeePaise;
}

/** Converts a persisted `flats` row into editable form state. */
export function flatRowToFormValues(flat: FlatRow): FlatFormValues {
  return {
    residentName: flat.resident_name,
    isVacant: flat.is_vacant,
    feeMode: flat.fee_override_paise === null ? 'default' : 'override',
    feeOverrideInr:
      flat.fee_override_paise === null ? '' : paiseToDecimalString(flat.fee_override_paise),
    sortOrder: String(flat.sort_order),
    applyToCurrentMonth: false,
    reason: '',
  };
}

/** Validates a single flat form field against deterministic client rules. */
export function validateFlatField(
  field: FlatFieldName,
  values: Pick<
    FlatFormValues,
    'residentName' | 'feeMode' | 'feeOverrideInr' | 'sortOrder' | 'reason'
  >,
): string | null {
  switch (field) {
    case 'residentName': {
      const trimmed = values.residentName.trim();
      if (trimmed.length === 0) {
        return 'Resident name is required.';
      }
      if (trimmed.length > MAX_REQUESTED_NAME_LENGTH) {
        return `Resident name must be ${MAX_REQUESTED_NAME_LENGTH} characters or fewer.`;
      }
      return null;
    }
    case 'feeOverrideInr': {
      if (values.feeMode === 'default') {
        return null;
      }
      const parsed = parseNonNegativeInrStringToPaise(values.feeOverrideInr);
      return parsed.ok ? null : parsed.error;
    }
    case 'sortOrder': {
      const trimmed = values.sortOrder.trim();
      if (!INTEGER_PATTERN.test(trimmed)) {
        return `Sort order must be a whole number between ${MIN_FLAT_SORT_ORDER} and ${MAX_FLAT_SORT_ORDER}.`;
      }
      const parsed = Number.parseInt(trimmed, 10);
      if (parsed < MIN_FLAT_SORT_ORDER || parsed > MAX_FLAT_SORT_ORDER) {
        return `Sort order must be between ${MIN_FLAT_SORT_ORDER} and ${MAX_FLAT_SORT_ORDER}.`;
      }
      return null;
    }
    case 'reason': {
      const trimmed = values.reason.trim();
      if (trimmed.length === 0) {
        return 'A brief audit reason is required to save flat changes.';
      }
      if (trimmed.length > MAX_FLAT_REASON_LENGTH) {
        return `Reason must be ${MAX_FLAT_REASON_LENGTH} characters or fewer.`;
      }
      return null;
    }
  }
}

const VALIDATION_FIELD_ORDER: readonly FlatFieldName[] = [
  'residentName',
  'feeOverrideInr',
  'sortOrder',
  'reason',
];

/**
 * Validates flat edit form values and builds a minimal `AdminUpdateFlatPatch`.
 *
 * Key-presence semantics for `fee_override_paise`:
 * - When `feeMode === 'default'` and `initial.fee_override_paise !== null`, explicitly emits
 *   `fee_override_paise: null` so `admin_update_flat` clears the override to SQL NULL.
 * - When `feeMode === 'default'` and `initial.fee_override_paise === null`, omits `fee_override_paise`.
 * - When `feeMode === 'override'` and the parsed paise differs from `initial.fee_override_paise`,
 *   emits `fee_override_paise: parsedPaise`.
 * - All other unchanged keys are omitted.
 */
export function validateAndBuildFlatPatch(
  values: FlatFormValues,
  initial: FlatRow,
): FlatValidationResult {
  const fieldErrors: FlatFieldErrors = {};

  for (const field of VALIDATION_FIELD_ORDER) {
    const err = validateFlatField(field, values);
    if (err !== null) {
      fieldErrors[field] = err;
    }
  }

  const firstInvalidField =
    VALIDATION_FIELD_ORDER.find((field) => fieldErrors[field] !== undefined) ?? null;

  if (firstInvalidField !== null) {
    return {
      ok: false,
      fieldErrors,
      firstInvalidField,
      summaryError: 'Please fix the highlighted fields before saving.',
    };
  }

  const trimmedName = values.residentName.trim();
  const parsedSortOrder = Number.parseInt(values.sortOrder.trim(), 10);
  const trimmedReason = values.reason.trim();

  let targetFeeOverridePaise: number | null;
  if (values.feeMode === 'default') {
    targetFeeOverridePaise = null;
  } else {
    const parsedFee = parseNonNegativeInrStringToPaise(values.feeOverrideInr);
    if (!parsedFee.ok) {
      return {
        ok: false,
        fieldErrors: { feeOverrideInr: parsedFee.error },
        firstInvalidField: 'feeOverrideInr',
        summaryError: 'Please enter a valid custom monthly fee.',
      };
    }
    targetFeeOverridePaise = parsedFee.paise;
  }

  const patch: AdminUpdateFlatPatch = {};

  if (trimmedName !== initial.resident_name) {
    patch.resident_name = trimmedName;
  }
  if (values.isVacant !== initial.is_vacant) {
    patch.is_vacant = values.isVacant;
  }
  if (targetFeeOverridePaise !== initial.fee_override_paise) {
    patch.fee_override_paise = targetFeeOverridePaise;
  }
  if (parsedSortOrder !== initial.sort_order) {
    patch.sort_order = parsedSortOrder;
  }

  if (Object.keys(patch).length === 0) {
    return {
      ok: false,
      fieldErrors: {},
      firstInvalidField: null,
      summaryError: 'No flat fields have changed. Modify at least one value before saving.',
    };
  }

  const schemaCheck = AdminUpdateFlatPatchSchema.safeParse(patch);
  if (!schemaCheck.success) {
    return {
      ok: false,
      fieldErrors: {},
      firstInvalidField: null,
      summaryError: schemaCheck.error.issues[0]?.message ?? 'Flat patch failed schema validation.',
    };
  }

  const dueFieldsChanged =
    patch.resident_name !== undefined ||
    patch.is_vacant !== undefined ||
    Object.prototype.hasOwnProperty.call(patch, 'fee_override_paise');

  return {
    ok: true,
    patch,
    applyToCurrentMonth: values.applyToCurrentMonth,
    reason: trimmedReason,
    dueFieldsChanged,
  };
}

/**
 * Builds the plain-English propagation preview for `admin_update_flat`'s `p_apply_to_current_month`.
 */
export function buildFlatPropagationPreview(params: {
  flatNumber: string;
  currentIstMonth: string;
  applyToCurrentMonth: boolean;
  defaultMonthlyFeePaise: number;
  currentFeeOverridePaise: number | null;
  draftFeeMode: FlatFeeMode;
  draftFeeOverridePaise: number | null;
}): FlatPropagationPreview {
  const {
    flatNumber,
    currentIstMonth,
    applyToCurrentMonth,
    defaultMonthlyFeePaise,
    currentFeeOverridePaise,
    draftFeeMode,
    draftFeeOverridePaise,
  } = params;

  const nextIstMonth = addMonthsYm(currentIstMonth, 1);
  const previousIstMonth = addMonthsYm(currentIstMonth, -1);

  const effectiveStartMonth = applyToCurrentMonth ? currentIstMonth : nextIstMonth;
  const frozenThroughMonth = applyToCurrentMonth ? previousIstMonth : currentIstMonth;

  const effectiveStartLabel = formatYearMonthLabel(effectiveStartMonth);
  const frozenThroughLabel = formatYearMonthLabel(frozenThroughMonth);

  const currentEffective =
    currentFeeOverridePaise !== null ? currentFeeOverridePaise : defaultMonthlyFeePaise;
  const draftEffective =
    draftFeeMode === 'default'
      ? defaultMonthlyFeePaise
      : (draftFeeOverridePaise ?? currentEffective);

  const feePhrase =
    draftEffective !== currentEffective
      ? ` (${formatPaiseToInr(currentEffective)} → ${formatPaiseToInr(draftEffective)})`
      : '';

  const headline = applyToCurrentMonth
    ? `Flat ${flatNumber} updates apply to current month (${effectiveStartLabel} / ${effectiveStartMonth}) and all future months${feePhrase}.`
    : `Flat ${flatNumber} updates apply starting next month (${effectiveStartLabel} / ${effectiveStartMonth}) and all future months${feePhrase}.`;

  const bullets: string[] = [
    applyToCurrentMonth
      ? `Effective start month: ${effectiveStartLabel} (${effectiveStartMonth}) and onward (including any prepaid future months already materialized).`
      : `Effective start month: ${effectiveStartLabel} (${effectiveStartMonth}) and onward; the current month (${formatYearMonthLabel(currentIstMonth)} / ${currentIstMonth}) stays on the previous flat values.`,
    `Historical freeze: prior months through ${frozenThroughLabel} (${frozenThroughMonth}) are automatically backfilled and frozen at their pre-edit values.`,
    'Manual single-month due overrides (override_reason) keep their custom due amount and exempt status, while resident name and occupancy snapshots refresh.',
    'Rollback safety: if a fee reduction would fall below payments already allocated to an affected month, the entire update rolls back safely with no partial changes.',
  ];

  return {
    effectiveStartMonth,
    effectiveStartLabel,
    frozenThroughMonth,
    frozenThroughLabel,
    headline,
    bullets,
  };
}

/** Maps a PostgREST / PostgreSQL RPC error from `admin_update_flat` into clear UI text. */
export function mapFlatRpcError(error: FlatRpcErrorLike | null | undefined): string {
  const message = error?.message?.trim() ?? '';
  if (!message) {
    return 'Unable to save flat changes right now. Please try again.';
  }
  if (/Cannot reduce due for flat/i.test(message)) {
    return `Update rolled back safely: ${message}. Raise the fee or adjust allocations first.`;
  }
  if (/Forbidden|Admin role required/i.test(message)) {
    return 'Only active administrators may update flat configuration.';
  }
  return message;
}
