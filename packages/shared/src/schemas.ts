import { z } from 'zod';
import {
  APK_RELEASES_URL_PREFIX,
  MAX_AI_ENTRIES,
  MAX_AMOUNT_PAISE,
  MAX_REQUESTED_FLAT_LENGTH,
  MAX_REQUESTED_NAME_LENGTH,
  MAX_TEXT_INPUT_CHARS,
  MIN_AMOUNT_PAISE,
} from './constants.js';
import { isValidIsoDate, isValidYearMonth } from './dates.js';
import { parseInrStringToPaise } from './money.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VOICE_PATH_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.m4a$/;
const RECEIPT_PATH_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|jpeg|png|webp)$/;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const PINNED_APK_URL_REGEX = new RegExp(
  `^${APK_RELEASES_URL_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^\\s?#]+\\.apk$`,
);

export const UuidSchema = z.string().regex(UUID_REGEX, 'Must be a valid UUID.');

export const IsoDateSchema = z
  .string()
  .refine(isValidIsoDate, 'Must be a valid YYYY-MM-DD calendar date.');

export const YearMonthSchema = z
  .string()
  .refine(isValidYearMonth, 'Must be a valid YYYY-MM month.');

export const SafePaiseAmountSchema = z
  .number()
  .int()
  .refine(
    (n) => Number.isSafeInteger(n) && n >= MIN_AMOUNT_PAISE && n <= MAX_AMOUNT_PAISE,
    `Amount in paise must be a safe integer between ${MIN_AMOUNT_PAISE} and ${MAX_AMOUNT_PAISE}.`,
  );

export const NonNegativePaiseSchema = z
  .number()
  .int()
  .refine(
    (n) => Number.isSafeInteger(n) && n >= 0 && n <= MAX_AMOUNT_PAISE,
    `Amount in paise must be a safe integer between 0 and ${MAX_AMOUNT_PAISE}.`,
  );

export const PositiveAllocationPaiseSchema = SafePaiseAmountSchema;

export const NonZeroAllocationPaiseSchema = z
  .number()
  .int()
  .refine(
    (n) => Number.isSafeInteger(n) && n !== 0 && Math.abs(n) <= MAX_AMOUNT_PAISE,
    `Allocation paise must be a non-zero safe integer within ±${MAX_AMOUNT_PAISE}.`,
  );

export const VoiceStoragePathSchema = z
  .string()
  .refine(
    (path) => !path.includes('..') && VOICE_PATH_REGEX.test(path),
    'Voice storage path must be <uid>/<uuid>.m4a without path traversal.',
  );

export const ReceiptStoragePathSchema = z
  .string()
  .refine(
    (path) => !path.includes('..') && RECEIPT_PATH_REGEX.test(path),
    'Receipt storage path must be <uid>/<uuid>.(jpg|jpeg|png|webp) without path traversal.',
  );

export const Sha256HexSchema = z
  .string()
  .regex(SHA256_HEX_REGEX, 'SHA-256 must be 64 lowercase hexadecimal characters.');

export const PinnedApkUrlSchema = z
  .string()
  .refine(
    (url) => !url.includes('..') && !url.includes('@') && PINNED_APK_URL_REGEX.test(url),
    `APK URL must start with ${APK_RELEASES_URL_PREFIX} and end with .apk.`,
  );

export const UserRoleSchema = z.enum(['pending', 'member', 'treasurer', 'admin', 'revoked']);
export const CategoryKindSchema = z.enum(['credit', 'debit']);
export const TransactionTypeSchema = z.enum(['credit', 'debit', 'transfer']);
export const PaymentModeSchema = z.enum(['cash', 'upi_bank']);
export const TransferDirectionSchema = z.enum(['cash_to_bank', 'bank_to_cash']);

export const ParsedEntrySchema = z.object({
  entry_index: z
    .number()
    .int()
    .min(0)
    .max(MAX_AI_ENTRIES - 1),
  type: TransactionTypeSchema.nullable(),
  transfer_direction: TransferDirectionSchema.nullable(),
  amount_inr: z
    .string()
    .refine((val) => {
      try {
        parseInrStringToPaise(val);
        return true;
      } catch {
        return false;
      }
    }, 'amount_inr must be a valid INR decimal string within allowed bounds.')
    .nullable(),
  payment_mode: PaymentModeSchema.nullable(),
  category_slug: z.string().min(1).max(64).nullable(),
  description: z.string().max(500).nullable(),
  transaction_date: IsoDateSchema.nullable(),
  flat_number: z.string().min(1).max(MAX_REQUESTED_FLAT_LENGTH).nullable(),
  maintenance_months: z.array(YearMonthSchema).max(24),
  confidence: z.number().min(0).max(1),
  ambiguity_notes: z.string().max(500).nullable(),
});

export const ParseEntryRequestSchema = z
  .object({
    client_request_id: UuidSchema,
    input_mode: z.enum(['voice', 'text']),
    audio_storage_path: VoiceStoragePathSchema.optional(),
    raw_text_input: z.string().trim().min(1).max(MAX_TEXT_INPUT_CHARS).optional(),
    reference_date_ist: IsoDateSchema,
  })
  .superRefine((val, ctx) => {
    if (val.input_mode === 'voice') {
      if (!val.audio_storage_path) {
        ctx.addIssue({
          code: 'custom',
          path: ['audio_storage_path'],
          message: 'audio_storage_path is required when input_mode is voice.',
        });
      }
      if (val.raw_text_input !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['raw_text_input'],
          message: 'raw_text_input must be omitted when input_mode is voice.',
        });
      }
      return;
    }

    if (!val.raw_text_input) {
      ctx.addIssue({
        code: 'custom',
        path: ['raw_text_input'],
        message: 'raw_text_input is required when input_mode is text.',
      });
    }
    if (val.audio_storage_path !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['audio_storage_path'],
        message: 'audio_storage_path must be omitted when input_mode is text.',
      });
    }
  });

export const ParseEntryResponseSchema = z.object({
  ai_parse_log_id: UuidSchema,
  transcript: z.string(),
  parse_warnings: z.array(z.string()),
  entries: z.array(ParsedEntrySchema).min(1).max(MAX_AI_ENTRIES),
  confirmed_entry_indices: z.array(
    z
      .number()
      .int()
      .min(0)
      .max(MAX_AI_ENTRIES - 1),
  ),
  skipped_entry_indices: z.array(
    z
      .number()
      .int()
      .min(0)
      .max(MAX_AI_ENTRIES - 1),
  ),
});

export const MaintenanceAllocationSchema = z.object({
  flat_id: UuidSchema,
  billing_month: YearMonthSchema,
  amount_paise: NonZeroAllocationPaiseSchema,
});

export const PositiveMaintenanceAllocationSchema = z.object({
  flat_id: UuidSchema,
  billing_month: YearMonthSchema,
  amount_paise: PositiveAllocationPaiseSchema,
});

export const CreateTransactionInputSchema = z
  .object({
    client_request_id: UuidSchema,
    type: TransactionTypeSchema,
    transfer_direction: TransferDirectionSchema.nullable(),
    payment_mode: PaymentModeSchema.nullable(),
    amount_paise: SafePaiseAmountSchema,
    category_id: UuidSchema.nullable(),
    description: z.string().trim().min(1).max(500),
    transaction_date: IsoDateSchema,
    receipt_storage_path: ReceiptStoragePathSchema.nullable().optional(),
    allocations: z.array(PositiveMaintenanceAllocationSchema).default([]),
    ai_parse_log_id: UuidSchema.nullable().optional(),
    ai_parse_entry_index: z
      .number()
      .int()
      .min(0)
      .max(MAX_AI_ENTRIES - 1)
      .nullable()
      .optional(),
    confirmed_diff: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.type === 'transfer') {
      if (val.transfer_direction === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['transfer_direction'],
          message: 'transfer_direction is required for transfer transactions.',
        });
      }
      if (val.payment_mode !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['payment_mode'],
          message: 'payment_mode must be null for transfer transactions.',
        });
      }
      if (val.category_id !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['category_id'],
          message: 'category_id must be null for transfer transactions.',
        });
      }
      if (val.allocations.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['allocations'],
          message: 'allocations must be empty for transfer transactions.',
        });
      }
    } else {
      if (val.transfer_direction !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['transfer_direction'],
          message: 'transfer_direction must be null for credit/debit transactions.',
        });
      }
      if (val.payment_mode === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['payment_mode'],
          message: 'payment_mode is required for credit/debit transactions.',
        });
      }
      if (val.category_id === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['category_id'],
          message: 'category_id is required for credit/debit transactions.',
        });
      }
      if (val.allocations.length > 0) {
        if (val.type !== 'credit') {
          ctx.addIssue({
            code: 'custom',
            path: ['allocations'],
            message: 'Positive maintenance allocations are only permitted on credit transactions.',
          });
        }
        const flatIds = new Set(val.allocations.map((a) => a.flat_id));
        if (flatIds.size !== 1) {
          ctx.addIssue({
            code: 'custom',
            path: ['allocations'],
            message: 'All allocations in a transaction must target exactly one flat_id.',
          });
        }
        const months = new Set(val.allocations.map((a) => a.billing_month));
        if (months.size !== val.allocations.length) {
          ctx.addIssue({
            code: 'custom',
            path: ['allocations'],
            message: 'Duplicate billing_month entries are not allowed within one transaction.',
          });
        }
        const sumPaise = val.allocations.reduce((acc, a) => acc + a.amount_paise, 0);
        if (sumPaise !== val.amount_paise) {
          ctx.addIssue({
            code: 'custom',
            path: ['allocations'],
            message: 'Sum of allocation amounts must equal transaction amount_paise.',
          });
        }
      }
    }

    const hasLogId = val.ai_parse_log_id !== undefined && val.ai_parse_log_id !== null;
    const hasEntryIdx = val.ai_parse_entry_index !== undefined && val.ai_parse_entry_index !== null;
    if (hasLogId !== hasEntryIdx) {
      ctx.addIssue({
        code: 'custom',
        path: ['ai_parse_entry_index'],
        message: 'ai_parse_log_id and ai_parse_entry_index must be provided together.',
      });
    }
  });

export const LedgerCursorSchema = z.object({
  transaction_date: IsoDateSchema,
  created_at: z.string().min(1),
  id: UuidSchema,
});

export const LedgerFilterSchema = z
  .object({
    date_from: IsoDateSchema.optional(),
    date_to: IsoDateSchema.optional(),
    month: YearMonthSchema.optional(),
    type: TransactionTypeSchema.optional(),
    payment_mode: PaymentModeSchema.optional(),
    category_id: UuidSchema.optional(),
    flat_id: UuidSchema.optional(),
    search: z.string().trim().max(100).optional(),
    is_flagged: z.boolean().optional(),
    include_deleted: z.boolean().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.date_from && val.date_to && val.date_from > val.date_to) {
      ctx.addIssue({
        code: 'custom',
        path: ['date_to'],
        message: 'date_to must be on or after date_from.',
      });
    }
  });

export const AppVersionResponseSchema = z.object({
  latest_apk_version_code: z.number().int().min(1),
  latest_apk_version_name: z.string().trim().min(1).max(40),
  latest_apk_url: PinnedApkUrlSchema,
  latest_apk_sha256: Sha256HexSchema,
  release_notes: z.string().max(2000),
});

export const SubmitAccessRequestSchema = z.object({
  requested_name: z.string().trim().max(MAX_REQUESTED_NAME_LENGTH).nullable(),
  requested_flat_number: z.string().trim().max(MAX_REQUESTED_FLAT_LENGTH).nullable(),
});

export const AdminUpdateSettingsPatchSchema = z.object({
  opening_cash_paise: NonNegativePaiseSchema.optional(),
  opening_bank_paise: NonNegativePaiseSchema.optional(),
  opening_balance_date: IsoDateSchema.optional(),
  default_monthly_fee_paise: NonNegativePaiseSchema.optional(),
  billing_start_month: YearMonthSchema.optional(),
  high_amount_warning_paise: NonNegativePaiseSchema.optional(),
});

export const AdminUpdateFlatPatchSchema = z.object({
  resident_name: z.string().trim().min(1).max(MAX_REQUESTED_NAME_LENGTH).optional(),
  is_vacant: z.boolean().optional(),
  fee_override_paise: NonNegativePaiseSchema.nullable().optional(),
  sort_order: z.number().int().min(1).max(100).optional(),
});
