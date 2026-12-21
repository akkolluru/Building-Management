import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { maintenanceGridCacheKey, type PendingDraftRecord } from '../../src/contracts/index.js';
import {
  DocumentFileStore,
  InMemoryFileSystemPort,
  InMemorySqliteExecutor,
  MobileStorageService,
  StorageValidationError,
  type SqliteBindValue,
  type SqliteExecutor,
  type SqliteRunResult,
  type UpsertPendingDraftEntryInput,
} from '../../src/storage/index.js';

function makeDraft(overrides: Partial<PendingDraftRecord> = {}): PendingDraftRecord {
  return {
    id: 'draft-1',
    user_id: 'user-a',
    client_request_id: 'req-draft-1',
    input_mode: 'voice',
    status: 'captured_offline',
    local_audio_uri: 'file:///app-sandbox/documents/pending_drafts/user-a/draft-1.m4a',
    audio_storage_path: null,
    raw_text_input: null,
    reference_date_ist: '2026-04-10',
    ai_parse_log_id: null,
    transcript: null,
    parse_warnings: ['verify flat number'],
    error_message: null,
    created_at_iso: '2026-04-10T10:00:00.000Z',
    updated_at_iso: '2026-04-10T10:00:00.000Z',
    ...overrides,
  };
}

function makeEntry(
  overrides: Partial<UpsertPendingDraftEntryInput> = {},
): UpsertPendingDraftEntryInput {
  return {
    id: 'entry-1',
    draft_id: 'draft-1',
    user_id: 'user-a',
    entry_index: 0,
    client_request_id: 'req-entry-1',
    status: 'pending',
    parsed_entry: {
      entry_index: 0,
      type: 'credit',
      transfer_direction: null,
      amount_inr: '3500',
      payment_mode: 'cash',
      category_slug: 'maintenance',
      description: 'Flat 101 April maintenance',
      transaction_date: '2026-04-10',
      flat_number: '101',
      maintenance_months: ['2026-04-01'],
      confidence: 0.94,
      ambiguity_notes: null,
    },
    edited_payload: null,
    uploaded_receipt_path: null,
    local_receipt_uri: 'file:///app-sandbox/documents/pending_drafts/user-a/draft-1_entry_0.jpg',
    transaction_id: null,
    error_message: null,
    created_at_iso: '2026-04-10T10:01:00.000Z',
    updated_at_iso: '2026-04-10T10:01:00.000Z',
    ...overrides,
  };
}

function toNodeSqliteParams(params: readonly SqliteBindValue[]): SQLInputValue[] {
  return params.map((value) => {
    if (typeof value === 'boolean') {
      return value ? 1 : 0;
    }
    return value;
  });
}

class NodeSqliteTestExecutor implements SqliteExecutor {
  private readonly db: DatabaseSync;
  private inTransaction = false;

  constructor() {
    this.db = new DatabaseSync(':memory:');
  }

  async execAsync(source: string): Promise<void> {
    this.db.exec(source);
  }

  async runAsync(
    source: string,
    params: readonly SqliteBindValue[] = [],
  ): Promise<SqliteRunResult> {
    const stmt = this.db.prepare(source);
    const result = stmt.run(...toNodeSqliteParams(params));
    return {
      changes: Number(result.changes),
      lastInsertRowId: Number(result.lastInsertRowid),
    };
  }

  async getFirstAsync<T>(
    source: string,
    params: readonly SqliteBindValue[] = [],
  ): Promise<T | null> {
    const stmt = this.db.prepare(source);
    const row = stmt.get(...toNodeSqliteParams(params));
    return (row as T | undefined) ?? null;
  }

  async getAllAsync<T>(source: string, params: readonly SqliteBindValue[] = []): Promise<T[]> {
    const stmt = this.db.prepare(source);
    return stmt.all(...toNodeSqliteParams(params)) as T[];
  }

  async withTransactionAsync(task: () => Promise<void>): Promise<void> {
    if (this.inTransaction) {
      await task();
      return;
    }
    this.inTransaction = true;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      await task();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }
}

describe('MobileStorageService & SQLite persistence (InMemorySqliteExecutor)', () => {
  it('initializes WAL mode, foreign keys, and schema idempotently', async () => {
    const executor = new InMemorySqliteExecutor();
    const fs = new InMemoryFileSystemPort();
    const storage = new MobileStorageService({ executor, fileSystem: fs });

    await storage.initialize();
    expect(executor.getJournalMode()).toBe('wal');
    expect(executor.isForeignKeysEnabled()).toBe(true);
    expect(executor.getTables()).toEqual(['pending_draft_entries', 'pending_drafts', 'read_cache']);
    expect(executor.getIndexes()).toEqual([
      'idx_pending_draft_entries_draft',
      'idx_pending_draft_entries_user',
      'idx_pending_drafts_user_created',
    ]);

    await storage.setReadCache(
      'user-a',
      'live_balances',
      { cash: 12000 },
      '2026-04-10T10:00:00.000Z',
    );

    // Re-running initialize must be completely idempotent and preserve existing rows
    await storage.initialize();
    const cached = await storage.getReadCache<{ cash: number }>('user-a', 'live_balances');
    expect(cached?.payload.cash).toBe(12000);
  });

  it('recovers persisted read_cache, pending_drafts, and pending_draft_entries after simulated force-stop', async () => {
    const executor1 = new InMemorySqliteExecutor();
    const fs = new InMemoryFileSystemPort();
    const storage1 = new MobileStorageService({ executor: executor1, fileSystem: fs });
    await storage1.initialize();

    const gridKey = maintenanceGridCacheKey('2026-04-01');
    await storage1.setReadCache('user-a', gridKey, { paidCount: 14 }, '2026-04-10T10:05:00.000Z');
    await storage1.drafts.upsertDraft(makeDraft());
    await storage1.drafts.upsertDraftEntries('user-a', 'draft-1', [
      makeEntry({
        edited_payload: { amount_inr: '3600' },
        uploaded_receipt_path: 'receipts/2026/04/r1.jpg',
      }),
    ]);

    // Simulate process kill & cold reopen from persisted database state
    const persistedSnapshot = executor1.exportSnapshot();
    const executor2 = InMemorySqliteExecutor.fromSnapshot(persistedSnapshot);
    const storage2 = new MobileStorageService({ executor: executor2, fileSystem: fs });
    await storage2.initialize();

    const restoredCache = await storage2.getReadCache<{ paidCount: number }>('user-a', gridKey);
    expect(restoredCache).toEqual({
      key: gridKey,
      user_id: 'user-a',
      payload: { paidCount: 14 },
      updated_at_iso: '2026-04-10T10:05:00.000Z',
    });

    const restoredDraft = await storage2.drafts.getDraftById('user-a', 'draft-1');
    expect(restoredDraft?.status).toBe('captured_offline');
    expect(restoredDraft?.parse_warnings).toEqual(['verify flat number']);

    const restoredEntries = await storage2.drafts.listEntriesByDraft('user-a', 'draft-1');
    expect(restoredEntries).toHaveLength(1);
    expect(restoredEntries[0]?.edited_payload).toEqual({ amount_inr: '3600' });
    expect(restoredEntries[0]?.uploaded_receipt_path).toBe('receipts/2026/04/r1.jpg');
    expect(restoredEntries[0]?.local_receipt_uri).toBe(
      'file:///app-sandbox/documents/pending_drafts/user-a/draft-1_entry_0.jpg',
    );
  });

  it('enforces foreign-key ON DELETE CASCADE and UNIQUE constraints', async () => {
    const executor = new InMemorySqliteExecutor();
    const storage = new MobileStorageService({
      executor,
      fileSystem: new InMemoryFileSystemPort(),
    });
    await storage.initialize();

    // Inserting entry without parent draft must fail FK constraint
    await expect(
      storage.drafts.upsertDraftEntries('user-a', 'missing-draft', [
        makeEntry({ draft_id: 'missing-draft' }),
      ]),
    ).rejects.toThrow(/FOREIGN KEY/i);

    await storage.drafts.upsertDraft(makeDraft({ id: 'draft-1', client_request_id: 'req-dup' }));

    // Duplicate (user_id, client_request_id) with different draft ID must fail UNIQUE constraint
    await expect(
      storage.drafts.upsertDraft(makeDraft({ id: 'draft-2', client_request_id: 'req-dup' })),
    ).rejects.toThrow(/UNIQUE/i);

    await storage.drafts.upsertDraftEntries('user-a', 'draft-1', [
      makeEntry({ id: 'entry-1', entry_index: 0 }),
    ]);

    // Duplicate (draft_id, entry_index) with different entry ID must fail UNIQUE constraint
    await expect(
      storage.drafts.upsertDraftEntries('user-a', 'draft-1', [
        makeEntry({ id: 'entry-2', entry_index: 0, client_request_id: 'req-entry-2' }),
      ]),
    ).rejects.toThrow(/UNIQUE/i);

    // Deleting draft must cascade-delete its entries
    const deleted = await storage.drafts.deleteDraft('user-a', 'draft-1');
    expect(deleted).toBe(true);
    expect(await storage.drafts.listEntriesByDraft('user-a', 'draft-1')).toEqual([]);
  });

  it('enforces strict multi-user isolation on wipeUserData', async () => {
    const executor = new InMemorySqliteExecutor();
    const fs = new InMemoryFileSystemPort();
    const fileStore = new DocumentFileStore(fs);
    const storage = new MobileStorageService({ executor, fileStore });
    await storage.initialize();

    // Seed user-a and user-b across SQLite + file store
    await storage.setReadCache('user-a', 'live_balances', { balance: 1000 });
    await storage.setReadCache('user-b', 'live_balances', { balance: 2000 });

    await storage.drafts.upsertDraft(
      makeDraft({ id: 'draft-a', user_id: 'user-a', client_request_id: 'req-a' }),
    );
    await storage.drafts.upsertDraft(
      makeDraft({ id: 'draft-b', user_id: 'user-b', client_request_id: 'req-b' }),
    );

    await storage.drafts.upsertDraftEntries('user-a', 'draft-a', [
      makeEntry({ id: 'entry-a', draft_id: 'draft-a', user_id: 'user-a', client_request_id: 'ea' }),
    ]);
    await storage.drafts.upsertDraftEntries('user-b', 'draft-b', [
      makeEntry({ id: 'entry-b', draft_id: 'draft-b', user_id: 'user-b', client_request_id: 'eb' }),
    ]);

    const audioA = await fileStore.getPendingDraftAudioPath('user-a', 'draft-a');
    const receiptA = await fileStore.getCachedReceiptPath('user-a', 'r-a.jpg');
    const audioB = await fileStore.getPendingDraftAudioPath('user-b', 'draft-b');
    const receiptB = await fileStore.getCachedReceiptPath('user-b', 'r-b.jpg');
    fs.writeFileForTest(audioA, 'audio-a');
    fs.writeFileForTest(receiptA, 'receipt-a');
    fs.writeFileForTest(audioB, 'audio-b');
    fs.writeFileForTest(receiptB, 'receipt-b');

    // Cross-user read/update/delete must not see other user's data
    expect(await storage.drafts.getDraftById('user-a', 'draft-b')).toBeNull();
    expect(await storage.drafts.updateDraftStatus('user-a', 'draft-b', 'confirmed')).toBe(false);
    expect(await storage.drafts.deleteDraft('user-a', 'draft-b')).toBe(false);

    // Wipe user-a completely
    await storage.wipeUserData('user-a');

    // user-a is completely gone (SQLite + files)
    expect(await storage.getReadCache('user-a', 'live_balances')).toBeNull();
    expect(await storage.drafts.listDraftsByUser('user-a')).toEqual([]);
    expect(await storage.drafts.listEntriesByDraft('user-a', 'draft-a')).toEqual([]);
    expect(await fs.existsAsync(audioA)).toBe(false);
    expect(await fs.existsAsync(receiptA)).toBe(false);

    // user-b is 100% intact
    expect(
      await storage.getReadCache<{ balance: number }>('user-b', 'live_balances'),
    ).toMatchObject({ payload: { balance: 2000 } });
    expect(await storage.drafts.listDraftsByUser('user-b')).toHaveLength(1);
    expect(await storage.drafts.listEntriesByDraft('user-b', 'draft-b')).toHaveLength(1);
    expect(await fs.existsAsync(audioB)).toBe(true);
    expect(await fs.existsAsync(receiptB)).toBe(true);
  });

  it('clearUserDrafts removes drafts and draft files while preserving read_cache and receipt_cache', async () => {
    const executor = new InMemorySqliteExecutor();
    const fs = new InMemoryFileSystemPort();
    const fileStore = new DocumentFileStore(fs);
    const storage = new MobileStorageService({ executor, fileStore });
    await storage.initialize();

    await storage.setReadCache('user-a', 'flats', [{ flat_number: '101' }]);
    await storage.drafts.upsertDraft(makeDraft({ id: 'draft-a', user_id: 'user-a' }));
    await storage.drafts.upsertDraftEntries('user-a', 'draft-a', [
      makeEntry({ id: 'entry-a', draft_id: 'draft-a', user_id: 'user-a' }),
    ]);

    const draftAudio = await fileStore.getPendingDraftAudioPath('user-a', 'draft-a');
    const cachedReceipt = await fileStore.getCachedReceiptPath('user-a', 'tx-101.jpg');
    fs.writeFileForTest(draftAudio, 'voice-bytes');
    fs.writeFileForTest(cachedReceipt, 'receipt-bytes');

    // Demotion: Treasurer -> Member clears drafts but keeps read_cache & cached receipts
    await storage.clearUserDrafts('user-a');

    expect(await storage.drafts.listDraftsByUser('user-a')).toEqual([]);
    expect(await storage.drafts.listEntriesByDraft('user-a', 'draft-a')).toEqual([]);
    expect(await fs.existsAsync(draftAudio)).toBe(false);

    expect(
      await storage.getReadCache<Array<{ flat_number: string }>>('user-a', 'flats'),
    ).toMatchObject({ payload: [{ flat_number: '101' }] });
    expect(await fs.existsAsync(cachedReceipt)).toBe(true);
  });

  it('rolls back atomic transactions on failure and rejects unsafe userIds', async () => {
    const executor = new InMemorySqliteExecutor();
    const storage = new MobileStorageService({
      executor,
      fileSystem: new InMemoryFileSystemPort(),
    });
    await storage.initialize();

    await storage.setReadCache('user-a', 'app_settings', { fee: 3500 });

    await expect(
      executor.withTransactionAsync(async () => {
        await storage.readCache.deleteUserReadCache('user-a');
        throw new Error('simulated crash mid-transaction');
      }),
    ).rejects.toThrow('simulated crash mid-transaction');

    // Rollback preserved read_cache
    expect(await storage.getReadCache<{ fee: number }>('user-a', 'app_settings')).toMatchObject({
      payload: { fee: 3500 },
    });

    // Reject path-traversal / empty userIds
    for (const badUserId of ['', '   ', '../user-b', 'user/a', 'user\\a', '..']) {
      await expect(storage.getReadCache(badUserId, 'live_balances')).rejects.toThrow(
        StorageValidationError,
      );
      await expect(storage.wipeUserData(badUserId)).rejects.toThrow(StorageValidationError);
      await expect(storage.clearUserDrafts(badUserId)).rejects.toThrow(StorageValidationError);
    }
  });
});

describe('Real SQLite engine verification (node:sqlite DatabaseSync)', () => {
  it('executes exact DDL, pragmas, CRUD, FK cascade, and wipeUserData cleanly against SQLite', async () => {
    const executor = new NodeSqliteTestExecutor();
    const fs = new InMemoryFileSystemPort();
    const storage = new MobileStorageService({ executor, fileSystem: fs });

    await storage.initialize();
    const fkRow = await executor.getFirstAsync<{ foreign_keys: number }>('PRAGMA foreign_keys');
    expect(fkRow?.foreign_keys).toBe(1);

    await storage.setReadCache('user-1', 'live_balances', { bank: 50000 });
    await storage.setReadCache('user-2', 'live_balances', { bank: 90000 });

    await storage.drafts.upsertDraft(
      makeDraft({ id: 'd-1', user_id: 'user-1', client_request_id: 'c-1' }),
    );
    await storage.drafts.upsertDraftEntries('user-1', 'd-1', [
      makeEntry({
        id: 'e-1',
        draft_id: 'd-1',
        user_id: 'user-1',
        entry_index: 0,
        client_request_id: 'ce-1',
      }),
      makeEntry({
        id: 'e-2',
        draft_id: 'd-1',
        user_id: 'user-1',
        entry_index: 1,
        client_request_id: 'ce-2',
      }),
    ]);

    expect(await storage.drafts.updateDraftStatus('user-1', 'd-1', 'parsed_ready')).toBe(true);
    expect(
      await storage.drafts.updateEntryStatus('user-1', 'e-1', 'confirmed', {
        transactionId: 'tx-999',
      }),
    ).toBe(true);

    const entries = await storage.drafts.listEntriesByDraft('user-1', 'd-1');
    expect(entries.map((e) => [e.id, e.status, e.transaction_id])).toEqual([
      ['e-1', 'confirmed', 'tx-999'],
      ['e-2', 'pending', null],
    ]);

    // Verify real SQLite FK ON DELETE CASCADE
    expect(await storage.drafts.deleteDraft('user-1', 'd-1')).toBe(true);
    expect(await storage.drafts.listEntriesByDraft('user-1', 'd-1')).toEqual([]);

    // Verify wipeUserData isolation in real SQLite
    await storage.wipeUserData('user-1');
    expect(await storage.getReadCache('user-1', 'live_balances')).toBeNull();
    expect(await storage.getReadCache<{ bank: number }>('user-2', 'live_balances')).toMatchObject({
      payload: { bank: 90000 },
    });
  });
});
