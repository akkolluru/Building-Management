import { MAX_AMOUNT_PAISE, MIN_AMOUNT_PAISE } from './constants.js';

export type MoneyValidationErrorCode =
  'INVALID_MONEY_FORMAT' | 'AMOUNT_OUT_OF_RANGE' | 'INVALID_PAISE_INTEGER';

/** Error thrown when rupee string parsing or paise formatting fails validation. */
export class MoneyValidationError extends Error {
  readonly code: MoneyValidationErrorCode;

  constructor(code: MoneyValidationErrorCode, message: string) {
    super(message);
    this.name = 'MoneyValidationError';
    this.code = code;
  }
}

const DECIMAL_INR_PATTERN = /^(\d+)(?:\.(\d{1,2}))?$/;

/**
 * Parses an unsigned INR decimal string into integer paise without floating-point math.
 * Rejects >2 decimal places, signs, scientific notation, empty values, and bounds outside [1, 1_000_000_000].
 */
export function parseInrStringToPaise(input: string): number {
  const trimmed = input.trim();
  const match = DECIMAL_INR_PATTERN.exec(trimmed);
  if (!match) {
    throw new MoneyValidationError(
      'INVALID_MONEY_FORMAT',
      'Amount must be a positive decimal string with at most 2 decimal places.',
    );
  }

  const wholePart = match[1]!;
  const fracPart = (match[2] ?? '').padEnd(2, '0');
  const paiseBig = BigInt(wholePart) * 100n + BigInt(fracPart);

  if (paiseBig < BigInt(MIN_AMOUNT_PAISE) || paiseBig > BigInt(MAX_AMOUNT_PAISE)) {
    throw new MoneyValidationError(
      'AMOUNT_OUT_OF_RANGE',
      `Amount must be between ${MIN_AMOUNT_PAISE} and ${MAX_AMOUNT_PAISE} paise.`,
    );
  }

  return Number(paiseBig);
}

/** Validates that a numeric value is a finite safe integer representing paise. */
export function assertSafePaiseInteger(paise: number, label = 'paise'): number {
  if (!Number.isSafeInteger(paise)) {
    throw new MoneyValidationError(
      'INVALID_PAISE_INTEGER',
      `${label} must be a finite safe integer.`,
    );
  }
  return paise;
}

const EN_IN_FORMATTER = new Intl.NumberFormat('en-IN');

export interface FormatPaiseOptions {
  alwaysShowPaise?: boolean;
}

/**
 * Formats integer paise into Indian Rupee (en-IN) display string using pure integer arithmetic.
 * Example: 1200000 -> "₹12,000", -12500050 -> "-₹1,25,000.50".
 */
export function formatPaiseToInr(paise: number, options?: FormatPaiseOptions): string {
  assertSafePaiseInteger(paise, 'paise');

  const isNegative = paise < 0;
  const absBig = isNegative ? -BigInt(paise) : BigInt(paise);
  const wholeRupees = absBig / 100n;
  const remPaise = Number(absBig % 100n);
  const groupedRupees = EN_IN_FORMATTER.format(wholeRupees);
  const showDecimals = remPaise !== 0 || options?.alwaysShowPaise === true;
  const decimalSuffix = showDecimals ? `.${String(remPaise).padStart(2, '0')}` : '';

  return `${isNegative ? '-' : ''}₹${groupedRupees}${decimalSuffix}`;
}

/** Converts non-negative integer paise back to an exact ungrouped decimal string for form editing. */
export function paiseToDecimalString(paise: number): string {
  assertSafePaiseInteger(paise, 'paise');
  if (paise < 0) {
    throw new MoneyValidationError(
      'INVALID_PAISE_INTEGER',
      'paiseToDecimalString requires a non-negative integer.',
    );
  }

  const whole = Math.trunc(paise / 100);
  const rem = paise % 100;
  if (rem === 0) {
    return String(whole);
  }
  return `${whole}.${String(rem).padStart(2, '0')}`;
}
