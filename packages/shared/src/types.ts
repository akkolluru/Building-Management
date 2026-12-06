export type UserRole = 'pending' | 'member' | 'treasurer' | 'admin' | 'revoked';
export type ActiveUserRole = 'member' | 'treasurer' | 'admin';
export type CategoryKind = 'credit' | 'debit';
export type TransactionType = 'credit' | 'debit' | 'transfer';
export type PaymentMode = 'cash' | 'upi_bank';
export type TransferDirection = 'cash_to_bank' | 'bank_to_cash';
export type AiInputMode = 'voice' | 'text';
export type AiParseStatus = 'parsed' | 'failed' | 'partially_confirmed' | 'confirmed' | 'discarded';
export type FlatMaintenanceStatus = 'Exempt' | 'Paid' | 'Partial' | 'Pending';

export type AuditEntityType =
  | 'transaction'
  | 'app_settings'
  | 'app_release_config'
  | 'flat'
  | 'category'
  | 'user'
  | 'monthly_due';

export type AuditAction =
  | 'flag'
  | 'dismiss_flag'
  | 'attach_receipt'
  | 'treasurer_undo'
  | 'edit'
  | 'soft_delete'
  | 'restore'
  | 'maintenance_refund'
  | 'settings_update'
  | 'release_config_update'
  | 'flat_update'
  | 'category_create'
  | 'category_update'
  | 'monthly_due_override'
  | 'user_approve'
  | 'user_update'
  | 'role_change'
  | 'user_revoke';

/** 1. Private bootstrap table row (zero client RLS policies). */
export interface InternalBootstrapConfigRow {
  id: 1;
  initial_admin_email: string;
  created_at: string;
}

/** 2. Singleton apartment financial settings row. */
export interface AppSettingsRow {
  id: 1;
  opening_cash_paise: number;
  opening_bank_paise: number;
  opening_balance_date: string;
  default_monthly_fee_paise: number;
  billing_start_month: string;
  high_amount_warning_paise: number;
  updated_at: string;
}

/** 3. Public APK release metadata singleton row. */
export interface AppReleaseConfigRow {
  id: 1;
  latest_apk_version_code: number;
  latest_apk_version_name: string;
  latest_apk_url: string;
  latest_apk_sha256: string;
  release_notes: string;
  updated_by: string | null;
  updated_at: string;
}

/** 4. Apartment flat master row (20 flats). */
export interface FlatRow {
  id: string;
  flat_number: string;
  resident_name: string;
  is_vacant: boolean;
  fee_override_paise: number | null;
  sort_order: number;
  updated_at: string;
}

/** 5. Application user row mirroring auth.users. */
export interface UserRow {
  id: string;
  email: string;
  full_name: string;
  requested_name: string | null;
  requested_flat_number: string | null;
  role: UserRole;
  flat_id: string | null;
  revoked_at: string | null;
  created_at: string;
}

/** 6. Income/expense category row. */
export interface CategoryRow {
  id: string;
  slug: string;
  name: string;
  kind: CategoryKind;
  is_system: boolean;
  is_active: boolean;
  sort_order: number;
}

/** 7. Ledger transaction row. */
export interface TransactionRow {
  id: string;
  client_request_id: string;
  type: TransactionType;
  transfer_direction: TransferDirection | null;
  payment_mode: PaymentMode | null;
  amount_paise: number;
  category_id: string | null;
  description: string;
  transaction_date: string;
  receipt_storage_path: string | null;
  ai_parse_log_id: string | null;
  ai_parse_entry_index: number | null;
  is_flagged: boolean;
  flag_note: string | null;
  flagged_by: string | null;
  flagged_at: string | null;
  deleted_at: string | null;
  deleted_by: string | null;
  delete_reason: string | null;
  version: number;
  created_by: string;
  created_at: string;
  updated_by: string;
  updated_at: string;
}

/** 8. Materialized monthly maintenance snapshot row. */
export interface MaintenanceMonthlyDueRow {
  id: string;
  flat_id: string;
  billing_month: string;
  due_paise: number;
  is_vacant: boolean;
  is_exempt: boolean;
  resident_name_snapshot: string;
  override_reason: string | null;
  updated_by: string | null;
  updated_at: string;
}

/** 9. Allocation mapping a maintenance credit or refund to a (flat_id, billing_month). */
export interface MaintenanceAllocationRow {
  id: string;
  transaction_id: string;
  flat_id: string;
  billing_month: string;
  amount_paise: number;
}

/** 10. AI voice/text parsing audit & idempotency row. */
export interface AiParseLogRow {
  id: string;
  client_request_id: string;
  input_mode: AiInputMode;
  status: AiParseStatus;
  parsed_entry_count: number;
  audio_storage_path: string | null;
  audio_purged_at: string | null;
  raw_text_input: string | null;
  transcript: string | null;
  raw_ai_response: unknown | null;
  final_confirmed_diff: Record<string, unknown> | null;
  skipped_entry_indices: number[];
  model_name: string | null;
  latency_ms: number | null;
  error_message: string | null;
  created_by: string;
  created_at: string;
}

/** 11. Append-only audit log row. */
export interface AuditLogRow {
  id: string;
  entity_type: AuditEntityType;
  entity_id: string;
  action: AuditAction;
  reason: string;
  before_json: Record<string, unknown> | null;
  after_json: Record<string, unknown> | null;
  actor_id: string;
  created_at: string;
}

/**
 * JSONB partial-update patch contracts.
 * Keys present with `null` explicitly clear nullable SQL columns (`p_patch ? 'field'`);
 * omitted (`undefined`) keys leave existing SQL values untouched.
 */
export interface AdminUpdateSettingsPatch {
  opening_cash_paise?: number;
  opening_bank_paise?: number;
  opening_balance_date?: string;
  default_monthly_fee_paise?: number;
  billing_start_month?: string;
  high_amount_warning_paise?: number;
}

export interface AdminUpdateFlatPatch {
  resident_name?: string;
  is_vacant?: boolean;
  fee_override_paise?: number | null;
  sort_order?: number;
}

export interface AdminManageCategoryPayload {
  id?: string;
  slug?: string;
  name?: string;
  kind?: CategoryKind;
  is_active?: boolean;
  sort_order?: number;
}

export interface AdminEditTransactionFieldsPatch {
  type?: TransactionType;
  transfer_direction?: TransferDirection | null;
  payment_mode?: PaymentMode | null;
  amount_paise?: number;
  category_id?: string | null;
  description?: string;
  transaction_date?: string;
}

export interface AdminManageUserInput {
  p_target_user_id: string;
  p_role: UserRole;
  p_flat_id: string | null;
  p_full_name?: string;
  p_reason: string;
}

/** Keyset cursor for (transaction_date DESC, created_at DESC, id DESC) pagination. */
export interface LedgerCursor {
  transaction_date: string;
  created_at: string;
  id: string;
}

export interface LedgerFilter {
  date_from?: string | undefined;
  date_to?: string | undefined;
  month?: string | undefined;
  type?: TransactionType | undefined;
  payment_mode?: PaymentMode | undefined;
  category_id?: string | undefined;
  flat_id?: string | undefined;
  search?: string | undefined;
  is_flagged?: boolean | undefined;
  include_deleted?: boolean | undefined;
}

export interface MaintenanceAllocationInput {
  flat_id: string;
  billing_month: string;
  amount_paise: number;
}

export interface ActiveUserDisplayNameDto {
  id: string;
  full_name: string;
  role: ActiveUserRole;
}

export interface LiveBalancesDto {
  cash_paise: number;
  bank_paise: number;
  total_paise: number;
  has_negative_cash: boolean;
  has_negative_bank: boolean;
  as_of_date: string;
}

export interface FlatMaintenanceGridRowDto {
  flat_id: string;
  flat_number: string;
  sort_order: number;
  resident_name_snapshot: string;
  is_vacant: boolean;
  due_paise: number;
  net_paid_paise: number;
  flat_collected_paise: number;
  flat_pending_paise: number;
  is_exempt: boolean;
  status: FlatMaintenanceStatus;
  cumulative_arrears_paise: number;
}

export interface FlatMaintenanceGridDto {
  billing_month: string;
  rows: FlatMaintenanceGridRowDto[];
  total_due_paise: number;
  total_collected_paise: number;
  total_pending_dues_paise: number;
  collection_rate_percent: number | null;
  total_cumulative_arrears_paise: number;
}

export interface FlatOpenDueDto {
  flat_id: string;
  billing_month: string;
  due_paise: number;
  net_paid_paise: number;
  pending_paise: number;
  is_vacant: boolean;
  is_exempt: boolean;
}

export interface MonthlySummaryCategoryTotalDto {
  category_id: string;
  slug: string;
  name: string;
  kind: CategoryKind;
  total_paise: number;
}

export interface MonthlySummaryDto {
  month: string;
  is_partial_inception: boolean;
  period_start_date: string;
  period_end_date: string;
  opening_cash_paise: number;
  opening_bank_paise: number;
  opening_total_paise: number;
  credits_cash_paise: number;
  credits_bank_paise: number;
  total_credits_paise: number;
  debits_cash_paise: number;
  debits_bank_paise: number;
  total_debits_paise: number;
  transfers_cash_to_bank_paise: number;
  transfers_bank_to_cash_paise: number;
  closing_cash_paise: number;
  closing_bank_paise: number;
  closing_total_paise: number;
  category_totals: MonthlySummaryCategoryTotalDto[];
  reconciliation: {
    cash_maintenance_credits_paise: number;
    cash_maintenance_refunds_paise: number;
    net_cash_maintenance_paise: number;
    in_month_for_month_net_paise: number;
    in_month_for_other_months_net_paise: number;
    in_month_for_prior_months_net_paise: number;
    in_month_for_future_months_net_paise: number;
    other_months_for_month_net_paise: number;
    prior_months_for_month_net_paise: number;
    future_months_for_month_net_paise: number;
    table_net_collected_paise: number;
  };
  post_month_adjustments_detected: boolean | null;
}

export interface CreateTransactionReplayResultDto {
  id: string;
  version: number;
  is_duplicate: boolean;
  is_deleted: boolean;
  transaction?: Omit<TransactionRow, 'deleted_by' | 'delete_reason'> | TransactionRow;
  allocations?: MaintenanceAllocationRow[];
}

export interface ParsedEntryDto {
  entry_index: number;
  type: TransactionType | null;
  transfer_direction: TransferDirection | null;
  amount_inr: string | null;
  payment_mode: PaymentMode | null;
  category_slug: string | null;
  description: string | null;
  transaction_date: string | null;
  flat_number: string | null;
  maintenance_months: string[];
  confidence: number;
  ambiguity_notes: string | null;
}

export interface ParseEntryRequestDto {
  client_request_id: string;
  input_mode: AiInputMode;
  audio_storage_path?: string | undefined;
  raw_text_input?: string | undefined;
  reference_date_ist: string;
}

export interface ParseEntryResponseDto {
  ai_parse_log_id: string;
  transcript: string;
  parse_warnings: string[];
  entries: ParsedEntryDto[];
  confirmed_entry_indices: number[];
  skipped_entry_indices: number[];
}

export interface AppVersionResponseDto {
  latest_apk_version_code: number;
  latest_apk_version_name: string;
  latest_apk_url: string;
  latest_apk_sha256: string;
  release_notes: string;
}
