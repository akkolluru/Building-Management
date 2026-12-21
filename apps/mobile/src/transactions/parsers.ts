import {
  type AppSettingsRow,
  CategoryKindSchema,
  type CategoryRow,
  type CreateTransactionReplayResultDto,
  type FlatOpenDueDto,
  type FlatRow,
  IsoDateSchema,
  NonNegativePaiseSchema,
  PaymentModeSchema,
  SafePaiseAmountSchema,
  TransactionTypeSchema,
  TransferDirectionSchema,
  UuidSchema,
  YearMonthSchema,
} from '@repo/shared';
import { z } from 'zod';

export const FlatOpenDueSchema = z.object({
  flat_id: UuidSchema,
  billing_month: YearMonthSchema,
  due_paise: z.number().int().safe().min(0),
  net_paid_paise: z.number().int().safe(),
  pending_paise: z.number().int().safe().min(0),
  is_vacant: z.boolean(),
  is_exempt: z.boolean(),
});

export const CategoryRowSchema = z.object({
  id: UuidSchema,
  slug: z.string().min(1),
  name: z.string().min(1),
  kind: CategoryKindSchema,
  is_system: z.boolean(),
  is_active: z.boolean(),
  sort_order: z.number().int(),
});

export const FlatRowSchema = z.object({
  id: UuidSchema,
  flat_number: z.string().min(1),
  resident_name: z.string(),
  is_vacant: z.boolean(),
  fee_override_paise: NonNegativePaiseSchema.nullable(),
  sort_order: z.number().int(),
  updated_at: z.string().min(1),
});

export const AppSettingsRowSchema = z.object({
  id: z.literal(1),
  opening_cash_paise: NonNegativePaiseSchema,
  opening_bank_paise: NonNegativePaiseSchema,
  opening_balance_date: IsoDateSchema,
  default_monthly_fee_paise: NonNegativePaiseSchema,
  billing_start_month: YearMonthSchema,
  high_amount_warning_paise: NonNegativePaiseSchema,
  updated_at: z.string().min(1),
});

const MaintenanceAllocationRowSchema = z.object({
  id: UuidSchema,
  transaction_id: UuidSchema,
  flat_id: UuidSchema,
  billing_month: YearMonthSchema,
  amount_paise: z.number().int().safe(),
});

const TransactionResultRowSchema = z.object({
  id: UuidSchema,
  client_request_id: UuidSchema,
  type: TransactionTypeSchema,
  transfer_direction: TransferDirectionSchema.nullable(),
  payment_mode: PaymentModeSchema.nullable(),
  amount_paise: SafePaiseAmountSchema,
  category_id: UuidSchema.nullable(),
  description: z.string(),
  transaction_date: IsoDateSchema,
  receipt_storage_path: z.string().nullable(),
  ai_parse_log_id: UuidSchema.nullable(),
  ai_parse_entry_index: z.number().int().nullable(),
  is_flagged: z.boolean(),
  flag_note: z.string().nullable(),
  flagged_by: UuidSchema.nullable(),
  flagged_at: z.string().nullable(),
  deleted_at: z.string().nullable(),
  deleted_by: UuidSchema.nullable().optional(),
  delete_reason: z.string().nullable().optional(),
  version: z.number().int().min(1),
  created_by: UuidSchema,
  created_at: z.string().min(1),
  updated_by: UuidSchema,
  updated_at: z.string().min(1),
});

export const CreateTransactionReplayResultSchema = z.object({
  id: UuidSchema,
  version: z.number().int().min(1),
  is_duplicate: z.boolean(),
  is_deleted: z.boolean(),
  transaction: TransactionResultRowSchema.optional(),
  allocations: z.array(MaintenanceAllocationRowSchema).optional(),
});

export const OfflineManualDraftPayloadSchema = z.object({
  kind: z.literal('manual_form'),
  type: TransactionTypeSchema,
  transfer_direction: TransferDirectionSchema.nullable(),
  payment_mode: PaymentModeSchema.nullable(),
  amount_paise: SafePaiseAmountSchema,
  category_id: UuidSchema.nullable(),
  category_slug: z.string().min(1).nullable(),
  description: z.string().trim().min(1).max(500),
  transaction_date: IsoDateSchema,
  flat_id: UuidSchema.nullable(),
  spoken_months: z.array(YearMonthSchema),
  receipt_storage_path: z.string().nullable(),
  local_receipt_uri: z.string().nullable(),
});

export type OfflineManualDraftPayload = z.infer<typeof OfflineManualDraftPayloadSchema>;

/** Parses untrusted response from `public.get_flat_open_dues(p_flat_id)`. */
export function parseFlatOpenDues(raw: unknown): FlatOpenDueDto[] {
  const parsed = z.array(FlatOpenDueSchema).safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid get_flat_open_dues() payload: ${parsed.error.message}`);
  }
  return parsed.data;
}

/** Parses untrusted rows from `public.categories`. */
export function parseCategories(raw: unknown): CategoryRow[] {
  const parsed = z.array(CategoryRowSchema).safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid categories payload: ${parsed.error.message}`);
  }
  return parsed.data;
}

/** Parses untrusted rows from `public.flats`. */
export function parseFlats(raw: unknown): FlatRow[] {
  const parsed = z.array(FlatRowSchema).safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid flats payload: ${parsed.error.message}`);
  }
  return parsed.data;
}

/** Parses untrusted singleton row from `public.app_settings`. */
export function parseAppSettings(raw: unknown): AppSettingsRow {
  const parsed = AppSettingsRowSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid app_settings payload: ${parsed.error.message}`);
  }
  return parsed.data;
}

/** Parses untrusted RPC response from `public.create_transaction(...)`. */
export function parseCreateTransactionResult(raw: unknown): CreateTransactionReplayResultDto {
  const parsed = CreateTransactionReplayResultSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid create_transaction() payload: ${parsed.error.message}`);
  }

  const data = parsed.data;
  const result: CreateTransactionReplayResultDto = {
    id: data.id,
    version: data.version,
    is_duplicate: data.is_duplicate,
    is_deleted: data.is_deleted,
  };

  if (data.transaction !== undefined) {
    result.transaction = {
      ...data.transaction,
      deleted_by: data.transaction.deleted_by ?? null,
      delete_reason: data.transaction.delete_reason ?? null,
    };
  }

  if (data.allocations !== undefined) {
    result.allocations = data.allocations;
  }

  return result;
}

/** Parses an offline manual-form draft payload stored in `pending_draft_entries.edited_payload`. */
export function parseOfflineManualDraftPayload(raw: unknown): OfflineManualDraftPayload {
  const parsed = OfflineManualDraftPayloadSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid offline manual draft payload: ${parsed.error.message}`);
  }
  return parsed.data;
}
