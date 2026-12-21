import type { AiInputMode, ParsedEntryDto, UserRole } from '@repo/shared';

export interface CachedUserProfile {
  user_id: string;
  email: string;
  full_name: string;
  role: UserRole;
  flat_id: string | null;
  cached_at_iso: string;
}

export type ReadCacheKey =
  | 'live_balances'
  | 'app_settings'
  | 'flats'
  | 'categories'
  | 'display_names'
  | 'ledger_recent'
  | `maintenance_grid:${string}`;

/** Builds a typed read-cache key for a specific YYYY-MM-01 billing month. */
export function maintenanceGridCacheKey(billingMonth: string): `maintenance_grid:${string}` {
  return `maintenance_grid:${billingMonth}`;
}

export interface ReadCacheRecord<T> {
  key: string;
  user_id: string;
  payload: T;
  updated_at_iso: string;
}

export const PENDING_DRAFT_STATUSES = [
  'captured_offline',
  'uploading',
  'parsing',
  'parsed_ready',
  'parse_failed',
  'submitting',
  'confirmed',
] as const;

export type PendingDraftStatus = (typeof PENDING_DRAFT_STATUSES)[number];

export const PENDING_DRAFT_ENTRY_STATUSES = [
  'pending',
  'submitting',
  'confirmed',
  'skipped',
] as const;

export type PendingDraftEntryStatus = (typeof PENDING_DRAFT_ENTRY_STATUSES)[number];

export interface PendingDraftRecord {
  id: string;
  user_id: string;
  client_request_id: string;
  input_mode: AiInputMode;
  status: PendingDraftStatus;
  local_audio_uri: string | null;
  audio_storage_path: string | null;
  raw_text_input: string | null;
  reference_date_ist: string;
  ai_parse_log_id: string | null;
  transcript: string | null;
  parse_warnings: string[];
  error_message: string | null;
  created_at_iso: string;
  updated_at_iso: string;
}

export interface PendingDraftEntryRecord {
  id: string;
  draft_id: string;
  user_id: string;
  entry_index: number;
  client_request_id: string;
  status: PendingDraftEntryStatus;
  parsed_entry: ParsedEntryDto;
  edited_payload: Record<string, unknown> | null;
  transaction_id: string | null;
  error_message: string | null;
  created_at_iso: string;
  updated_at_iso: string;
}

export interface MobileStoragePort {
  getReadCache<T>(userId: string, key: ReadCacheKey): Promise<ReadCacheRecord<T> | null>;
  setReadCache<T>(
    userId: string,
    key: ReadCacheKey,
    payload: T,
    updatedAtIso?: string,
  ): Promise<ReadCacheRecord<T>>;
  clearUserDrafts(userId: string): Promise<void>;
  wipeUserData(userId: string): Promise<void>;
}

export const AUTH_STATUSES = [
  'loading',
  'unauthenticated',
  'pending',
  'authenticated',
  'revoked',
] as const;

export type AuthStatus = (typeof AUTH_STATUSES)[number];

export interface AccessRequestInput {
  requestedName: string;
  requestedFlatNumber: string;
}

export interface AuthContextValue {
  status: AuthStatus;
  profile: CachedUserProfile | null;
  accessToken: string | null;
  isOfflineSession: boolean;
  signInWithGoogle: () => Promise<void>;
  signOut: () => Promise<void>;
  submitAccessRequest: (input: AccessRequestInput) => Promise<void>;
  refreshProfile: () => Promise<void>;
}

export interface AppUpdateInfo {
  available: boolean;
  versionCode: number;
  versionName: string;
  downloadUrl: string;
  sha256: string;
  releaseNotes: string;
}
