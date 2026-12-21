import type * as ExpoSQLite from 'expo-sqlite';
import { DATABASE_NAME, PRAGMA_INIT_SQL } from './schema.js';

export type SqliteBindValue = string | number | null | boolean | Uint8Array;

export interface SqliteRunResult {
  changes: number;
  lastInsertRowId: number;
}

export interface SqliteExecutor {
  execAsync(source: string): Promise<void>;
  runAsync(source: string, params?: readonly SqliteBindValue[]): Promise<SqliteRunResult>;
  getFirstAsync<T>(source: string, params?: readonly SqliteBindValue[]): Promise<T | null>;
  getAllAsync<T>(source: string, params?: readonly SqliteBindValue[]): Promise<T[]>;
  withTransactionAsync(task: () => Promise<void>): Promise<void>;
}

/**
 * Production SQLite adapter backed by `expo-sqlite`.
 * Lazily imports `expo-sqlite` inside `open()` so Vitest/Node test suites
 * never trigger React Native native module loading.
 */
export class ExpoSqliteExecutor implements SqliteExecutor {
  private readonly db: ExpoSQLite.SQLiteDatabase;

  constructor(db: ExpoSQLite.SQLiteDatabase) {
    this.db = db;
  }

  static async open(databaseName: string = DATABASE_NAME): Promise<ExpoSqliteExecutor> {
    const SQLite = await import('expo-sqlite');
    const db = await SQLite.openDatabaseAsync(databaseName);
    const executor = new ExpoSqliteExecutor(db);
    await executor.execAsync(PRAGMA_INIT_SQL);
    return executor;
  }

  async execAsync(source: string): Promise<void> {
    await this.db.execAsync(source);
  }

  async runAsync(
    source: string,
    params: readonly SqliteBindValue[] = [],
  ): Promise<SqliteRunResult> {
    const result = await this.db.runAsync(source, [...params]);
    return {
      changes: result.changes,
      lastInsertRowId: result.lastInsertRowId,
    };
  }

  async getFirstAsync<T>(
    source: string,
    params: readonly SqliteBindValue[] = [],
  ): Promise<T | null> {
    return this.db.getFirstAsync<T>(source, [...params]);
  }

  async getAllAsync<T>(source: string, params: readonly SqliteBindValue[] = []): Promise<T[]> {
    return this.db.getAllAsync<T>(source, [...params]);
  }

  async withTransactionAsync(task: () => Promise<void>): Promise<void> {
    await this.db.withTransactionAsync(task);
  }
}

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

export interface InMemorySqliteSnapshot {
  journalMode: string;
  foreignKeysEnabled: boolean;
  tables: string[];
  indexes: string[];
  readCache: ReadCacheRow[];
  pendingDrafts: PendingDraftRow[];
  pendingDraftEntries: PendingDraftEntryRow[];
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

function asString(value: SqliteBindValue | undefined, label: string): string {
  if (typeof value !== 'string') {
    throw new Error(`Expected string parameter for ${label}`);
  }
  return value;
}

function asNullableString(value: SqliteBindValue | undefined, label: string): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new Error(`Expected nullable string parameter for ${label}`);
  }
  return value;
}

function asNumber(value: SqliteBindValue | undefined, label: string): number {
  if (typeof value !== 'number') {
    throw new Error(`Expected number parameter for ${label}`);
  }
  return value;
}

/**
 * Pure-TypeScript deterministic SQLite executor for unit/integration tests.
 * Enforces WAL & foreign_keys pragmas, PRIMARY KEY / UNIQUE constraints,
 * ON DELETE CASCADE, atomic transaction rollback, and snapshot/reopen
 * (simulating Android force-stop recovery) without native bindings.
 */
export class InMemorySqliteExecutor implements SqliteExecutor {
  private journalMode = 'delete';
  private foreignKeysEnabled = false;
  private tables = new Set<string>();
  private indexes = new Set<string>();
  private readCache = new Map<string, ReadCacheRow>();
  private pendingDrafts = new Map<string, PendingDraftRow>();
  private pendingDraftEntries = new Map<string, PendingDraftEntryRow>();
  private inTransaction = false;

  constructor(snapshot?: InMemorySqliteSnapshot) {
    if (snapshot) {
      this.restoreSnapshot(snapshot);
    }
  }

  static fromSnapshot(snapshot: InMemorySqliteSnapshot): InMemorySqliteExecutor {
    return new InMemorySqliteExecutor(snapshot);
  }

  getJournalMode(): string {
    return this.journalMode;
  }

  isForeignKeysEnabled(): boolean {
    return this.foreignKeysEnabled;
  }

  getTables(): string[] {
    return [...this.tables].sort();
  }

  getIndexes(): string[] {
    return [...this.indexes].sort();
  }

  exportSnapshot(): InMemorySqliteSnapshot {
    return {
      journalMode: this.journalMode,
      foreignKeysEnabled: this.foreignKeysEnabled,
      tables: [...this.tables],
      indexes: [...this.indexes],
      readCache: [...this.readCache.values()].map((row) => ({ ...row })),
      pendingDrafts: [...this.pendingDrafts.values()].map((row) => ({ ...row })),
      pendingDraftEntries: [...this.pendingDraftEntries.values()].map((row) => ({ ...row })),
    };
  }

  private restoreSnapshot(snapshot: InMemorySqliteSnapshot): void {
    this.journalMode = snapshot.journalMode;
    this.foreignKeysEnabled = snapshot.foreignKeysEnabled;
    this.tables = new Set(snapshot.tables);
    this.indexes = new Set(snapshot.indexes);
    this.readCache = new Map(
      snapshot.readCache.map((row) => [`${row.user_id}\0${row.cache_key}`, { ...row }]),
    );
    this.pendingDrafts = new Map(snapshot.pendingDrafts.map((row) => [row.id, { ...row }]));
    this.pendingDraftEntries = new Map(
      snapshot.pendingDraftEntries.map((row) => [row.id, { ...row }]),
    );
  }

  private assertTableExists(tableName: string): void {
    if (!this.tables.has(tableName)) {
      throw new Error(`SQLITE_ERROR: no such table: ${tableName}`);
    }
  }

  async execAsync(source: string): Promise<void> {
    const statements = source
      .split(';')
      .map((part) => normalizeSql(part))
      .filter((part) => part.length > 0);

    for (const stmt of statements) {
      const upper = stmt.toUpperCase();
      if (upper === 'PRAGMA JOURNAL_MODE = WAL') {
        this.journalMode = 'wal';
        continue;
      }
      if (upper === 'PRAGMA FOREIGN_KEYS = ON') {
        this.foreignKeysEnabled = true;
        continue;
      }
      if (upper === 'PRAGMA FOREIGN_KEYS = OFF') {
        this.foreignKeysEnabled = false;
        continue;
      }

      const createTableMatch = /^CREATE TABLE IF NOT EXISTS ([a-z_]+)/i.exec(stmt);
      if (createTableMatch?.[1]) {
        this.tables.add(createTableMatch[1].toLowerCase());
        continue;
      }

      const createIndexMatch = /^CREATE INDEX IF NOT EXISTS ([a-z_]+)/i.exec(stmt);
      if (createIndexMatch?.[1]) {
        this.indexes.add(createIndexMatch[1].toLowerCase());
        continue;
      }

      throw new Error(`InMemorySqliteExecutor: unsupported execAsync statement: ${stmt}`);
    }
  }

  async runAsync(
    source: string,
    params: readonly SqliteBindValue[] = [],
  ): Promise<SqliteRunResult> {
    const sql = normalizeSql(source);

    // read_cache upsert
    if (sql.startsWith('INSERT INTO read_cache')) {
      this.assertTableExists('read_cache');
      const userId = asString(params[0], 'user_id');
      const cacheKey = asString(params[1], 'cache_key');
      const payloadJson = asString(params[2], 'payload_json');
      const updatedAtIso = asString(params[3], 'updated_at_iso');
      this.readCache.set(`${userId}\0${cacheKey}`, {
        user_id: userId,
        cache_key: cacheKey,
        payload_json: payloadJson,
        updated_at_iso: updatedAtIso,
      });
      return { changes: 1, lastInsertRowId: this.readCache.size };
    }

    // read_cache delete by user
    if (sql === 'DELETE FROM read_cache WHERE user_id = ?') {
      this.assertTableExists('read_cache');
      const userId = asString(params[0], 'user_id');
      let changes = 0;
      for (const [key, row] of this.readCache.entries()) {
        if (row.user_id === userId) {
          this.readCache.delete(key);
          changes += 1;
        }
      }
      return { changes, lastInsertRowId: 0 };
    }

    // pending_drafts upsert
    if (sql.startsWith('INSERT INTO pending_drafts')) {
      this.assertTableExists('pending_drafts');
      const row: PendingDraftRow = {
        id: asString(params[0], 'id'),
        user_id: asString(params[1], 'user_id'),
        client_request_id: asString(params[2], 'client_request_id'),
        input_mode: asString(params[3], 'input_mode'),
        status: asString(params[4], 'status'),
        local_audio_uri: asNullableString(params[5], 'local_audio_uri'),
        audio_storage_path: asNullableString(params[6], 'audio_storage_path'),
        raw_text_input: asNullableString(params[7], 'raw_text_input'),
        reference_date_ist: asString(params[8], 'reference_date_ist'),
        ai_parse_log_id: asNullableString(params[9], 'ai_parse_log_id'),
        transcript: asNullableString(params[10], 'transcript'),
        parse_warnings_json: asString(params[11], 'parse_warnings_json'),
        error_message: asNullableString(params[12], 'error_message'),
        created_at_iso: asString(params[13], 'created_at_iso'),
        updated_at_iso: asString(params[14], 'updated_at_iso'),
      };

      for (const existing of this.pendingDrafts.values()) {
        if (
          existing.id !== row.id &&
          existing.user_id === row.user_id &&
          existing.client_request_id === row.client_request_id
        ) {
          throw new Error(
            'SQLITE_CONSTRAINT_UNIQUE: UNIQUE constraint failed: pending_drafts.user_id, pending_drafts.client_request_id',
          );
        }
      }

      this.pendingDrafts.set(row.id, row);
      return { changes: 1, lastInsertRowId: this.pendingDrafts.size };
    }

    // pending_drafts status update
    if (
      sql ===
      'UPDATE pending_drafts SET status = ?, error_message = ?, updated_at_iso = ? WHERE user_id = ? AND id = ?'
    ) {
      this.assertTableExists('pending_drafts');
      const status = asString(params[0], 'status');
      const errorMessage = asNullableString(params[1], 'error_message');
      const updatedAtIso = asString(params[2], 'updated_at_iso');
      const userId = asString(params[3], 'user_id');
      const id = asString(params[4], 'id');
      const existing = this.pendingDrafts.get(id);
      if (!existing || existing.user_id !== userId) {
        return { changes: 0, lastInsertRowId: 0 };
      }
      this.pendingDrafts.set(id, {
        ...existing,
        status,
        error_message: errorMessage,
        updated_at_iso: updatedAtIso,
      });
      return { changes: 1, lastInsertRowId: 0 };
    }

    // pending_drafts crash recovery for stuck in-flight rows
    if (
      sql ===
      "UPDATE pending_drafts SET status = CASE WHEN ai_parse_log_id IS NULL THEN 'captured_offline' ELSE 'parse_failed' END, updated_at_iso = ? WHERE status IN ('uploading', 'parsing', 'submitting')"
    ) {
      this.assertTableExists('pending_drafts');
      const updatedAtIso = asString(params[0], 'updated_at_iso');
      let changes = 0;
      for (const [id, existing] of this.pendingDrafts.entries()) {
        if (
          existing.status === 'uploading' ||
          existing.status === 'parsing' ||
          existing.status === 'submitting'
        ) {
          this.pendingDrafts.set(id, {
            ...existing,
            status: existing.ai_parse_log_id === null ? 'captured_offline' : 'parse_failed',
            updated_at_iso: updatedAtIso,
          });
          changes += 1;
        }
      }
      return { changes, lastInsertRowId: 0 };
    }

    // pending_drafts delete by id + user
    if (sql === 'DELETE FROM pending_drafts WHERE user_id = ? AND id = ?') {
      this.assertTableExists('pending_drafts');
      const userId = asString(params[0], 'user_id');
      const id = asString(params[1], 'id');
      const existing = this.pendingDrafts.get(id);
      if (!existing || existing.user_id !== userId) {
        return { changes: 0, lastInsertRowId: 0 };
      }
      this.pendingDrafts.delete(id);
      if (this.foreignKeysEnabled) {
        for (const [entryId, entry] of this.pendingDraftEntries.entries()) {
          if (entry.draft_id === id) {
            this.pendingDraftEntries.delete(entryId);
          }
        }
      }
      return { changes: 1, lastInsertRowId: 0 };
    }

    // pending_drafts delete all by user
    if (sql === 'DELETE FROM pending_drafts WHERE user_id = ?') {
      this.assertTableExists('pending_drafts');
      const userId = asString(params[0], 'user_id');
      const deletedDraftIds = new Set<string>();
      for (const [id, draft] of this.pendingDrafts.entries()) {
        if (draft.user_id === userId) {
          this.pendingDrafts.delete(id);
          deletedDraftIds.add(id);
        }
      }
      if (this.foreignKeysEnabled && deletedDraftIds.size > 0) {
        for (const [entryId, entry] of this.pendingDraftEntries.entries()) {
          if (deletedDraftIds.has(entry.draft_id)) {
            this.pendingDraftEntries.delete(entryId);
          }
        }
      }
      return { changes: deletedDraftIds.size, lastInsertRowId: 0 };
    }

    // pending_draft_entries upsert
    if (sql.startsWith('INSERT INTO pending_draft_entries')) {
      this.assertTableExists('pending_draft_entries');
      const row: PendingDraftEntryRow = {
        id: asString(params[0], 'id'),
        draft_id: asString(params[1], 'draft_id'),
        user_id: asString(params[2], 'user_id'),
        entry_index: asNumber(params[3], 'entry_index'),
        client_request_id: asString(params[4], 'client_request_id'),
        status: asString(params[5], 'status'),
        parsed_entry_json: asString(params[6], 'parsed_entry_json'),
        edited_payload_json: asNullableString(params[7], 'edited_payload_json'),
        uploaded_receipt_path: asNullableString(params[8], 'uploaded_receipt_path'),
        local_receipt_uri: asNullableString(params[9], 'local_receipt_uri'),
        transaction_id: asNullableString(params[10], 'transaction_id'),
        error_message: asNullableString(params[11], 'error_message'),
        created_at_iso: asString(params[12], 'created_at_iso'),
        updated_at_iso: asString(params[13], 'updated_at_iso'),
      };

      if (this.foreignKeysEnabled && !this.pendingDrafts.has(row.draft_id)) {
        throw new Error(
          'SQLITE_CONSTRAINT_FOREIGNKEY: FOREIGN KEY constraint failed (pending_draft_entries.draft_id)',
        );
      }

      for (const existing of this.pendingDraftEntries.values()) {
        if (
          existing.id !== row.id &&
          existing.draft_id === row.draft_id &&
          existing.entry_index === row.entry_index
        ) {
          throw new Error(
            'SQLITE_CONSTRAINT_UNIQUE: UNIQUE constraint failed: pending_draft_entries.draft_id, pending_draft_entries.entry_index',
          );
        }
      }

      this.pendingDraftEntries.set(row.id, row);
      return { changes: 1, lastInsertRowId: this.pendingDraftEntries.size };
    }

    // pending_draft_entries status update
    if (
      sql ===
      'UPDATE pending_draft_entries SET status = ?, transaction_id = ?, error_message = ?, updated_at_iso = ? WHERE user_id = ? AND id = ?'
    ) {
      this.assertTableExists('pending_draft_entries');
      const status = asString(params[0], 'status');
      const transactionId = asNullableString(params[1], 'transaction_id');
      const errorMessage = asNullableString(params[2], 'error_message');
      const updatedAtIso = asString(params[3], 'updated_at_iso');
      const userId = asString(params[4], 'user_id');
      const id = asString(params[5], 'id');
      const existing = this.pendingDraftEntries.get(id);
      if (!existing || existing.user_id !== userId) {
        return { changes: 0, lastInsertRowId: 0 };
      }
      this.pendingDraftEntries.set(id, {
        ...existing,
        status,
        transaction_id: transactionId,
        error_message: errorMessage,
        updated_at_iso: updatedAtIso,
      });
      return { changes: 1, lastInsertRowId: 0 };
    }

    // pending_draft_entries delete by user
    if (sql === 'DELETE FROM pending_draft_entries WHERE user_id = ?') {
      this.assertTableExists('pending_draft_entries');
      const userId = asString(params[0], 'user_id');
      let changes = 0;
      for (const [id, row] of this.pendingDraftEntries.entries()) {
        if (row.user_id === userId) {
          this.pendingDraftEntries.delete(id);
          changes += 1;
        }
      }
      return { changes, lastInsertRowId: 0 };
    }

    throw new Error(`InMemorySqliteExecutor: unsupported runAsync statement: ${sql}`);
  }

  async getFirstAsync<T>(
    source: string,
    params: readonly SqliteBindValue[] = [],
  ): Promise<T | null> {
    const rows = await this.getAllAsync<T>(source, params);
    return rows[0] ?? null;
  }

  async getAllAsync<T>(source: string, params: readonly SqliteBindValue[] = []): Promise<T[]> {
    const sql = normalizeSql(source);

    if (sql.toUpperCase() === 'PRAGMA JOURNAL_MODE') {
      return [{ journal_mode: this.journalMode } as T];
    }

    if (sql.toUpperCase() === 'PRAGMA FOREIGN_KEYS') {
      return [{ foreign_keys: this.foreignKeysEnabled ? 1 : 0 } as T];
    }

    if (
      sql ===
      'SELECT user_id, cache_key, payload_json, updated_at_iso FROM read_cache WHERE user_id = ? AND cache_key = ?'
    ) {
      this.assertTableExists('read_cache');
      const userId = asString(params[0], 'user_id');
      const cacheKey = asString(params[1], 'cache_key');
      const row = this.readCache.get(`${userId}\0${cacheKey}`);
      return row ? [{ ...row } as T] : [];
    }

    if (
      sql.startsWith('SELECT') &&
      sql.includes('FROM pending_drafts WHERE user_id = ? AND id = ?')
    ) {
      this.assertTableExists('pending_drafts');
      const userId = asString(params[0], 'user_id');
      const id = asString(params[1], 'id');
      const row = this.pendingDrafts.get(id);
      if (!row || row.user_id !== userId) {
        return [];
      }
      return [{ ...row } as T];
    }

    if (
      sql.startsWith('SELECT') &&
      sql.includes('FROM pending_drafts WHERE user_id = ? ORDER BY created_at_iso DESC')
    ) {
      this.assertTableExists('pending_drafts');
      const userId = asString(params[0], 'user_id');
      const matches = [...this.pendingDrafts.values()]
        .filter((row) => row.user_id === userId)
        .sort((a, b) => b.created_at_iso.localeCompare(a.created_at_iso))
        .map((row) => ({ ...row }) as T);
      return matches;
    }

    if (
      sql.startsWith('SELECT') &&
      sql.includes(
        'FROM pending_draft_entries WHERE user_id = ? AND draft_id = ? ORDER BY entry_index ASC',
      )
    ) {
      this.assertTableExists('pending_draft_entries');
      const userId = asString(params[0], 'user_id');
      const draftId = asString(params[1], 'draft_id');
      const matches = [...this.pendingDraftEntries.values()]
        .filter((row) => row.user_id === userId && row.draft_id === draftId)
        .sort((a, b) => a.entry_index - b.entry_index)
        .map((row) => ({ ...row }) as T);
      return matches;
    }

    throw new Error(`InMemorySqliteExecutor: unsupported getAllAsync statement: ${sql}`);
  }

  async withTransactionAsync(task: () => Promise<void>): Promise<void> {
    if (this.inTransaction) {
      await task();
      return;
    }
    const snapshot = this.exportSnapshot();
    this.inTransaction = true;
    try {
      await task();
    } catch (error) {
      this.restoreSnapshot(snapshot);
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }
}
