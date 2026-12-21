import type { AiInputMode, ParsedEntryDto } from '@repo/shared';
import {
  PENDING_DRAFT_ENTRY_STATUSES,
  PENDING_DRAFT_STATUSES,
  type PendingDraftEntryRecord,
  type PendingDraftEntryStatus,
  type PendingDraftRecord,
  type PendingDraftStatus,
  type ReadCacheKey,
  type ReadCacheRecord,
} from '../contracts/index.js';
import type { SqliteExecutor } from './sqlite-adapter.js';
import {
  StorageValidationError,
  assertNonEmptyString,
  assertValidEntryIndex,
  assertValidUserId,
} from './validation.js';

interface ReadCacheRow {
  user_id: string;
  cache_key: string;
  payload_json: string;
  updated_at_iso: string;
}

interface PendingDraftRow {
  id: string;
  user_id: string;
  client_request_id: string;
  input_mode: string;
  status: string;
  local_audio_uri: string | null;
  audio_storage_path: string | null;
  raw_text_input: string | null;
  reference_date_ist: string;
  ai_parse_log_id: string | null;
  transcript: string | null;
  parse_warnings_json: string;
  error_message: string | null;
  created_at_iso: string;
  updated_at_iso: string;
}

interface PendingDraftEntryRow {
  id: string;
  draft_id: string;
  user_id: string;
  entry_index: number;
  client_request_id: string;
  status: string;
  parsed_entry_json: string;
  edited_payload_json: string | null;
  uploaded_receipt_path: string | null;
  local_receipt_uri: string | null;
  transaction_id: string | null;
  error_message: string | null;
  created_at_iso: string;
  updated_at_iso: string;
}

export interface StoredPendingDraftEntry extends PendingDraftEntryRecord {
  uploaded_receipt_path: string | null;
  local_receipt_uri: string | null;
}

export interface UpsertPendingDraftEntryInput extends PendingDraftEntryRecord {
  uploaded_receipt_path?: string | null;
  local_receipt_uri?: string | null;
}

export interface UpdateDraftStatusOptions {
  errorMessage?: string | null;
  updatedAtIso?: string;
}

export interface UpdateEntryStatusOptions {
  transactionId?: string | null;
  errorMessage?: string | null;
  updatedAtIso?: string;
}

const VALID_DRAFT_STATUS_SET = new Set<string>(PENDING_DRAFT_STATUSES);
const VALID_ENTRY_STATUS_SET = new Set<string>(PENDING_DRAFT_ENTRY_STATUSES);

function parseJson<T>(raw: string, context: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse stored JSON for ${context}: ${reason}`, { cause: error });
  }
}

function assertValidDraftStatus(status: string): PendingDraftStatus {
  if (!VALID_DRAFT_STATUS_SET.has(status)) {
    throw new StorageValidationError(`Invalid pending draft status: ${status}`);
  }
  return status as PendingDraftStatus;
}

function assertValidEntryStatus(status: string): PendingDraftEntryStatus {
  if (!VALID_ENTRY_STATUS_SET.has(status)) {
    throw new StorageValidationError(`Invalid pending draft entry status: ${status}`);
  }
  return status as PendingDraftEntryStatus;
}

function mapDraftRow(row: PendingDraftRow): PendingDraftRecord {
  return {
    id: row.id,
    user_id: row.user_id,
    client_request_id: row.client_request_id,
    input_mode: row.input_mode as AiInputMode,
    status: assertValidDraftStatus(row.status),
    local_audio_uri: row.local_audio_uri,
    audio_storage_path: row.audio_storage_path,
    raw_text_input: row.raw_text_input,
    reference_date_ist: row.reference_date_ist,
    ai_parse_log_id: row.ai_parse_log_id,
    transcript: row.transcript,
    parse_warnings: parseJson<string[]>(
      row.parse_warnings_json,
      `pending_drafts(${row.id}).parse_warnings_json`,
    ),
    error_message: row.error_message,
    created_at_iso: row.created_at_iso,
    updated_at_iso: row.updated_at_iso,
  };
}

function mapEntryRow(row: PendingDraftEntryRow): StoredPendingDraftEntry {
  return {
    id: row.id,
    draft_id: row.draft_id,
    user_id: row.user_id,
    entry_index: row.entry_index,
    client_request_id: row.client_request_id,
    status: assertValidEntryStatus(row.status),
    parsed_entry: parseJson<ParsedEntryDto>(
      row.parsed_entry_json,
      `pending_draft_entries(${row.id}).parsed_entry_json`,
    ),
    edited_payload:
      row.edited_payload_json !== null
        ? parseJson<Record<string, unknown>>(
            row.edited_payload_json,
            `pending_draft_entries(${row.id}).edited_payload_json`,
          )
        : null,
    uploaded_receipt_path: row.uploaded_receipt_path,
    local_receipt_uri: row.local_receipt_uri,
    transaction_id: row.transaction_id,
    error_message: row.error_message,
    created_at_iso: row.created_at_iso,
    updated_at_iso: row.updated_at_iso,
  };
}

export class ReadCacheRepository {
  private readonly executor: SqliteExecutor;

  constructor(executor: SqliteExecutor) {
    this.executor = executor;
  }

  async getReadCache<T>(userId: string, key: ReadCacheKey): Promise<ReadCacheRecord<T> | null> {
    const validUserId = assertValidUserId(userId);
    const validKey = assertNonEmptyString(key, 'key');

    const row = await this.executor.getFirstAsync<ReadCacheRow>(
      'SELECT user_id, cache_key, payload_json, updated_at_iso FROM read_cache WHERE user_id = ? AND cache_key = ?',
      [validUserId, validKey],
    );

    if (!row) {
      return null;
    }

    return {
      key: row.cache_key,
      user_id: row.user_id,
      payload: parseJson<T>(row.payload_json, `read_cache(${validUserId}:${validKey})`),
      updated_at_iso: row.updated_at_iso,
    };
  }

  async setReadCache<T>(
    userId: string,
    key: ReadCacheKey,
    payload: T,
    updatedAtIso?: string,
  ): Promise<ReadCacheRecord<T>> {
    const validUserId = assertValidUserId(userId);
    const validKey = assertNonEmptyString(key, 'key');
    const timestamp = updatedAtIso ?? new Date().toISOString();
    const payloadJson = JSON.stringify(payload);

    await this.executor.runAsync(
      `INSERT INTO read_cache (user_id, cache_key, payload_json, updated_at_iso)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, cache_key) DO UPDATE SET
         payload_json = excluded.payload_json,
         updated_at_iso = excluded.updated_at_iso`,
      [validUserId, validKey, payloadJson, timestamp],
    );

    return {
      key: validKey,
      user_id: validUserId,
      payload,
      updated_at_iso: timestamp,
    };
  }

  async deleteUserReadCache(userId: string): Promise<void> {
    const validUserId = assertValidUserId(userId);
    await this.executor.runAsync('DELETE FROM read_cache WHERE user_id = ?', [validUserId]);
  }
}

export class PendingDraftsRepository {
  private readonly executor: SqliteExecutor;

  constructor(executor: SqliteExecutor) {
    this.executor = executor;
  }

  async upsertDraft(draft: PendingDraftRecord): Promise<PendingDraftRecord> {
    const validUserId = assertValidUserId(draft.user_id);
    const validId = assertNonEmptyString(draft.id, 'draft.id');
    const validClientReqId = assertNonEmptyString(
      draft.client_request_id,
      'draft.client_request_id',
    );
    const validStatus = assertValidDraftStatus(draft.status);

    await this.executor.runAsync(
      `INSERT INTO pending_drafts (
        id,
        user_id,
        client_request_id,
        input_mode,
        status,
        local_audio_uri,
        audio_storage_path,
        raw_text_input,
        reference_date_ist,
        ai_parse_log_id,
        transcript,
        parse_warnings_json,
        error_message,
        created_at_iso,
        updated_at_iso
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        user_id = excluded.user_id,
        client_request_id = excluded.client_request_id,
        input_mode = excluded.input_mode,
        status = excluded.status,
        local_audio_uri = excluded.local_audio_uri,
        audio_storage_path = excluded.audio_storage_path,
        raw_text_input = excluded.raw_text_input,
        reference_date_ist = excluded.reference_date_ist,
        ai_parse_log_id = excluded.ai_parse_log_id,
        transcript = excluded.transcript,
        parse_warnings_json = excluded.parse_warnings_json,
        error_message = excluded.error_message,
        created_at_iso = excluded.created_at_iso,
        updated_at_iso = excluded.updated_at_iso`,
      [
        validId,
        validUserId,
        validClientReqId,
        draft.input_mode,
        validStatus,
        draft.local_audio_uri,
        draft.audio_storage_path,
        draft.raw_text_input,
        draft.reference_date_ist,
        draft.ai_parse_log_id,
        draft.transcript,
        JSON.stringify(draft.parse_warnings),
        draft.error_message,
        draft.created_at_iso,
        draft.updated_at_iso,
      ],
    );

    return {
      ...draft,
      parse_warnings: [...draft.parse_warnings],
    };
  }

  async getDraftById(userId: string, draftId: string): Promise<PendingDraftRecord | null> {
    const validUserId = assertValidUserId(userId);
    const validDraftId = assertNonEmptyString(draftId, 'draftId');

    const row = await this.executor.getFirstAsync<PendingDraftRow>(
      `SELECT id, user_id, client_request_id, input_mode, status, local_audio_uri,
              audio_storage_path, raw_text_input, reference_date_ist, ai_parse_log_id,
              transcript, parse_warnings_json, error_message, created_at_iso, updated_at_iso
       FROM pending_drafts WHERE user_id = ? AND id = ?`,
      [validUserId, validDraftId],
    );

    if (!row) {
      return null;
    }

    return mapDraftRow(row);
  }

  async listDraftsByUser(userId: string): Promise<PendingDraftRecord[]> {
    const validUserId = assertValidUserId(userId);

    const rows = await this.executor.getAllAsync<PendingDraftRow>(
      `SELECT id, user_id, client_request_id, input_mode, status, local_audio_uri,
              audio_storage_path, raw_text_input, reference_date_ist, ai_parse_log_id,
              transcript, parse_warnings_json, error_message, created_at_iso, updated_at_iso
       FROM pending_drafts WHERE user_id = ? ORDER BY created_at_iso DESC`,
      [validUserId],
    );

    return rows.map(mapDraftRow);
  }

  async updateDraftStatus(
    userId: string,
    draftId: string,
    status: PendingDraftStatus,
    options: UpdateDraftStatusOptions = {},
  ): Promise<boolean> {
    const validUserId = assertValidUserId(userId);
    const validDraftId = assertNonEmptyString(draftId, 'draftId');
    const validStatus = assertValidDraftStatus(status);
    const errorMessage = options.errorMessage ?? null;
    const updatedAtIso = options.updatedAtIso ?? new Date().toISOString();

    const result = await this.executor.runAsync(
      'UPDATE pending_drafts SET status = ?, error_message = ?, updated_at_iso = ? WHERE user_id = ? AND id = ?',
      [validStatus, errorMessage, updatedAtIso, validUserId, validDraftId],
    );

    return result.changes > 0;
  }

  /**
   * Resets any drafts stranded in an in-flight state (`uploading`, `parsing`,
   * `submitting`) after an OS kill or crash back to a recoverable status so
   * cold starts never leave permanently wedged drafts.
   */
  async recoverStuckInFlightDrafts(updatedAtIso?: string): Promise<number> {
    const timestamp = updatedAtIso ?? new Date().toISOString();
    const result = await this.executor.runAsync(
      `UPDATE pending_drafts
       SET status = CASE
             WHEN ai_parse_log_id IS NULL THEN 'captured_offline'
             ELSE 'parse_failed'
           END,
           updated_at_iso = ?
       WHERE status IN ('uploading', 'parsing', 'submitting')`,
      [timestamp],
    );

    return result.changes;
  }

  async deleteDraft(userId: string, draftId: string): Promise<boolean> {
    const validUserId = assertValidUserId(userId);
    const validDraftId = assertNonEmptyString(draftId, 'draftId');

    const result = await this.executor.runAsync(
      'DELETE FROM pending_drafts WHERE user_id = ? AND id = ?',
      [validUserId, validDraftId],
    );

    return result.changes > 0;
  }

  async upsertDraftEntries(
    userId: string,
    draftId: string,
    entries: readonly UpsertPendingDraftEntryInput[],
  ): Promise<StoredPendingDraftEntry[]> {
    const validUserId = assertValidUserId(userId);
    const validDraftId = assertNonEmptyString(draftId, 'draftId');

    const normalized: StoredPendingDraftEntry[] = entries.map((entry) => {
      if (entry.user_id !== validUserId) {
        throw new StorageValidationError(
          `Entry ${entry.id} user_id (${entry.user_id}) does not match expected userId (${validUserId})`,
        );
      }
      if (entry.draft_id !== validDraftId) {
        throw new StorageValidationError(
          `Entry ${entry.id} draft_id (${entry.draft_id}) does not match expected draftId (${validDraftId})`,
        );
      }
      assertNonEmptyString(entry.id, 'entry.id');
      assertNonEmptyString(entry.client_request_id, 'entry.client_request_id');
      assertValidEntryIndex(entry.entry_index);
      assertValidEntryStatus(entry.status);

      return {
        ...entry,
        uploaded_receipt_path: entry.uploaded_receipt_path ?? null,
        local_receipt_uri: entry.local_receipt_uri ?? null,
      };
    });

    await this.executor.withTransactionAsync(async () => {
      for (const entry of normalized) {
        await this.executor.runAsync(
          `INSERT INTO pending_draft_entries (
            id,
            draft_id,
            user_id,
            entry_index,
            client_request_id,
            status,
            parsed_entry_json,
            edited_payload_json,
            uploaded_receipt_path,
            local_receipt_uri,
            transaction_id,
            error_message,
            created_at_iso,
            updated_at_iso
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            draft_id = excluded.draft_id,
            user_id = excluded.user_id,
            entry_index = excluded.entry_index,
            client_request_id = excluded.client_request_id,
            status = excluded.status,
            parsed_entry_json = excluded.parsed_entry_json,
            edited_payload_json = excluded.edited_payload_json,
            uploaded_receipt_path = excluded.uploaded_receipt_path,
            local_receipt_uri = excluded.local_receipt_uri,
            transaction_id = excluded.transaction_id,
            error_message = excluded.error_message,
            created_at_iso = excluded.created_at_iso,
            updated_at_iso = excluded.updated_at_iso`,
          [
            entry.id,
            entry.draft_id,
            entry.user_id,
            entry.entry_index,
            entry.client_request_id,
            entry.status,
            JSON.stringify(entry.parsed_entry),
            entry.edited_payload !== null ? JSON.stringify(entry.edited_payload) : null,
            entry.uploaded_receipt_path,
            entry.local_receipt_uri,
            entry.transaction_id,
            entry.error_message,
            entry.created_at_iso,
            entry.updated_at_iso,
          ],
        );
      }
    });

    return normalized;
  }

  async listEntriesByDraft(userId: string, draftId: string): Promise<StoredPendingDraftEntry[]> {
    const validUserId = assertValidUserId(userId);
    const validDraftId = assertNonEmptyString(draftId, 'draftId');

    const rows = await this.executor.getAllAsync<PendingDraftEntryRow>(
      `SELECT id, draft_id, user_id, entry_index, client_request_id, status,
              parsed_entry_json, edited_payload_json, uploaded_receipt_path, local_receipt_uri,
              transaction_id, error_message, created_at_iso, updated_at_iso
       FROM pending_draft_entries WHERE user_id = ? AND draft_id = ? ORDER BY entry_index ASC`,
      [validUserId, validDraftId],
    );

    return rows.map(mapEntryRow);
  }

  async updateEntryStatus(
    userId: string,
    entryId: string,
    status: PendingDraftEntryStatus,
    options: UpdateEntryStatusOptions = {},
  ): Promise<boolean> {
    const validUserId = assertValidUserId(userId);
    const validEntryId = assertNonEmptyString(entryId, 'entryId');
    const validStatus = assertValidEntryStatus(status);
    const transactionId = options.transactionId ?? null;
    const errorMessage = options.errorMessage ?? null;
    const updatedAtIso = options.updatedAtIso ?? new Date().toISOString();

    const result = await this.executor.runAsync(
      'UPDATE pending_draft_entries SET status = ?, transaction_id = ?, error_message = ?, updated_at_iso = ? WHERE user_id = ? AND id = ?',
      [validStatus, transactionId, errorMessage, updatedAtIso, validUserId, validEntryId],
    );

    return result.changes > 0;
  }

  async clearUserDrafts(userId: string): Promise<void> {
    const validUserId = assertValidUserId(userId);

    await this.executor.withTransactionAsync(async () => {
      await this.executor.runAsync('DELETE FROM pending_draft_entries WHERE user_id = ?', [
        validUserId,
      ]);
      await this.executor.runAsync('DELETE FROM pending_drafts WHERE user_id = ?', [validUserId]);
    });
  }
}
