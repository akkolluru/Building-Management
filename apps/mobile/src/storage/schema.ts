import type { SqliteExecutor } from './sqlite-adapter.js';

export const DATABASE_NAME = 'apartment_ledger.db';

export const PRAGMA_INIT_SQL = 'PRAGMA journal_mode = WAL;\nPRAGMA foreign_keys = ON;';

export const CREATE_READ_CACHE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS read_cache (
  user_id TEXT NOT NULL,
  cache_key TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  updated_at_iso TEXT NOT NULL,
  PRIMARY KEY (user_id, cache_key)
);
`.trim();

export const CREATE_PENDING_DRAFTS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS pending_drafts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  client_request_id TEXT NOT NULL,
  input_mode TEXT NOT NULL,
  status TEXT NOT NULL,
  local_audio_uri TEXT,
  audio_storage_path TEXT,
  raw_text_input TEXT,
  reference_date_ist TEXT NOT NULL,
  ai_parse_log_id TEXT,
  transcript TEXT,
  parse_warnings_json TEXT NOT NULL,
  error_message TEXT,
  created_at_iso TEXT NOT NULL,
  updated_at_iso TEXT NOT NULL,
  UNIQUE (user_id, client_request_id)
);
`.trim();

export const CREATE_PENDING_DRAFTS_INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_pending_drafts_user_created
  ON pending_drafts (user_id, created_at_iso);
`.trim();

export const CREATE_PENDING_DRAFT_ENTRIES_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS pending_draft_entries (
  id TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL REFERENCES pending_drafts(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  entry_index INTEGER NOT NULL,
  client_request_id TEXT NOT NULL,
  status TEXT NOT NULL,
  parsed_entry_json TEXT NOT NULL,
  edited_payload_json TEXT,
  uploaded_receipt_path TEXT,
  local_receipt_uri TEXT,
  transaction_id TEXT,
  error_message TEXT,
  created_at_iso TEXT NOT NULL,
  updated_at_iso TEXT NOT NULL,
  UNIQUE (draft_id, entry_index)
);
`.trim();

export const CREATE_PENDING_DRAFT_ENTRIES_INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_pending_draft_entries_draft
  ON pending_draft_entries (draft_id, entry_index);
`.trim();

export const CREATE_PENDING_DRAFT_ENTRIES_USER_INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_pending_draft_entries_user
  ON pending_draft_entries (user_id);
`.trim();

export const SCHEMA_DDL_STATEMENTS: readonly string[] = [
  CREATE_READ_CACHE_TABLE_SQL,
  CREATE_PENDING_DRAFTS_TABLE_SQL,
  CREATE_PENDING_DRAFTS_INDEX_SQL,
  CREATE_PENDING_DRAFT_ENTRIES_TABLE_SQL,
  CREATE_PENDING_DRAFT_ENTRIES_INDEX_SQL,
  CREATE_PENDING_DRAFT_ENTRIES_USER_INDEX_SQL,
];

/**
 * Enables WAL mode and foreign key constraints, then idempotently creates all
 * local storage tables and indexes.
 */
export async function initializeStorageSchema(executor: SqliteExecutor): Promise<void> {
  await executor.execAsync(PRAGMA_INIT_SQL);
  for (const statement of SCHEMA_DDL_STATEMENTS) {
    await executor.execAsync(statement);
  }
}
