import type {
  CategoryRow,
  CreateTransactionReplayResultDto,
  FlatRow,
  ParsedEntryDto,
} from '@repo/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  buildConfirmedDiff,
  confirmDraftEntry,
  DiscardDraftBlockedError,
  discardDraft,
  loadDraftPreviewSession,
  mapParsedEntryToEditorValues,
  shouldBlockLowConfidenceSubmit,
  skipDraftEntry,
  type SupabaseAiPreviewRpcClient,
  type TransactionCreatorPort,
} from '../../src/ai-preview/index.js';
import type { PendingDraftRecord } from '../../src/contracts/index.js';
import {
  initializeStorageSchema,
  InMemoryFileSystemPort,
  InMemorySqliteExecutor,
  PendingDraftsRepository,
  type UpsertPendingDraftEntryInput,
} from '../../src/storage/index.js';
import type { TransactionEditorSubmitPayload } from '../../src/transactions/index.js';

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DRAFT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const PARSE_LOG_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const AUDIO_URI = `file:///app-sandbox/documents/pending_drafts/${USER_ID}/${DRAFT_ID}.m4a`;

const CAT_MAINT_ID = '22222222-2222-4222-8222-222222222222';
const CAT_REPAIR_ID = '33333333-3333-4333-8333-333333333333';
const CAT_ELEC_ID = '44444444-4444-4444-8444-444444444444';
const FLAT_101_ID = '11111111-1111-4111-8111-111111111111';
const FLAT_204_ID = '11111111-1111-4111-8111-222222222222';

const CATEGORIES: CategoryRow[] = [
  {
    id: CAT_MAINT_ID,
    slug: 'monthly_maintenance',
    name: 'Monthly Maintenance',
    kind: 'credit',
    is_system: true,
    is_active: true,
    sort_order: 1,
  },
  {
    id: CAT_REPAIR_ID,
    slug: 'repairs',
    name: 'Repairs & Plumbing',
    kind: 'debit',
    is_system: false,
    is_active: true,
    sort_order: 2,
  },
  {
    id: CAT_ELEC_ID,
    slug: 'electricity',
    name: 'Electricity Bill',
    kind: 'debit',
    is_system: false,
    is_active: true,
    sort_order: 3,
  },
];

const FLATS: FlatRow[] = [
  {
    id: FLAT_101_ID,
    flat_number: '101',
    resident_name: 'Ramesh Sharma',
    is_vacant: false,
    fee_override_paise: null,
    sort_order: 1,
    updated_at: '2026-12-01T00:00:00.000Z',
  },
  {
    id: FLAT_204_ID,
    flat_number: '204',
    resident_name: 'Anita Rao',
    is_vacant: false,
    fee_override_paise: null,
    sort_order: 2,
    updated_at: '2026-12-01T00:00:00.000Z',
  },
];

function createSampleDraft(): PendingDraftRecord {
  return {
    id: DRAFT_ID,
    user_id: USER_ID,
    client_request_id: 'req-draft-001',
    input_mode: 'voice',
    status: 'parsed_ready',
    local_audio_uri: AUDIO_URI,
    audio_storage_path: `${USER_ID}/${DRAFT_ID}.m4a`,
    raw_text_input: null,
    reference_date_ist: '2026-12-20',
    ai_parse_log_id: PARSE_LOG_ID,
    transcript:
      'Collected 2500 UPI from flat 101, paid 800 cash to plumber, and paid 1200 UPI for electricity.',
    parse_warnings: [],
    error_message: null,
    created_at_iso: '2026-12-20T09:00:00.000Z',
    updated_at_iso: '2026-12-20T09:00:00.000Z',
  };
}

function createThreeSampleEntries(): UpsertPendingDraftEntryInput[] {
  return [
    {
      id: 'entry-0',
      draft_id: DRAFT_ID,
      user_id: USER_ID,
      entry_index: 0,
      client_request_id: 'entry-req-0000-0000-0000-000000000001',
      status: 'pending',
      parsed_entry: {
        entry_index: 0,
        type: 'credit',
        transfer_direction: null,
        amount_inr: '2500.00',
        payment_mode: 'upi_bank',
        category_slug: 'monthly_maintenance',
        description: 'Flat 101 Dec maintenance',
        transaction_date: '2026-12-20',
        flat_number: '101',
        maintenance_months: ['2026-12'],
        confidence: 0.94,
        ambiguity_notes: null,
      },
      edited_payload: null,
      transaction_id: null,
      error_message: null,
      created_at_iso: '2026-12-20T09:00:00.000Z',
      updated_at_iso: '2026-12-20T09:00:00.000Z',
    },
    {
      id: 'entry-1',
      draft_id: DRAFT_ID,
      user_id: USER_ID,
      entry_index: 1,
      client_request_id: 'entry-req-0000-0000-0000-000000000002',
      status: 'pending',
      parsed_entry: {
        entry_index: 1,
        type: 'debit',
        transfer_direction: null,
        amount_inr: '800.00',
        payment_mode: 'cash',
        category_slug: 'repairs',
        description: 'Plumber repair',
        transaction_date: '2026-12-20',
        flat_number: null,
        maintenance_months: [],
        confidence: 0.88,
        ambiguity_notes: null,
      },
      edited_payload: null,
      transaction_id: null,
      error_message: null,
      created_at_iso: '2026-12-20T09:00:00.000Z',
      updated_at_iso: '2026-12-20T09:00:00.000Z',
    },
    {
      id: 'entry-2',
      draft_id: DRAFT_ID,
      user_id: USER_ID,
      entry_index: 2,
      client_request_id: 'entry-req-0000-0000-0000-000000000003',
      status: 'pending',
      parsed_entry: {
        entry_index: 2,
        type: 'debit',
        transfer_direction: null,
        amount_inr: '1200.00',
        payment_mode: 'upi_bank',
        category_slug: 'electricity',
        description: 'Common area electricity',
        transaction_date: '2026-12-20',
        flat_number: null,
        maintenance_months: [],
        confidence: 0.91,
        ambiguity_notes: null,
      },
      edited_payload: null,
      transaction_id: null,
      error_message: null,
      created_at_iso: '2026-12-20T09:00:00.000Z',
      updated_at_iso: '2026-12-20T09:00:00.000Z',
    },
  ];
}

function makeSubmitPayload(
  clientRequestId: string,
  overrides: Partial<TransactionEditorSubmitPayload> = {},
): TransactionEditorSubmitPayload {
  return {
    clientRequestId,
    fields: {
      type: 'credit',
      transfer_direction: null,
      payment_mode: 'upi_bank',
      amount_paise: 250_000,
      category_id: CAT_MAINT_ID,
      description: 'Flat 101 Dec maintenance',
      transaction_date: '2026-12-20',
      receipt_storage_path: null,
    },
    allocations: [
      {
        flat_id: FLAT_101_ID,
        billing_month: '2026-12',
        amount_paise: 250_000,
      },
    ],
    categorySlug: 'monthly_maintenance',
    flatId: FLAT_101_ID,
    flatNumber: '101',
    selectedMonths: ['2026-12'],
    guardrailsConfirmed: {
      highAmount: false,
      nearDuplicate: false,
    },
    ...overrides,
  };
}

async function setupSeededStore() {
  const executor = new InMemorySqliteExecutor();
  await initializeStorageSchema(executor);
  const draftsRepo = new PendingDraftsRepository(executor);
  const fsPort = new InMemoryFileSystemPort();
  fsPort.writeFileForTest(AUDIO_URI, 'mock-m4a-bytes');

  const draft = createSampleDraft();
  await draftsRepo.upsertDraft(draft);
  const entries = await draftsRepo.upsertDraftEntries(
    USER_ID,
    DRAFT_ID,
    createThreeSampleEntries(),
  );

  return { executor, draftsRepo, fsPort, draft, entries };
}

describe('MOB-12 crash-safe multi-entry preview controller', () => {
  it('resumes directly at Entry 2 of 3 after app force-kill and preserves .m4a until all entries are terminal', async () => {
    const { executor, draftsRepo, fsPort } = await setupSeededStore();

    const createTransactionMock = vi.fn(
      async (input): Promise<CreateTransactionReplayResultDto> => ({
        id: `tx-for-entry-${String(input.aiEntryIndex)}`,
        version: 1,
        is_duplicate: false,
        is_deleted: false,
      }),
    );
    const txRepo: TransactionCreatorPort = { createTransaction: createTransactionMock };
    const rpcMock = vi.fn(async () => ({ data: { status: 'partially_confirmed' }, error: null }));
    const rpcClient: SupabaseAiPreviewRpcClient = { rpc: rpcMock };

    // 1. Load initial session -> activeEntry is Entry 1 (index 0)
    const initialSession = await loadDraftPreviewSession({
      userId: USER_ID,
      draftId: DRAFT_ID,
      draftsRepo,
    });
    expect(initialSession.totalCount).toBe(3);
    expect(initialSession.confirmedCount).toBe(0);
    expect(initialSession.activeEntry?.entry_index).toBe(0);
    expect(initialSession.activeEntryPosition).toBe(1);

    // 2. Confirm Entry 1 (index 0)
    const firstEntry = initialSession.activeEntry!;
    const confirm1 = await confirmDraftEntry({
      draft: initialSession.draft,
      entry: firstEntry,
      submitPayload: makeSubmitPayload(firstEntry.client_request_id),
      transactionRepo: txRepo,
      draftsRepo,
      fileSystemPort: fsPort,
    });

    expect(confirm1.allEntriesComplete).toBe(false);
    expect(confirm1.audioDeleted).toBe(false);
    expect(await fsPort.existsAsync(AUDIO_URI)).toBe(true);
    expect(createTransactionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        clientRequestId: 'entry-req-0000-0000-0000-000000000001',
        aiParseLogId: PARSE_LOG_ID,
        aiEntryIndex: 0,
      }),
    );

    // 3. Simulate Android force-kill by exporting & reopening SQLite from snapshot
    const snapshot = executor.exportSnapshot();
    const rebootedExecutor = InMemorySqliteExecutor.fromSnapshot(snapshot);
    const rebootedDraftsRepo = new PendingDraftsRepository(rebootedExecutor);

    const resumedSession = await loadDraftPreviewSession({
      userId: USER_ID,
      draftId: DRAFT_ID,
      draftsRepo: rebootedDraftsRepo,
    });

    expect(resumedSession.totalCount).toBe(3);
    expect(resumedSession.confirmedCount).toBe(1);
    expect(resumedSession.skippedCount).toBe(0);
    expect(resumedSession.pendingEntries).toHaveLength(2);
    expect(resumedSession.activeEntry?.entry_index).toBe(1);
    expect(resumedSession.activeEntryPosition).toBe(2);
    expect(await fsPort.existsAsync(AUDIO_URI)).toBe(true);

    // 4. Confirm Entry 2 -> .m4a MUST STILL NOT be deleted because Entry 3 is pending
    const secondEntry = resumedSession.activeEntry!;
    const confirm2 = await confirmDraftEntry({
      draft: resumedSession.draft,
      entry: secondEntry,
      submitPayload: makeSubmitPayload(secondEntry.client_request_id, {
        fields: {
          type: 'debit',
          transfer_direction: null,
          payment_mode: 'cash',
          amount_paise: 80_000,
          category_id: CAT_REPAIR_ID,
          description: 'Plumber repair',
          transaction_date: '2026-12-20',
          receipt_storage_path: null,
        },
        allocations: [],
        categorySlug: 'repairs',
        flatId: null,
        flatNumber: null,
        selectedMonths: [],
      }),
      transactionRepo: txRepo,
      draftsRepo: rebootedDraftsRepo,
      fileSystemPort: fsPort,
    });

    expect(confirm2.allEntriesComplete).toBe(false);
    expect(confirm2.audioDeleted).toBe(false);
    expect(await fsPort.existsAsync(AUDIO_URI)).toBe(true);
    expect(confirm2.session.activeEntry?.entry_index).toBe(2);
    expect(confirm2.session.activeEntryPosition).toBe(3);

    // 5. Skip Entry 3 -> invokes skip_ai_parse_entry RPC, marks draft 'confirmed', and deletes .m4a
    const thirdEntry = confirm2.session.activeEntry!;
    const skip3 = await skipDraftEntry({
      draft: confirm2.session.draft,
      entry: thirdEntry,
      rpcClient,
      draftsRepo: rebootedDraftsRepo,
      fileSystemPort: fsPort,
    });

    expect(rpcMock).toHaveBeenCalledWith('skip_ai_parse_entry', {
      p_parse_log_id: PARSE_LOG_ID,
      p_entry_index: 2,
    });
    expect(skip3.allEntriesComplete).toBe(true);
    expect(skip3.audioDeleted).toBe(true);
    expect(skip3.session.isComplete).toBe(true);
    expect(skip3.session.confirmedCount).toBe(2);
    expect(skip3.session.skippedCount).toBe(1);
    expect(skip3.session.draft.status).toBe('confirmed');
    expect(await fsPort.existsAsync(AUDIO_URI)).toBe(false);

    const storedDraft = await rebootedDraftsRepo.getDraftById(USER_ID, DRAFT_ID);
    expect(storedDraft?.status).toBe('confirmed');
  });

  it('reverts entry to pending on createTransaction failure and reuses constant client_request_id on retry', async () => {
    const { draftsRepo, fsPort } = await setupSeededStore();
    const session = await loadDraftPreviewSession({
      userId: USER_ID,
      draftId: DRAFT_ID,
      draftsRepo,
    });
    const entry0 = session.activeEntry!;

    const createTransactionMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('Network timeout'))
      .mockResolvedValueOnce({
        id: 'tx-retry-ok',
        version: 1,
        is_duplicate: false,
        is_deleted: false,
      });

    const txRepo: TransactionCreatorPort = { createTransaction: createTransactionMock };

    await expect(
      confirmDraftEntry({
        draft: session.draft,
        entry: entry0,
        submitPayload: makeSubmitPayload(entry0.client_request_id),
        transactionRepo: txRepo,
        draftsRepo,
        fileSystemPort: fsPort,
      }),
    ).rejects.toThrow('Network timeout');

    const afterFail = await loadDraftPreviewSession({
      userId: USER_ID,
      draftId: DRAFT_ID,
      draftsRepo,
    });
    expect(afterFail.activeEntry?.id).toBe(entry0.id);
    expect(afterFail.activeEntry?.status).toBe('pending');
    expect(afterFail.activeEntry?.error_message).toBe('Network timeout');

    const retryResult = await confirmDraftEntry({
      draft: afterFail.draft,
      entry: afterFail.activeEntry!,
      submitPayload: makeSubmitPayload(afterFail.activeEntry!.client_request_id),
      transactionRepo: txRepo,
      draftsRepo,
      fileSystemPort: fsPort,
    });

    expect(retryResult.result.id).toBe('tx-retry-ok');
    expect(createTransactionMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ clientRequestId: entry0.client_request_id }),
    );
    expect(createTransactionMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ clientRequestId: entry0.client_request_id }),
    );
  });

  it('blocks discardDraft when confirmedCount > 0 and allows discardDraft when confirmedCount === 0', async () => {
    const { draftsRepo, fsPort } = await setupSeededStore();
    const rpcMock = vi.fn(async () => ({ data: { status: 'discarded' }, error: null }));
    const rpcClient: SupabaseAiPreviewRpcClient = { rpc: rpcMock };

    // Confirm Entry 1 so confirmedCount === 1
    const session = await loadDraftPreviewSession({
      userId: USER_ID,
      draftId: DRAFT_ID,
      draftsRepo,
    });
    const txRepo: TransactionCreatorPort = {
      createTransaction: vi.fn(async () => ({
        id: 'tx-1',
        version: 1,
        is_duplicate: false,
        is_deleted: false,
      })),
    };
    const afterConfirm1 = await confirmDraftEntry({
      draft: session.draft,
      entry: session.activeEntry!,
      submitPayload: makeSubmitPayload(session.activeEntry!.client_request_id),
      transactionRepo: txRepo,
      draftsRepo,
      fileSystemPort: fsPort,
    });

    // Attempt discard -> MUST throw DiscardDraftBlockedError without calling RPC or deleting audio
    await expect(
      discardDraft({
        draft: afterConfirm1.session.draft,
        entries: afterConfirm1.session.entries,
        rpcClient,
        draftsRepo,
        fileSystemPort: fsPort,
      }),
    ).rejects.toBeInstanceOf(DiscardDraftBlockedError);

    expect(rpcMock).not.toHaveBeenCalled();
    expect(await fsPort.existsAsync(AUDIO_URI)).toBe(true);

    // Now test a fresh draft with confirmedCount === 0 -> discard succeeds!
    const fresh = await setupSeededStore();
    const freshSession = await loadDraftPreviewSession({
      userId: USER_ID,
      draftId: DRAFT_ID,
      draftsRepo: fresh.draftsRepo,
    });
    const discardResult = await discardDraft({
      draft: freshSession.draft,
      entries: freshSession.entries,
      rpcClient,
      draftsRepo: fresh.draftsRepo,
      fileSystemPort: fresh.fsPort,
    });

    expect(discardResult).toEqual({ discarded: true, audioDeleted: true });
    expect(rpcMock).toHaveBeenCalledWith('discard_ai_parse_log', {
      p_parse_log_id: PARSE_LOG_ID,
    });
    expect(await fresh.fsPort.existsAsync(AUDIO_URI)).toBe(false);
    expect(await fresh.draftsRepo.getDraftById(USER_ID, DRAFT_ID)).toBeNull();
  });

  it('flags < 0.75 low-confidence, null required fields, and ambiguity_notes in mapParsedEntryToEditorValues', () => {
    const highConfidenceEntry: ParsedEntryDto = {
      entry_index: 0,
      type: 'credit',
      transfer_direction: null,
      amount_inr: '2500.00',
      payment_mode: 'upi_bank',
      category_slug: 'monthly_maintenance',
      description: 'Flat 101 Dec maintenance',
      transaction_date: '2026-12-20',
      flat_number: '101',
      maintenance_months: ['2026-12'],
      confidence: 0.92,
      ambiguity_notes: null,
    };

    const cleanResult = mapParsedEntryToEditorValues({
      entry: highConfidenceEntry,
      categories: CATEGORIES,
      flats: FLATS,
      fallbackDateIst: '2026-12-20',
      clientRequestId: 'req-clean',
    });
    expect(cleanResult.validation.isLowConfidence).toBe(false);
    expect(cleanResult.validation.missingFields).toEqual([]);
    expect(cleanResult.validation.requiresAttention).toBe(false);
    expect(cleanResult.initialValues.categoryId).toBe(CAT_MAINT_ID);
    expect(cleanResult.initialValues.flatId).toBe(FLAT_101_ID);
    expect(cleanResult.initialValues.clientRequestId).toBe('req-clean');

    const ambiguousEntry: ParsedEntryDto = {
      entry_index: 1,
      type: null,
      transfer_direction: null,
      amount_inr: null,
      payment_mode: null,
      category_slug: 'monthly_maintenance',
      description: null,
      transaction_date: null,
      flat_number: null,
      maintenance_months: [],
      confidence: 0.62,
      ambiguity_notes: 'Speaker did not mention amount or flat number clearly.',
    };

    const flaggedResult = mapParsedEntryToEditorValues({
      entry: ambiguousEntry,
      categories: CATEGORIES,
      flats: FLATS,
      fallbackDateIst: '2026-12-20',
    });

    expect(flaggedResult.validation.isLowConfidence).toBe(true);
    expect(flaggedResult.validation.requiresExplicitReviewAck).toBe(true);
    expect(flaggedResult.validation.requiresAttention).toBe(true);
    expect(flaggedResult.validation.missingFields).toEqual(
      expect.arrayContaining([
        'type',
        'amount_inr',
        'payment_mode',
        'flat_number',
        'transaction_date',
      ]),
    );
    expect(flaggedResult.validation.ambiguityNotes).toContain('amount or flat number');
    expect(flaggedResult.initialValues.transactionDate).toBe('2026-12-20');

    // Transfer with null transfer_direction
    const transferMissingDir: ParsedEntryDto = {
      entry_index: 2,
      type: 'transfer',
      transfer_direction: null,
      amount_inr: '5000',
      payment_mode: null,
      category_slug: null,
      description: 'Bank deposit',
      transaction_date: '2026-12-20',
      flat_number: null,
      maintenance_months: [],
      confidence: 0.85,
      ambiguity_notes: null,
    };

    const transferResult = mapParsedEntryToEditorValues({
      entry: transferMissingDir,
      categories: CATEGORIES,
      flats: FLATS,
      fallbackDateIst: '2026-12-20',
    });
    expect(transferResult.validation.missingFields).toEqual(['transfer_direction']);
    expect(transferResult.validation.requiresAttention).toBe(true);
  });

  it('computes accurate JSON diffs in buildConfirmedDiff', () => {
    const parsed: ParsedEntryDto = {
      entry_index: 0,
      type: 'credit',
      transfer_direction: null,
      amount_inr: '2500.00',
      payment_mode: 'upi_bank',
      category_slug: 'monthly_maintenance',
      description: 'Flat 101 Dec maintenance',
      transaction_date: '2026-12-20',
      flat_number: '101',
      maintenance_months: ['2026-12'],
      confidence: 0.9,
      ambiguity_notes: null,
    };

    const unchangedPayload = makeSubmitPayload('req-1');
    expect(buildConfirmedDiff(parsed, unchangedPayload)).toEqual({});

    const editedPayload = makeSubmitPayload('req-1', {
      fields: {
        type: 'credit',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_paise: 500_000,
        category_id: CAT_MAINT_ID,
        description: 'Flat 204 Nov+Dec maintenance',
        transaction_date: '2026-12-19',
        receipt_storage_path: null,
      },
      flatId: FLAT_204_ID,
      flatNumber: '204',
      selectedMonths: ['2026-11', '2026-12'],
    });

    expect(buildConfirmedDiff(parsed, editedPayload)).toEqual({
      payment_mode: { parsed: 'upi_bank', confirmed: 'cash' },
      amount_inr: { parsed: '2500.00', confirmed: '5000.00' },
      description: {
        parsed: 'Flat 101 Dec maintenance',
        confirmed: 'Flat 204 Nov+Dec maintenance',
      },
      transaction_date: { parsed: '2026-12-20', confirmed: '2026-12-19' },
      flat_number: { parsed: '101', confirmed: '204' },
      maintenance_months: { parsed: ['2026-12'], confirmed: ['2026-11', '2026-12'] },
    });
  });

  it('requires explicit review ack for high-confidence entries with null required fields and blocks silent-default bypass', () => {
    // Repro 1: High confidence (>= 0.75) with null type, payment_mode, transaction_date
    const highConfWithNulls: ParsedEntryDto = {
      entry_index: 0,
      type: null,
      transfer_direction: null,
      amount_inr: '800.00',
      payment_mode: null,
      category_slug: 'repairs',
      description: 'Plumber repair',
      transaction_date: null,
      flat_number: null,
      maintenance_months: [],
      confidence: 0.95,
      ambiguity_notes: null,
    };

    const mapped = mapParsedEntryToEditorValues({
      entry: highConfWithNulls,
      categories: CATEGORIES,
      flats: FLATS,
      fallbackDateIst: '2026-12-20',
    });

    expect(mapped.validation.isLowConfidence).toBe(false);
    expect(mapped.validation.missingFields).toEqual(
      expect.arrayContaining(['type', 'payment_mode', 'transaction_date']),
    );
    expect(mapped.validation.requiresExplicitReviewAck).toBe(true);

    const silentDefaultsPayload = makeSubmitPayload('req-null-defaults', {
      fields: {
        type: 'debit',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_paise: 80_000,
        category_id: CAT_REPAIR_ID,
        description: 'Plumber repair',
        transaction_date: '2026-12-20',
        receipt_storage_path: null,
      },
      allocations: [],
      categorySlug: 'repairs',
      flatId: null,
      flatNumber: null,
      selectedMonths: [],
    });

    const diff = buildConfirmedDiff(highConfWithNulls, silentDefaultsPayload);
    expect(Object.keys(diff).length).toBeGreaterThan(0);

    // Must remain blocked until explicitly acknowledged despite non-empty diff
    expect(
      shouldBlockLowConfidenceSubmit({
        validation: mapped.validation,
        hasReviewedLowConfidence: false,
        confirmedDiff: diff,
      }),
    ).toBe(true);

    expect(
      shouldBlockLowConfidenceSubmit({
        validation: mapped.validation,
        hasReviewedLowConfidence: true,
        confirmedDiff: diff,
      }),
    ).toBe(false);
  });

  it('blocks low-confidence entry with description: null from bypassing review via category-name default diff', () => {
    // Repro 2: Low confidence (< 0.75) with description: null -> form defaults description to category name
    const lowConfNullDesc: ParsedEntryDto = {
      entry_index: 0,
      type: 'debit',
      transfer_direction: null,
      amount_inr: '800.00',
      payment_mode: 'cash',
      category_slug: 'repairs',
      description: null,
      transaction_date: '2026-12-20',
      flat_number: null,
      maintenance_months: [],
      confidence: 0.6,
      ambiguity_notes: 'Background noise during recording',
    };

    const mapped = mapParsedEntryToEditorValues({
      entry: lowConfNullDesc,
      categories: CATEGORIES,
      flats: FLATS,
      fallbackDateIst: '2026-12-20',
    });
    expect(mapped.validation.isLowConfidence).toBe(true);
    expect(mapped.validation.requiresExplicitReviewAck).toBe(true);

    const defaultDescPayload = makeSubmitPayload('req-low-conf-null-desc', {
      fields: {
        type: 'debit',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_paise: 80_000,
        category_id: CAT_REPAIR_ID,
        description: 'Repairs & Plumbing',
        transaction_date: '2026-12-20',
        receipt_storage_path: null,
      },
      allocations: [],
      categorySlug: 'repairs',
      flatId: null,
      flatNumber: null,
      selectedMonths: [],
    });

    const diff = buildConfirmedDiff(lowConfNullDesc, defaultDescPayload);
    expect(diff).toEqual({
      description: { parsed: null, confirmed: 'Repairs & Plumbing' },
    });

    // Must STILL block until review checkbox is explicitly checked
    expect(
      shouldBlockLowConfidenceSubmit({
        validation: mapped.validation,
        hasReviewedLowConfidence: false,
        confirmedDiff: diff,
      }),
    ).toBe(true);

    expect(
      shouldBlockLowConfidenceSubmit({
        validation: mapped.validation,
        hasReviewedLowConfidence: true,
        confirmedDiff: diff,
      }),
    ).toBe(false);
  });

  it('resumes a crashed submitting entry at index 0 before pending entry at index 1', async () => {
    const { executor, draftsRepo } = await setupSeededStore();

    // Simulate app crash right after marking Entry 0 as 'submitting'
    await draftsRepo.updateEntryStatus(USER_ID, 'entry-0', 'submitting', {
      transactionId: null,
      errorMessage: null,
    });

    const rebooted = new PendingDraftsRepository(
      InMemorySqliteExecutor.fromSnapshot(executor.exportSnapshot()),
    );
    const resumed = await loadDraftPreviewSession({
      userId: USER_ID,
      draftId: DRAFT_ID,
      draftsRepo: rebooted,
    });

    expect(resumed.activeEntry?.id).toBe('entry-0');
    expect(resumed.activeEntry?.entry_index).toBe(0);
    expect(resumed.activeEntry?.status).toBe('submitting');
    expect(resumed.activeEntryPosition).toBe(1);
  });
});
