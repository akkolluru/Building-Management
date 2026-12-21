import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import type { PendingDraftRecord } from '../../src/contracts/index.js';
import {
  discardPendingDraft,
  runSequentialDraftSync,
  type DraftSyncProgress,
} from '../../src/draft-queue/sequential-sync.js';
import {
  InMemoryFileSystemPort,
  initializeStorageSchema,
  PendingDraftsRepository,
  type SqliteBindValue,
  type SqliteExecutor,
  type SqliteRunResult,
  type UpsertPendingDraftEntryInput,
} from '../../src/storage/index.js';

function makeDraft(overrides: Partial<PendingDraftRecord> = {}): PendingDraftRecord {
  return {
    id: 'draft-1',
    user_id: 'user-a',
    client_request_id: 'req-1',
    input_mode: 'voice',
    status: 'captured_offline',
    local_audio_uri: 'file:///app-sandbox/documents/pending_drafts/user-a/draft-1.m4a',
    audio_storage_path: null,
    raw_text_input: null,
    reference_date_ist: '2026-12-20',
    ai_parse_log_id: null,
    transcript: null,
    parse_warnings: [],
    error_message: null,
    created_at_iso: '2026-12-20T10:00:00.000Z',
    updated_at_iso: '2026-12-20T10:00:00.000Z',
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
      amount_inr: '2500',
      payment_mode: 'cash',
      category_slug: 'monthly_maintenance',
      description: 'Flat 101 Dec maintenance',
      transaction_date: '2026-12-20',
      flat_number: '101',
      maintenance_months: ['2026-12'],
      confidence: 0.95,
      ambiguity_notes: null,
    },
    edited_payload: null,
    uploaded_receipt_path: null,
    local_receipt_uri: 'file:///app-sandbox/documents/pending_drafts/user-a/draft-1_entry_0.jpg',
    transaction_id: null,
    error_message: null,
    created_at_iso: '2026-12-20T10:01:00.000Z',
    updated_at_iso: '2026-12-20T10:01:00.000Z',
    ...overrides,
  };
}

function toNodeSqliteParams(params: readonly SqliteBindValue[]): SQLInputValue[] {
  return params.map((value) => (typeof value === 'boolean' ? (value ? 1 : 0) : value));
}

function createNodeSqliteExecutor(): SqliteExecutor {
  const db = new DatabaseSync(':memory:');
  return {
    async execAsync(source: string): Promise<void> {
      db.exec(source);
    },
    async runAsync(
      source: string,
      params: readonly SqliteBindValue[] = [],
    ): Promise<SqliteRunResult> {
      const info = db.prepare(source).run(...toNodeSqliteParams(params));
      return {
        changes: Number(info.changes),
        lastInsertRowId: Number(info.lastInsertRowid),
      };
    },
    async getFirstAsync<T>(
      source: string,
      params: readonly SqliteBindValue[] = [],
    ): Promise<T | null> {
      const row = db.prepare(source).get(...toNodeSqliteParams(params));
      return (row as T | undefined) ?? null;
    },
    async getAllAsync<T>(source: string, params: readonly SqliteBindValue[] = []): Promise<T[]> {
      return db.prepare(source).all(...toNodeSqliteParams(params)) as T[];
    },
    async withTransactionAsync<T>(fn: () => Promise<T>): Promise<T> {
      db.exec('BEGIN');
      try {
        const result = await fn();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

describe('MOB-13 sequential-sync', () => {
  it('syncs captured_offline and parse_failed drafts strictly sequentially (maxInFlight === 1) in chronological order without auto-posting', async () => {
    const drafts: PendingDraftRecord[] = [
      makeDraft({
        id: 'd-3',
        status: 'parse_failed',
        created_at_iso: '2026-12-20T12:00:00.000Z',
      }),
      makeDraft({
        id: 'd-skip-ready',
        status: 'parsed_ready',
        created_at_iso: '2026-12-20T09:00:00.000Z',
      }),
      makeDraft({
        id: 'd-1',
        status: 'captured_offline',
        created_at_iso: '2026-12-20T10:00:00.000Z',
      }),
      makeDraft({
        id: 'd-skip-confirmed',
        status: 'confirmed',
        created_at_iso: '2026-12-20T08:00:00.000Z',
      }),
      makeDraft({
        id: 'd-2',
        status: 'captured_offline',
        created_at_iso: '2026-12-20T11:00:00.000Z',
      }),
      makeDraft({
        id: 'd-4',
        status: 'captured_offline',
        created_at_iso: '2026-12-20T13:00:00.000Z',
      }),
    ];

    let inFlight = 0;
    let maxInFlight = 0;
    const processedOrder: string[] = [];
    const progressEvents: DraftSyncProgress[] = [];
    const postTransactionSpy = vi.fn();

    const summary = await runSequentialDraftSync({
      drafts,
      isOnline: true,
      onDraftProgress: (event) => progressEvents.push(event),
      syncSingleDraft: async (draft) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        processedOrder.push(draft.id);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        // Must only upload/parse into parsed_ready — never auto-post!
        return { status: 'parsed_ready' };
      },
    });

    expect(maxInFlight).toBe(1);
    expect(processedOrder).toEqual(['d-1', 'd-2', 'd-3', 'd-4']);
    expect(postTransactionSpy).not.toHaveBeenCalled();
    expect(summary).toEqual({
      totalEligible: 4,
      syncedDraftIds: ['d-1', 'd-2', 'd-3', 'd-4'],
      failedDraftIds: [],
      skippedDraftIds: [],
      stoppedReason: 'completed',
      errorMessage: null,
    });
    expect(
      progressEvents.map((e) => `${e.phase}:${e.draftId}:${e.currentIndex}/${e.totalCount}`),
    ).toEqual([
      'starting:d-1:1/4',
      'finished:d-1:1/4',
      'starting:d-2:2/4',
      'finished:d-2:2/4',
      'starting:d-3:3/4',
      'finished:d-3:3/4',
      'starting:d-4:4/4',
      'finished:d-4:4/4',
    ]);
  });

  it('stops cleanly on RATE_LIMITED and reports remaining drafts as skipped', async () => {
    const drafts = [
      makeDraft({ id: 'd-1', created_at_iso: '2026-12-20T10:00:00.000Z' }),
      makeDraft({ id: 'd-2', created_at_iso: '2026-12-20T11:00:00.000Z' }),
      makeDraft({ id: 'd-3', created_at_iso: '2026-12-20T12:00:00.000Z' }),
    ];

    const calls: string[] = [];
    const summary = await runSequentialDraftSync({
      drafts,
      isOnline: true,
      syncSingleDraft: async (draft) => {
        calls.push(draft.id);
        if (draft.id === 'd-2') {
          return {
            status: 'RATE_LIMITED',
            errorMessage: 'Too many AI requests — wait 30 seconds.',
          };
        }
        return { status: 'parsed_ready' };
      },
    });

    expect(calls).toEqual(['d-1', 'd-2']);
    expect(summary).toEqual({
      totalEligible: 3,
      syncedDraftIds: ['d-1'],
      failedDraftIds: [],
      skippedDraftIds: ['d-2', 'd-3'],
      stoppedReason: 'rate_limited',
      errorMessage: 'Too many AI requests — wait 30 seconds.',
    });
  });

  it('stops cleanly on OFFLINE result, !isOnline, and AbortSignal', async () => {
    const drafts = [
      makeDraft({ id: 'd-1', created_at_iso: '2026-12-20T10:00:00.000Z' }),
      makeDraft({ id: 'd-2', created_at_iso: '2026-12-20T11:00:00.000Z' }),
    ];

    const syncSpy = vi.fn(async () => ({ status: 'parsed_ready' as const }));
    const offlineSummary = await runSequentialDraftSync({
      drafts,
      isOnline: false,
      syncSingleDraft: syncSpy,
    });
    expect(syncSpy).not.toHaveBeenCalled();
    expect(offlineSummary.stoppedReason).toBe('offline');
    expect(offlineSummary.skippedDraftIds).toEqual(['d-1', 'd-2']);

    const runtimeOfflineSummary = await runSequentialDraftSync({
      drafts,
      isOnline: true,
      syncSingleDraft: async () => ({ status: 'OFFLINE' }),
    });
    expect(runtimeOfflineSummary.stoppedReason).toBe('offline');
    expect(runtimeOfflineSummary.skippedDraftIds).toEqual(['d-1', 'd-2']);

    const controller = new AbortController();
    const abortedSummary = await runSequentialDraftSync({
      drafts,
      isOnline: true,
      signal: controller.signal,
      syncSingleDraft: async (draft) => {
        if (draft.id === 'd-1') {
          controller.abort();
        }
        return { status: 'parsed_ready' };
      },
    });
    expect(abortedSummary).toEqual({
      totalEligible: 2,
      syncedDraftIds: ['d-1'],
      failedDraftIds: [],
      skippedDraftIds: ['d-2'],
      stoppedReason: 'aborted',
      errorMessage: 'Draft sync was cancelled.',
    });
  });

  it('continues sequentially when an individual draft fails or throws', async () => {
    const drafts = [
      makeDraft({ id: 'd-1', created_at_iso: '2026-12-20T10:00:00.000Z' }),
      makeDraft({ id: 'd-2', created_at_iso: '2026-12-20T11:00:00.000Z' }),
      makeDraft({ id: 'd-3', created_at_iso: '2026-12-20T12:00:00.000Z' }),
    ];

    const summary = await runSequentialDraftSync({
      drafts,
      isOnline: true,
      syncSingleDraft: async (draft) => {
        if (draft.id === 'd-1') {
          return { status: 'failed', errorMessage: 'Audio unclear' };
        }
        if (draft.id === 'd-2') {
          throw new Error('Unexpected parse error');
        }
        return { status: 'parsed_ready' };
      },
    });

    expect(summary).toEqual({
      totalEligible: 3,
      syncedDraftIds: ['d-3'],
      failedDraftIds: ['d-1', 'd-2'],
      skippedDraftIds: [],
      stoppedReason: 'completed',
      errorMessage: null,
    });
  });

  it('discardPendingDraft deletes local audio/receipt files and SQLite draft + cascaded entries, while blocking in-flight drafts', async () => {
    const executor = createNodeSqliteExecutor();
    await initializeStorageSchema(executor);
    const draftsRepo = new PendingDraftsRepository(executor);
    const fsPort = new InMemoryFileSystemPort();

    const draft = makeDraft({
      id: 'draft-discard-1',
      user_id: 'user-a',
      status: 'parsed_ready',
      local_audio_uri: 'file:///app-sandbox/documents/pending_drafts/user-a/draft-discard-1.m4a',
    });
    const entry = makeEntry({
      id: 'entry-discard-1',
      draft_id: 'draft-discard-1',
      user_id: 'user-a',
      local_receipt_uri:
        'file:///app-sandbox/documents/pending_drafts/user-a/draft-discard-1_entry_0.jpg',
    });

    await draftsRepo.upsertDraft(draft);
    await draftsRepo.upsertDraftEntries('user-a', 'draft-discard-1', [entry]);
    fsPort.writeFileForTest(draft.local_audio_uri!, 'audio-bytes');
    fsPort.writeFileForTest(entry.local_receipt_uri!, 'receipt-bytes');

    const result = await discardPendingDraft({
      userId: 'user-a',
      draftId: 'draft-discard-1',
      draftsRepo,
      fsPort,
    });

    expect(result.deleted).toBe(true);
    expect(result.deletedFileUris).toEqual([
      'file:///app-sandbox/documents/pending_drafts/user-a/draft-discard-1.m4a',
      'file:///app-sandbox/documents/pending_drafts/user-a/draft-discard-1_entry_0.jpg',
    ]);
    expect(await draftsRepo.getDraftById('user-a', 'draft-discard-1')).toBeNull();
    expect(await draftsRepo.listEntriesByDraft('user-a', 'draft-discard-1')).toEqual([]);
    expect(await fsPort.existsAsync(draft.local_audio_uri!)).toBe(false);
    expect(await fsPort.existsAsync(entry.local_receipt_uri!)).toBe(false);

    // Refuses to discard an actively uploading/parsing/submitting draft
    const inFlightDraft = makeDraft({
      id: 'draft-inflight',
      user_id: 'user-a',
      client_request_id: 'req-inflight',
      status: 'uploading',
    });
    await draftsRepo.upsertDraft(inFlightDraft);
    await expect(
      discardPendingDraft({
        userId: 'user-a',
        draftId: 'draft-inflight',
        draftsRepo,
        fsPort,
      }),
    ).rejects.toThrow(/in progress/i);
  });
});
