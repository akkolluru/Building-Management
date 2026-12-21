import { STORAGE_OBJECT_NOT_FOUND } from '@repo/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  buildAdminShareMessage,
  captureTextDraft,
  captureVoiceDraft,
  confirmDraftEntry,
  discardDraft,
  discardPendingDraft,
  DocumentFileStore,
  evaluateDraftStaleness,
  InMemoryAudioFileCopierPort,
  InMemoryFileSystemPort,
  InMemorySharePort,
  InMemorySqliteExecutor,
  loadDraftPreviewSession,
  MobileStorageService,
  PendingDraftsRepository,
  runParseDraftPipeline,
  runSequentialDraftSync,
  skipDraftEntry,
  type SupabaseAiPreviewRpcClient,
  type SupabaseVoiceStoragePort,
  type TransactionCreatorPort,
} from '../src/index.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const AI_LOG_ID = '22222222-2222-4222-8222-222222222222';
const CAT_WATER_ID = '33333333-3333-4333-8333-333333333333';
const CAT_REPAIRS_ID = '44444444-4444-4444-8444-444444444444';

describe('Sprint 11 integration — MOB-10 + MOB-11 + MOB-12 + MOB-13', () => {
  it('completes offline capture -> force-kill -> sequential sync with self-heal -> mid-batch kill/resume -> skip & confirm -> .m4a cleanup', async () => {
    const fsPort = new InMemoryFileSystemPort('file:///documents/');
    const fileStore = new DocumentFileStore(fsPort);
    const copier = new InMemoryAudioFileCopierPort(fsPort);
    const executor1 = new InMemorySqliteExecutor();
    const storage1 = new MobileStorageService({ executor: executor1, fileSystem: fsPort });
    await storage1.initialize();

    const draftsRepo1 = new PendingDraftsRepository(executor1);

    // 1. MOB-10: Capture 1 voice draft + 1 text draft offline
    copier.registerSourceFile('file:///tmp/recorded-1.m4a', 12_345, 'fake-m4a-bytes');
    const voiceDraft = await captureVoiceDraft({
      userId: USER_ID,
      sourceAudioUri: 'file:///tmp/recorded-1.m4a',
      referenceDateIst: '2026-12-20',
      repository: draftsRepo1,
      fileStore,
      audioCopier: copier,
    });
    const textDraft = await captureTextDraft({
      userId: USER_ID,
      rawTextInput: 'Paid 500 cash for plumber',
      referenceDateIst: '2026-12-20',
      repository: draftsRepo1,
    });

    expect(voiceDraft.local_audio_uri).toContain(`pending_drafts/${USER_ID}/`);
    expect(await fsPort.existsAsync(voiceDraft.local_audio_uri!)).toBe(true);
    expect(textDraft.status).toBe('captured_offline');

    // 2. Simulate app force-kill: reopen SQLite from snapshot
    const executor2 = InMemorySqliteExecutor.fromSnapshot(executor1.exportSnapshot());
    const draftsRepo2 = new PendingDraftsRepository(executor2);

    const storedDrafts = await draftsRepo2.listDraftsByUser(USER_ID);
    expect(storedDrafts).toHaveLength(2);

    // 3. MOB-13 + MOB-11: Strictly sequential on-demand sync (concurrency === 1)
    // Simulate stale STORAGE_OBJECT_NOT_FOUND on first voice parse attempt -> single transparent self-heal
    let inFlight = 0;
    let maxInFlight = 0;
    let voiceUploadCalls = 0;
    let voiceParseAttempts = 0;

    const voiceStorage: SupabaseVoiceStoragePort = {
      uploadAudioFile: vi.fn(async (bucketPath: string) => {
        voiceUploadCalls += 1;
        return { path: bucketPath };
      }),
    };

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { input_mode: string };
      if (body.input_mode === 'voice') {
        voiceParseAttempts += 1;
        if (voiceParseAttempts === 1) {
          return new Response(JSON.stringify({ error: { code: STORAGE_OBJECT_NOT_FOUND } }), {
            status: 422,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            ai_parse_log_id: AI_LOG_ID,
            transcript: 'Water tanker 1200 cash, security tea 200 cash, plumber 800 cash',
            parse_warnings: [],
            entries: [
              {
                entry_index: 0,
                type: 'debit',
                transfer_direction: null,
                amount_inr: '1200.00',
                payment_mode: 'cash',
                category_slug: 'water_tanker',
                description: 'Water tanker',
                transaction_date: '2026-12-20',
                flat_number: null,
                maintenance_months: [],
                confidence: 0.94,
                ambiguity_notes: null,
              },
              {
                entry_index: 1,
                type: 'debit',
                transfer_direction: null,
                amount_inr: '200.00',
                payment_mode: 'cash',
                category_slug: 'repairs',
                description: 'Security tea',
                transaction_date: '2026-12-20',
                flat_number: null,
                maintenance_months: [],
                confidence: 0.85,
                ambiguity_notes: null,
              },
              {
                entry_index: 2,
                type: 'debit',
                transfer_direction: null,
                amount_inr: '800.00',
                payment_mode: 'cash',
                category_slug: 'repairs',
                description: 'Plumber',
                transaction_date: '2026-12-20',
                flat_number: null,
                maintenance_months: [],
                confidence: 0.91,
                ambiguity_notes: null,
              },
            ],
            confirmed_entry_indices: [],
            skipped_entry_indices: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response(
        JSON.stringify({
          ai_parse_log_id: '55555555-5555-4555-8555-555555555555',
          transcript: 'Paid 500 cash for plumber',
          parse_warnings: [],
          entries: [
            {
              entry_index: 0,
              type: 'debit',
              transfer_direction: null,
              amount_inr: '500.00',
              payment_mode: 'cash',
              category_slug: 'repairs',
              description: 'Plumber',
              transaction_date: '2026-12-20',
              flat_number: null,
              maintenance_months: [],
              confidence: 0.95,
              ambiguity_notes: null,
            },
          ],
          confirmed_entry_indices: [],
          skipped_entry_indices: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const syncSummary = await runSequentialDraftSync({
      drafts: storedDrafts,
      isOnline: true,
      syncSingleDraft: async (draft) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          const outcome = await runParseDraftPipeline({
            draft,
            userId: USER_ID,
            apiBaseUrl: 'https://api.example.com',
            accessToken: 'jwt-token',
            storagePort: voiceStorage,
            draftsRepo: draftsRepo2,
            entriesRepo: draftsRepo2,
            fetchPort: fetchMock,
          });
          return outcome.ok
            ? { status: 'parsed_ready' }
            : { status: 'failed', errorMessage: outcome.errorMessage };
        } finally {
          inFlight -= 1;
        }
      },
    });

    expect(maxInFlight).toBe(1);
    expect(syncSummary.syncedDraftIds).toHaveLength(2);
    expect(voiceUploadCalls).toBe(2); // Initial upload + 1 self-heal re-upload
    expect(voiceParseAttempts).toBe(2);

    // 4. MOB-12: Confirm Entry 1 of 3 -> .m4a still preserved
    const txCreator: TransactionCreatorPort = {
      createTransaction: vi.fn(async (params) => ({
        id: `tx-${params.aiEntryIndex ?? 0}`,
        version: 1,
        is_duplicate: false,
        is_deleted: false,
      })),
    };
    const previewRpc: SupabaseAiPreviewRpcClient = {
      rpc: vi.fn(async () => ({ data: { status: 'partially_confirmed' }, error: null })),
    };

    const sessionBeforeKill = await loadDraftPreviewSession({
      userId: USER_ID,
      draftId: voiceDraft.id,
      draftsRepo: draftsRepo2,
      entriesRepo: draftsRepo2,
    });
    expect(sessionBeforeKill.totalCount).toBe(3);
    expect(sessionBeforeKill.activeEntry?.entry_index).toBe(0);

    await confirmDraftEntry({
      draft: sessionBeforeKill.draft,
      entry: sessionBeforeKill.activeEntry!,
      submitPayload: {
        clientRequestId: sessionBeforeKill.activeEntry!.client_request_id,
        categorySlug: 'water_tanker',
        flatId: null,
        flatNumber: null,
        selectedMonths: [],
        guardrailsConfirmed: { highAmount: false, nearDuplicate: false },
        fields: {
          type: 'debit',
          transfer_direction: null,
          payment_mode: 'cash',
          amount_paise: 120_000,
          category_id: CAT_WATER_ID,
          description: 'Water tanker',
          transaction_date: '2026-12-20',
          receipt_storage_path: null,
        },
        allocations: [],
      },
      transactionRepo: txCreator,
      draftsRepo: draftsRepo2,
      entriesRepo: draftsRepo2,
      fileSystemPort: fsPort,
    });

    expect(await fsPort.existsAsync(voiceDraft.local_audio_uri!)).toBe(true);

    // 5. Simulate mid-batch app kill -> reopen SQLite -> resumes directly at Entry 2 of 3
    const executor3 = InMemorySqliteExecutor.fromSnapshot(executor2.exportSnapshot());
    const draftsRepo3 = new PendingDraftsRepository(executor3);

    const resumedSession = await loadDraftPreviewSession({
      userId: USER_ID,
      draftId: voiceDraft.id,
      draftsRepo: draftsRepo3,
      entriesRepo: draftsRepo3,
    });
    expect(resumedSession.confirmedCount).toBe(1);
    expect(resumedSession.activeEntry?.entry_index).toBe(1);

    // Discard is forbidden once >= 1 entry is confirmed
    await expect(
      discardDraft({
        draft: resumedSession.draft,
        entries: resumedSession.entries,
        rpcClient: previewRpc,
        draftsRepo: draftsRepo3,
        fileSystemPort: fsPort,
      }),
    ).rejects.toThrow();

    // Skip Entry 2 (index 1) -> .m4a still preserved while Entry 3 is pending
    await skipDraftEntry({
      draft: resumedSession.draft,
      entry: resumedSession.activeEntry!,
      rpcClient: previewRpc,
      draftsRepo: draftsRepo3,
      entriesRepo: draftsRepo3,
      fileSystemPort: fsPort,
    });
    expect(previewRpc.rpc).toHaveBeenCalledWith('skip_ai_parse_entry', {
      p_parse_log_id: AI_LOG_ID,
      p_entry_index: 1,
    });
    expect(await fsPort.existsAsync(voiceDraft.local_audio_uri!)).toBe(true);

    // Confirm Entry 3 (index 2) -> all entries terminal -> local .m4a deleted!
    const finalSession = await loadDraftPreviewSession({
      userId: USER_ID,
      draftId: voiceDraft.id,
      draftsRepo: draftsRepo3,
      entriesRepo: draftsRepo3,
    });
    expect(finalSession.activeEntry?.entry_index).toBe(2);

    const finalConfirm = await confirmDraftEntry({
      draft: finalSession.draft,
      entry: finalSession.activeEntry!,
      submitPayload: {
        clientRequestId: finalSession.activeEntry!.client_request_id,
        categorySlug: 'repairs',
        flatId: null,
        flatNumber: null,
        selectedMonths: [],
        guardrailsConfirmed: { highAmount: false, nearDuplicate: false },
        fields: {
          type: 'debit',
          transfer_direction: null,
          payment_mode: 'cash',
          amount_paise: 80_000,
          category_id: CAT_REPAIRS_ID,
          description: 'Plumber',
          transaction_date: '2026-12-20',
          receipt_storage_path: null,
        },
        allocations: [],
      },
      transactionRepo: txCreator,
      draftsRepo: draftsRepo3,
      entriesRepo: draftsRepo3,
      fileSystemPort: fsPort,
    });

    expect(finalConfirm.allEntriesComplete).toBe(true);
    expect(await fsPort.existsAsync(voiceDraft.local_audio_uri!)).toBe(false);
  });

  it('guides Treasurer through >7-day closed-month Share-to-Admin + Discard flow', async () => {
    const fsPort = new InMemoryFileSystemPort('file:///documents/');
    const executor = new InMemorySqliteExecutor();
    const storage = new MobileStorageService({ executor, fileSystem: fsPort });
    await storage.initialize();
    const draftsRepo = new PendingDraftsRepository(executor);

    const staleDraft = await captureTextDraft({
      userId: USER_ID,
      rawTextInput: 'Paid 2500 cash for lift service on 28 Nov',
      referenceDateIst: '2026-11-28',
      repository: draftsRepo,
      nowIso: () => '2026-11-28T06:00:00.000Z',
    });

    // Today is 10 Dec 2026 (past 7-day grace window for Nov 2026)
    const staleness = evaluateDraftStaleness({
      createdAtIso: staleDraft.created_at_iso,
      transactionDateIst: '2026-11-28',
      role: 'treasurer',
      todayIst: '2026-12-10',
      openingBalanceDate: '2026-10-01',
      nowMs: Date.parse('2026-12-10T06:00:00.000Z'),
    });

    expect(staleness.isOver24Hours).toBe(true);
    expect(staleness.over24HoursBanner).toBe('Recorded on 28 Nov — verify transaction date');
    expect(staleness.isClosedMonthForTreasurer).toBe(true);
    expect(staleness.closedMonthMessage).toContain('November 2026 is closed for direct entry');

    const sharePort = new InMemorySharePort();
    const message = buildAdminShareMessage({
      draft: staleDraft,
      transactionDateIst: '2026-11-28',
    });
    await sharePort.shareText({ title: 'Closed Month Draft', message });
    expect(sharePort.sharedPayloads).toHaveLength(1);
    expect(sharePort.sharedPayloads[0]?.message).toContain('Paid 2500 cash for lift service');

    await discardPendingDraft({
      userId: USER_ID,
      draftId: staleDraft.id,
      draftsRepo,
      fsPort,
    });
    expect(await draftsRepo.getDraftById(USER_ID, staleDraft.id)).toBeNull();
  });
});
