import { STORAGE_OBJECT_NOT_FOUND, SYSTEM_CATEGORY_SLUGS } from '@repo/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  attachReceiptPostSave,
  canShowCollectShortcut,
  computeClockSkewMs,
  DocumentFileStore,
  executeFlagTransaction,
  executeQuickUndo,
  executeWithReceiptSelfHeal,
  getCollectButtonState,
  getUndoWindowState,
  InMemoryFileSystemPort,
  InMemorySqliteExecutor,
  loadMaintenanceCollectPrefill,
  loadReceiptForViewer,
  MobileStorageService,
  OFFLINE_COLLECT_CUE,
  PendingDraftsRepository,
  QUICK_UNDO_REASON_CHIPS,
  type SupabaseTransactionClient,
  TransactionRepository,
  uploadReceiptPhoto,
} from '../src/index.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const FLAT_ID = '22222222-2222-4222-8222-222222222222';
const CAT_MAINT_ID = '33333333-3333-4333-8333-333333333333';
const TX_ID = '44444444-4444-4444-8444-444444444444';
const CLIENT_REQ_ID = '55555555-5555-4555-8555-555555555555';

describe('Sprint 10 integration — MOB-06 + MOB-07 + MOB-08 + MOB-09', () => {
  it('completes 1-Tap Collect -> create_transaction -> 2-min Quick Undo end-to-end', async () => {
    const serverNowIso = '2026-12-21T06:00:00.000Z';
    const localReceivedMs = Date.parse('2026-12-21T06:05:00.000Z'); // 5 min fast device clock

    const rpcMock = vi.fn(async (fn: string, args?: Record<string, unknown>) => {
      if (fn === 'get_flat_open_dues') {
        return {
          data: [
            {
              flat_id: FLAT_ID,
              billing_month: '2026-12',
              due_paise: 250_000,
              net_paid_paise: 0,
              pending_paise: 250_000,
              is_vacant: false,
              is_exempt: false,
            },
          ],
          error: null,
        };
      }
      if (fn === 'create_transaction') {
        expect(args?.p_client_request_id).toBe(CLIENT_REQ_ID);
        return {
          data: {
            id: TX_ID,
            version: 1,
            is_duplicate: false,
            is_deleted: false,
            transaction: {
              id: TX_ID,
              type: 'credit',
              transfer_direction: null,
              payment_mode: 'cash',
              amount_paise: 250_000,
              category_id: CAT_MAINT_ID,
              description: 'Maintenance - Flat 101 (2026-12)',
              transaction_date: '2026-12-21',
              receipt_storage_path: null,
              client_request_id: CLIENT_REQ_ID,
              ai_parse_log_id: null,
              ai_parse_entry_index: null,
              version: 1,
              is_flagged: false,
              flag_note: null,
              flagged_by: null,
              flagged_at: null,
              created_by: USER_ID,
              created_at: serverNowIso,
              updated_by: USER_ID,
              updated_at: serverNowIso,
              deleted_at: null,
              deleted_by: null,
              delete_reason: null,
            },
          },
          error: null,
        };
      }
      if (fn === 'treasurer_undo_recent_transaction') {
        return {
          data: {
            id: TX_ID,
            version: 2,
            deleted_at: '2026-12-21T06:00:35.000Z',
            delete_reason: QUICK_UNDO_REASON_CHIPS[0],
          },
          error: null,
        };
      }
      return { data: null, error: { message: `Unexpected RPC ${fn}` } };
    });

    // 1. MOB-07: Role & status gating + offline cue + live prefill
    expect(
      canShowCollectShortcut('member', { status: 'Pending', flat_pending_paise: 250_000 }),
    ).toBe(false);
    expect(
      getCollectButtonState({
        role: 'treasurer',
        row: { status: 'Pending', flat_pending_paise: 250_000 },
        isOnline: false,
      }),
    ).toEqual({
      visible: true,
      disabled: true,
      offlineCue: OFFLINE_COLLECT_CUE,
    });

    const prefill = await loadMaintenanceCollectPrefill({
      client: { rpc: rpcMock },
      flatId: FLAT_ID,
      flatNumber: '101',
      selectedMonth: '2026-12',
      fallbackPendingPaise: 250_000,
      isOnline: true,
    });

    expect(prefill.categorySlug).toBe(SYSTEM_CATEGORY_SLUGS.MONTHLY_MAINTENANCE);
    expect(prefill.suggestedAmountInr).toBe('2500');
    expect(prefill.preferredMonths).toEqual(['2026-12']);

    // 2. MOB-06: Submit idempotent create_transaction
    const executor = new InMemorySqliteExecutor();
    const storage = new MobileStorageService({
      executor,
      fileSystem: new InMemoryFileSystemPort(),
    });
    await storage.initialize();

    const txClient: SupabaseTransactionClient = {
      rpc: rpcMock,
      from: () => {
        throw new Error('Not expected in this test');
      },
    };
    const repo = new TransactionRepository({
      client: txClient,
      storage,
      drafts: new PendingDraftsRepository(executor),
      isOnline: () => true,
    });

    const created = await repo.createTransaction({
      clientRequestId: CLIENT_REQ_ID,
      fields: {
        type: 'credit',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_paise: prefill.suggestedAmountPaise,
        category_id: CAT_MAINT_ID,
        description: prefill.description,
        transaction_date: '2026-12-21',
        receipt_storage_path: null,
      },
      allocations: [
        {
          flat_id: FLAT_ID,
          billing_month: '2026-12',
          amount_paise: 250_000,
        },
      ],
    });

    expect(created.id).toBe(TX_ID);
    expect(created.version).toBe(1);

    // 3. MOB-09: Skew-adjusted 2-minute window -> 1-tap Quick Undo
    const skewMs = computeClockSkewMs(serverNowIso, localReceivedMs);
    const windowAt35s = getUndoWindowState({
      createdAtIso: serverNowIso,
      nowMs: localReceivedMs + 35_000,
      clockSkewMs: skewMs,
      actorUserId: USER_ID,
      createdByUserId: USER_ID,
      actorRole: 'treasurer',
    });

    expect(windowAt35s.mode).toBe('undo');
    expect(windowAt35s.undoLabel).toBe('Undo Mistake (1m 25s left)');

    const undone = await executeQuickUndo({
      client: { rpc: rpcMock },
      transactionId: created.id,
      expectedVersion: created.version,
      reason: QUICK_UNDO_REASON_CHIPS[0],
    });

    expect(undone.version).toBe(2);
    expect(undone.delete_reason).toBe('Wrong amount');
  });

  it('self-heals STORAGE_OBJECT_NOT_FOUND once on receipt upload, caches viewer locally, and transitions to Flag after 120s', async () => {
    const fsPort = new InMemoryFileSystemPort('file:///app-sandbox/documents/');
    const fileStore = new DocumentFileStore(fsPort);

    let uploadAttempt = 0;
    const uploadedPaths: string[] = [];
    const signedUrlSpy = vi.fn(async () => 'https://signed.example.com/rcpt?token=abc');
    const storagePort = {
      upload: vi.fn(async (path: string, _uri: string, options: { upsert: false }) => {
        expect(options.upsert).toBe(false);
        uploadAttempt += 1;
        uploadedPaths.push(path);
        return { path };
      }),
      createSignedUrl: signedUrlSpy,
    };

    const submitSpy = vi.fn(async (path: string) => {
      if (path.includes('stale-uuid')) {
        throw new Error(`RPC failed: ${STORAGE_OBJECT_NOT_FOUND}`);
      }
      return { id: TX_ID, version: 2, receipt_storage_path: path };
    });

    const persisted: Array<string | null> = [];
    const healed = await executeWithReceiptSelfHeal({
      initialUploadedPath: `${USER_ID}/stale-uuid-0000-0000-0000-000000000000.jpg`,
      localFileUri: 'file:///app-sandbox/documents/pending_drafts/local.jpg',
      uploadFresh: async (uri) => {
        const res = await uploadReceiptPhoto({
          storage: storagePort,
          userId: USER_ID,
          localFileUri: uri,
          generateUuid: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        });
        return res.storagePath;
      },
      persistUploadedPath: (p) => {
        persisted.push(p);
      },
      clearUploadedPath: () => {
        persisted.push(null);
      },
      submitWithPath: submitSpy,
    });

    expect(uploadAttempt).toBe(1);
    expect(submitSpy).toHaveBeenCalledTimes(2);
    expect(persisted).toEqual([null, `${USER_ID}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg`]);
    expect(healed.result.receipt_storage_path).toBe(
      `${USER_ID}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg`,
    );

    // Post-save append RPC
    const appendRpc = {
      attachTransactionReceipt: vi.fn(async () => ({
        id: TX_ID,
        version: 3,
        receipt_storage_path: `${USER_ID}/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jpg`,
        updated_at: '2026-12-21T06:01:00.000Z',
      })),
    };
    const appended = await attachReceiptPostSave({
      rpcClient: appendRpc,
      storagePort,
      userId: USER_ID,
      transactionId: TX_ID,
      expectedVersion: 2,
      localFileUri: 'file:///app-sandbox/documents/pending_drafts/post-save.jpg',
      generateUuid: () => 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    expect(appended.result.version).toBe(3);

    // Lazy 5-min viewer downloads once and serves local cache on second open
    const downloaderPort = {
      downloadToFile: vi.fn(async (_url: string, destUri: string) => {
        fsPort.writeFileForTest(destUri, 'jpeg-bytes');
        return destUri;
      }),
    };
    const firstView = await loadReceiptForViewer({
      userId: USER_ID,
      receiptStoragePath: appended.result.receipt_storage_path,
      storagePort,
      fileStore,
      fsPort,
      downloaderPort,
    });
    const secondView = await loadReceiptForViewer({
      userId: USER_ID,
      receiptStoragePath: appended.result.receipt_storage_path,
      storagePort,
      fileStore,
      fsPort,
      downloaderPort,
    });

    expect(firstView.source).toBe('downloaded_cache');
    expect(secondView.source).toBe('local_cache');
    expect(signedUrlSpy).toHaveBeenCalledTimes(1);
    expect(signedUrlSpy).toHaveBeenCalledWith(appended.result.receipt_storage_path, 300);

    // After 120s -> automatic Flag Mistake transition
    const createdAtIso = '2026-12-21T06:00:00.000Z';
    const afterTwoMin = getUndoWindowState({
      createdAtIso,
      nowMs: Date.parse(createdAtIso) + 121_000,
      actorUserId: USER_ID,
      createdByUserId: USER_ID,
      actorRole: 'treasurer',
    });
    expect(afterTwoMin.mode).toBe('flag');

    const flagRpc = vi.fn(async () => ({
      data: {
        id: TX_ID,
        version: 4,
        is_flagged: true as const,
        flag_note: 'Wrong flat selected',
        flagged_by: USER_ID,
        flagged_at: '2026-12-21T06:02:10.000Z',
      },
      error: null,
    }));
    const flagged = await executeFlagTransaction({
      client: { rpc: flagRpc },
      transactionId: TX_ID,
      expectedVersion: 3,
      flagNote: '  Wrong flat selected  ',
    });
    expect(flagged.is_flagged).toBe(true);
    expect(flagged.version).toBe(4);
  });
});
