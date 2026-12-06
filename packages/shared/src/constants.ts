export const ACCOUNTING_TIMEZONE = 'Asia/Kolkata' as const;

export const MIN_AMOUNT_PAISE = 1 as const;
export const MAX_AMOUNT_PAISE = 1_000_000_000 as const; // ₹1,00,00,000
export const DEFAULT_HIGH_AMOUNT_WARNING_PAISE = 2_500_000 as const; // ₹25,000

export const MAX_ADVANCE_MONTHS = 12 as const;
export const TREASURER_UNDO_WINDOW_SECONDS = 120 as const;
export const TREASURER_GRACE_DAYS = 7 as const;
export const MAX_AI_ENTRIES = 10 as const;
export const SIGNED_URL_TTL_SECONDS = 300 as const;

export const STORAGE_OBJECT_NOT_FOUND = 'STORAGE_OBJECT_NOT_FOUND' as const;
export const APK_RELEASES_URL_PREFIX =
  'https://github.com/akkolluru/Building-Management/releases/download/' as const;

export const FLAT_COUNT = 20 as const;
export const MAX_REQUESTED_NAME_LENGTH = 100 as const;
export const MAX_REQUESTED_FLAT_LENGTH = 20 as const;
export const MAX_TEXT_INPUT_CHARS = 1000 as const;
export const AI_CONFIDENCE_THRESHOLD = 0.75 as const;
export const AI_RATE_LIMIT_PER_MINUTE = 10 as const;
export const AI_RATE_LIMIT_PER_DAY = 100 as const;
export const MAX_RECEIPT_BYTES = 1_048_576 as const;
export const MAX_VOICE_BYTES = 2_097_152 as const;

export const SYSTEM_CATEGORY_SLUGS = {
  MONTHLY_MAINTENANCE: 'monthly_maintenance',
  MAINTENANCE_REFUND: 'maintenance_refund',
} as const;
