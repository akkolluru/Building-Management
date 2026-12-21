import {
  type AdminUpdateSettingsPatch,
  AdminUpdateSettingsPatchSchema,
  type AppSettingsRow,
  addMonthsYm,
  formatPaiseToInr,
  isValidIsoDate,
  isValidYearMonth,
  MoneyValidationError,
  paiseToDecimalString,
  parseInrStringToPaise,
} from '@repo/shared';

export const MAX_SETTINGS_REASON_LENGTH = 500;

export interface SettingsFormValues {
  openingCashInr: string;
  openingBankInr: string;
  openingBalanceDate: string;
  defaultMonthlyFeeInr: string;
  billingStartMonth: string;
  highAmountWarningInr: string;
  applyToCurrentMonth: boolean;
  reason: string;
}

export type SettingsFieldName =
  | 'openingCashInr'
  | 'openingBankInr'
  | 'openingBalanceDate'
  | 'defaultMonthlyFeeInr'
  | 'billingStartMonth'
  | 'highAmountWarningInr'
  | 'reason';

export type SettingsFieldErrors = Partial<Record<SettingsFieldName, string>>;

export type NonNegativeInrParseResult = { ok: true; paise: number } | { ok: false; error: string };

export type SettingsValidationResult =
  | {
      ok: true;
      patch: AdminUpdateSettingsPatch;
      applyToCurrentMonth: boolean;
      reason: string;
      defaultFeeChanged: boolean;
    }
  | {
      ok: false;
      fieldErrors: SettingsFieldErrors;
      firstInvalidField: SettingsFieldName | null;
      summaryError: string;
    };

export interface FeePropagationPreview {
  effectiveStartMonth: string;
  effectiveStartLabel: string;
  frozenThroughMonth: string;
  frozenThroughLabel: string;
  headline: string;
  bullets: string[];
}

export interface SettingsRpcErrorLike {
  code?: string | undefined;
  message?: string | undefined;
}

const ZERO_INR_PATTERN = /^0+(?:\.0{1,2})?$/;

const MONTH_LABEL_FORMATTER = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'UTC',
  month: 'short',
  year: 'numeric',
});

/**
 * Formats a validated `YYYY-MM` string into a human-readable month label (e.g. "Dec 2026")
 * without local OS timezone drift.
 */
export function formatYearMonthLabel(ym: string): string {
  if (!isValidYearMonth(ym)) {
    return ym;
  }
  const year = Number(ym.slice(0, 4));
  const month = Number(ym.slice(5, 7));
  const utcDate = new Date(Date.UTC(year, month - 1, 15, 12, 0, 0));
  return MONTH_LABEL_FORMATTER.format(utcDate);
}

/**
 * Parses a non-negative INR decimal string into integer paise without floating-point math.
 * Accepts exact zero (`0`, `0.0`, `0.00`) and delegates all positive values to `parseInrStringToPaise`.
 */
export function parseNonNegativeInrStringToPaise(input: string): NonNegativeInrParseResult {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      error: 'Enter an amount in rupees (e.g., 0, 2500, or 2500.50).',
    };
  }

  if (ZERO_INR_PATTERN.test(trimmed)) {
    return { ok: true, paise: 0 };
  }

  try {
    const paise = parseInrStringToPaise(trimmed);
    return { ok: true, paise };
  } catch (err) {
    if (err instanceof MoneyValidationError && err.code === 'AMOUNT_OUT_OF_RANGE') {
      return {
        ok: false,
        error: 'Amount must be between ₹0 and ₹1,00,00,000.',
      };
    }
    return {
      ok: false,
      error: 'Enter a valid non-negative rupee amount with up to 2 decimal places (e.g., 2500.50).',
    };
  }
}

/** Converts a persisted `app_settings` row into editable decimal-string form state. */
export function settingsRowToFormValues(settings: AppSettingsRow): SettingsFormValues {
  return {
    openingCashInr: paiseToDecimalString(settings.opening_cash_paise),
    openingBankInr: paiseToDecimalString(settings.opening_bank_paise),
    openingBalanceDate: settings.opening_balance_date,
    defaultMonthlyFeeInr: paiseToDecimalString(settings.default_monthly_fee_paise),
    billingStartMonth: settings.billing_start_month,
    highAmountWarningInr: paiseToDecimalString(settings.high_amount_warning_paise),
    applyToCurrentMonth: false,
    reason: '',
  };
}

/** Validates a single settings form field against deterministic client rules. */
export function validateSettingsField(
  field: SettingsFieldName,
  value: string,
  todayIst: string,
): string | null {
  switch (field) {
    case 'openingCashInr':
    case 'openingBankInr':
    case 'defaultMonthlyFeeInr':
    case 'highAmountWarningInr': {
      const parsed = parseNonNegativeInrStringToPaise(value);
      return parsed.ok ? null : parsed.error;
    }
    case 'openingBalanceDate': {
      const trimmed = value.trim();
      if (!isValidIsoDate(trimmed)) {
        return 'Enter a valid date in YYYY-MM-DD format.';
      }
      if (trimmed > todayIst) {
        return `Opening balance date cannot be in the future (today in IST is ${todayIst}).`;
      }
      return null;
    }
    case 'billingStartMonth': {
      const trimmed = value.trim();
      if (!isValidYearMonth(trimmed)) {
        return 'Enter a valid month in YYYY-MM format (e.g., 2026-12).';
      }
      const year = Number(trimmed.slice(0, 4));
      if (!Number.isInteger(year) || year < 1970 || year > 2100) {
        return 'Billing start month year must be between 1970 and 2100.';
      }
      return null;
    }
    case 'reason': {
      const trimmed = value.trim();
      if (trimmed.length === 0) {
        return 'A brief audit reason is required to save settings changes.';
      }
      if (trimmed.length > MAX_SETTINGS_REASON_LENGTH) {
        return `Reason must be ${MAX_SETTINGS_REASON_LENGTH} characters or fewer.`;
      }
      return null;
    }
  }
}

const VALIDATION_FIELD_ORDER: readonly SettingsFieldName[] = [
  'openingCashInr',
  'openingBankInr',
  'openingBalanceDate',
  'defaultMonthlyFeeInr',
  'billingStartMonth',
  'highAmountWarningInr',
  'reason',
];

/**
 * Validates all settings form fields and constructs a minimal `AdminUpdateSettingsPatch`
 * containing only modified fields.
 */
export function validateAndBuildSettingsPatch(
  values: SettingsFormValues,
  initial: AppSettingsRow,
  todayIst: string,
): SettingsValidationResult {
  const fieldErrors: SettingsFieldErrors = {};

  for (const field of VALIDATION_FIELD_ORDER) {
    const err = validateSettingsField(field, values[field], todayIst);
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
      summaryError: 'Please fix the highlighted settings fields before saving.',
    };
  }

  const openingCash = parseNonNegativeInrStringToPaise(values.openingCashInr);
  const openingBank = parseNonNegativeInrStringToPaise(values.openingBankInr);
  const defaultMonthlyFee = parseNonNegativeInrStringToPaise(values.defaultMonthlyFeeInr);
  const highAmountWarning = parseNonNegativeInrStringToPaise(values.highAmountWarningInr);

  if (!openingCash.ok || !openingBank.ok || !defaultMonthlyFee.ok || !highAmountWarning.ok) {
    return {
      ok: false,
      fieldErrors,
      firstInvalidField: 'openingCashInr',
      summaryError: 'One or more rupee amounts could not be parsed.',
    };
  }

  const openingBalanceDate = values.openingBalanceDate.trim();
  const billingStartMonth = values.billingStartMonth.trim();
  const trimmedReason = values.reason.trim();

  const patch: AdminUpdateSettingsPatch = {};

  if (openingCash.paise !== initial.opening_cash_paise) {
    patch.opening_cash_paise = openingCash.paise;
  }
  if (openingBank.paise !== initial.opening_bank_paise) {
    patch.opening_bank_paise = openingBank.paise;
  }
  if (openingBalanceDate !== initial.opening_balance_date) {
    patch.opening_balance_date = openingBalanceDate;
  }
  if (defaultMonthlyFee.paise !== initial.default_monthly_fee_paise) {
    patch.default_monthly_fee_paise = defaultMonthlyFee.paise;
  }
  if (billingStartMonth !== initial.billing_start_month) {
    patch.billing_start_month = billingStartMonth;
  }
  if (highAmountWarning.paise !== initial.high_amount_warning_paise) {
    patch.high_amount_warning_paise = highAmountWarning.paise;
  }

  if (Object.keys(patch).length === 0) {
    return {
      ok: false,
      fieldErrors: {},
      firstInvalidField: null,
      summaryError: 'No settings have changed. Modify at least one value before saving.',
    };
  }

  const schemaCheck = AdminUpdateSettingsPatchSchema.safeParse(patch);
  if (!schemaCheck.success) {
    return {
      ok: false,
      fieldErrors: {},
      firstInvalidField: null,
      summaryError:
        schemaCheck.error.issues[0]?.message ?? 'Settings patch failed schema validation.',
    };
  }

  return {
    ok: true,
    patch,
    applyToCurrentMonth: values.applyToCurrentMonth,
    reason: trimmedReason,
    defaultFeeChanged: patch.default_monthly_fee_paise !== undefined,
  };
}

/**
 * Builds the live plain-English fee propagation preview for `p_apply_to_current_month`.
 */
export function buildFeePropagationPreview(params: {
  currentIstMonth: string;
  applyToCurrentMonth: boolean;
  currentDefaultFeePaise: number;
  draftDefaultFeePaise: number | null;
}): FeePropagationPreview {
  const { currentIstMonth, applyToCurrentMonth, currentDefaultFeePaise, draftDefaultFeePaise } =
    params;

  const nextIstMonth = addMonthsYm(currentIstMonth, 1);
  const previousIstMonth = addMonthsYm(currentIstMonth, -1);

  const effectiveStartMonth = applyToCurrentMonth ? currentIstMonth : nextIstMonth;
  const frozenThroughMonth = applyToCurrentMonth ? previousIstMonth : currentIstMonth;

  const effectiveStartLabel = formatYearMonthLabel(effectiveStartMonth);
  const frozenThroughLabel = formatYearMonthLabel(frozenThroughMonth);

  const feeChanged =
    draftDefaultFeePaise !== null && draftDefaultFeePaise !== currentDefaultFeePaise;
  const feeChangePhrase = feeChanged
    ? ` (${formatPaiseToInr(currentDefaultFeePaise)} → ${formatPaiseToInr(draftDefaultFeePaise)})`
    : '';

  const headline = applyToCurrentMonth
    ? `Applies to current month (${effectiveStartLabel} / ${effectiveStartMonth}) and all future months${feeChangePhrase}.`
    : `Applies starting next month (${effectiveStartLabel} / ${effectiveStartMonth}) and all future months${feeChangePhrase}.`;

  const bullets: string[] = [
    applyToCurrentMonth
      ? `Effective start month: ${effectiveStartLabel} (${effectiveStartMonth}) and onward (including any prepaid future months already materialized).`
      : `Effective start month: ${effectiveStartLabel} (${effectiveStartMonth}) and onward; the current month (${formatYearMonthLabel(currentIstMonth)} / ${currentIstMonth}) stays on the previous fee.`,
    `Prior months through ${frozenThroughLabel} (${frozenThroughMonth}) are automatically backfilled and frozen at their historical fees.`,
    'Per-flat custom fee overrides (fee_override_paise) and manual single-month due overrides (override_reason) are preserved untouched.',
    'Safety guard: if a fee reduction would fall below payments already allocated to an affected month, the entire update rolls back safely with no partial changes.',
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

/** Maps a PostgREST / PostgreSQL RPC error from `admin_update_settings` into clear UI text. */
export function mapSettingsRpcError(error: SettingsRpcErrorLike | null | undefined): string {
  const message = error?.message?.trim() ?? '';
  if (!message) {
    return 'Unable to save settings right now. Please try again.';
  }
  if (/Cannot reduce due for flat/i.test(message)) {
    return `Update rolled back safely: ${message}. Raise the fee or adjust allocations first.`;
  }
  if (/Cannot move opening_balance_date/i.test(message)) {
    return message;
  }
  if (/Cannot move billing_start_month/i.test(message)) {
    return message;
  }
  if (/cannot be in the future/i.test(message)) {
    return message;
  }
  if (/Forbidden|Admin role required/i.test(message)) {
    return 'Only active administrators may update apartment settings.';
  }
  return message;
}
