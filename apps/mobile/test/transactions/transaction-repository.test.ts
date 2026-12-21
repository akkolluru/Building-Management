import type { AppSettingsRow, CategoryRow, FlatOpenDueDto, FlatRow } from '@repo/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  InMemoryFileSystemPort,
  InMemorySqliteExecutor,
  MobileStorageService,
} from '../../src/storage/index.js';
import { DEACTIVATED_CATEGORY_WARNING_LABEL } from '../../src/transactions/guardrails.js';
import {
  resolveOfflineManualDraftForOnlineConfirmation,
  type SupabaseTransactionClient,
  TransactionRepository,
} from '../../src/transactions/transaction-repository.js';

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FLAT_101_ID = '11111111-1111-4111-8111-111111111111';
const CAT_MAINT_ID = '22222222-2222-4222-8222-222222222222';
const CAT_REPAIR_ID = '33333333-3333-4333-8333-333333333333';
const CLIENT_REQ_ID = '44444444-4444-4444-8444-444444444444';
const TX_ID = '55555555-5555-4555-8555-555555555555';

const SAMPLE_CATEGORIES: CategoryRow[] = [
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
];

const SAMPLE_FLATS: FlatRow[] = [
  {
    id: FLAT_101_ID,
    flat_number: '101',
    resident_name: 'Ramesh Sharma',
    is_vacant: false,
    fee_override_paise: null,
    sort_order: 1,
    updated_at: '2026-12-01T00:00:00.000Z',
  },
];

const SAMPLE_SETTINGS: AppSettingsRow = {
  id: 1,
  opening_cash_paise: 1000000,
  opening_bank_paise: 5000000,
  opening_balance_date: '2026-04-01',
  default_monthly_fee_paise: 250000,
  billing_start_month: '2026-04',
  high_amount_warning_paise: 2500000,
  updated_at: '2026-12-01T00:00:00.000Z',
};

const SAMPLE_OPEN_DUES: FlatOpenDueDto[] = [
  {
    flat_id: FLAT_101_ID,
    billing_month: '2026-11',
    due_paise: 250000,
    net_paid_paise: 0,
    pending_paise: 250000,
    is_vacant: false,
    is_exempt: false,
  },
  {
    flat_id: FLAT_101_ID,
    billing_month: '2026-12',
    due_paise: 250000,
    net_paid_paise: 0,
    pending_paise: 250000,
    is_vacant: false,
    is_exempt: false,
  },
];

function createMockClient(overrides?: {
  rpcImpl?: (
    fn: string,
    args?: Record<string, unknown>,
  ) => Promise<{ data: unknown; error: { message: string } | null }>;
  categories?: CategoryRow[];
  flats?: FlatRow[];
  settings?: AppSettingsRow;
}): {
  client: SupabaseTransactionClient;
  rpcSpy: ReturnType<typeof vi.fn>;
} {
  const rpcSpy = vi.fn(async (fn: string, args?: Record<string, unknown>) => {
    if (overrides?.rpcImpl) {
      return overrides.rpcImpl(fn, args);
    }
    if (fn === 'get_flat_open_dues') {
      return { data: SAMPLE_OPEN_DUES, error: null };
    }
    if (fn === 'get_ledger_page') {
      return { data: { items: [], next_cursor: null, has_more: false }, error: null };
    }
    if (fn === 'create_transaction') {
      return {
        data: {
          id: TX_ID,
          version: 1,
          is_duplicate: false,
          is_deleted: false,
        },
        error: null,
      };
    }
    return { data: null, error: { message: `Unexpected RPC ${fn}` } };
  });

  const client: SupabaseTransactionClient = {
    rpc: rpcSpy,
    from(table: 'categories' | 'flats' | 'app_settings') {
      if (table === 'categories') {
        return {
          select: () => ({
            order: async () => ({ data: overrides?.categories ?? SAMPLE_CATEGORIES, error: null }),
          }),
        };
      }
      if (table === 'flats') {
        return {
          select: () => ({
            order: async () => ({ data: overrides?.flats ?? SAMPLE_FLATS, error: null }),
          }),
        };
      }
      return {
        select: () => ({
          eq: () => ({
            single: async () => ({ data: overrides?.settings ?? SAMPLE_SETTINGS, error: null }),
          }),
        }),
      };
    },
  } as unknown as SupabaseTransactionClient;

  return { client, rpcSpy };
}

async function createStorage(): Promise<MobileStorageService> {
  const executor = new InMemorySqliteExecutor();
  const storage = new MobileStorageService({
    executor,
    fileSystem: new InMemoryFileSystemPort(),
  });
  await storage.initialize();
  return storage;
}

describe('TransactionRepository', () => {
  it('write-through caches categories, flats, and app_settings and serves them offline', async () => {
    const storage = await createStorage();
    let online = true;
    const { client } = createMockClient();

    const repo = new TransactionRepository({
      client,
      storage,
      drafts: storage.drafts,
      isOnline: () => online,
      now: () => new Date('2026-12-20T09:00:00.000Z'),
    });

    const onlineRef = await repo.fetchReferenceData(USER_ID);
    expect(onlineRef.fromCache).toBe(false);
    expect(onlineRef.categories).toHaveLength(2);
    expect(onlineRef.flats).toHaveLength(1);
    expect(onlineRef.appSettings.high_amount_warning_paise).toBe(2500000);

    online = false;
    const offlineRef = await repo.fetchReferenceData(USER_ID);
    expect(offlineRef.fromCache).toBe(true);
    expect(offlineRef.categories).toHaveLength(2);
    expect(offlineRef.flats[0]?.flat_number).toBe('101');
  });

  it('checks 24h near-duplicate online via get_ledger_page and falls back to SQLite ledger_recent when offline', async () => {
    const storage = await createStorage();
    const recentItem = {
      id: TX_ID,
      client_request_id: CLIENT_REQ_ID,
      type: 'debit' as const,
      transfer_direction: null,
      payment_mode: 'cash' as const,
      amount_paise: 120000,
      category_id: CAT_REPAIR_ID,
      category_slug: 'repairs',
      category_name: 'Repairs & Plumbing',
      category_kind: 'debit' as const,
      description: 'Pipe repair',
      transaction_date: '2026-12-20',
      receipt_storage_path: null,
      ai_parse_log_id: null,
      ai_parse_entry_index: null,
      is_flagged: false,
      flag_note: null,
      flagged_by: null,
      flagged_at: null,
      deleted_at: null,
      version: 1,
      created_by: USER_ID,
      created_at: '2026-12-20T06:00:00.000Z',
      updated_by: USER_ID,
      updated_at: '2026-12-20T06:00:00.000Z',
      allocations: [],
    };

    await storage.setReadCache(
      USER_ID,
      'ledger_recent',
      { items: [recentItem], next_cursor: null, has_more: false },
      '2026-12-20T06:05:00.000Z',
    );

    let online = true;
    const { client, rpcSpy } = createMockClient({
      rpcImpl: async (fn) => {
        if (fn === 'get_ledger_page') {
          return { data: { items: [recentItem], next_cursor: null, has_more: false }, error: null };
        }
        return { data: null, error: null };
      },
    });

    const repo = new TransactionRepository({
      client,
      storage,
      drafts: storage.drafts,
      isOnline: () => online,
      now: () => new Date('2026-12-20T12:00:00.000Z'),
    });

    const onlineCheck = await repo.checkNearDuplicate24h(USER_ID, {
      amount_paise: 120000,
      type: 'debit',
      payment_mode: 'cash',
      transaction_date: '2026-12-20',
    });
    expect(onlineCheck.isDuplicate).toBe(true);
    expect(rpcSpy).toHaveBeenCalledWith('get_ledger_page', {
      p_filters: { date_from: '2026-12-20', date_to: '2026-12-20' },
      p_cursor: null,
      p_limit: 50,
    });

    online = false;
    const offlineCheck = await repo.checkNearDuplicate24h(USER_ID, {
      amount_paise: 120000,
      type: 'debit',
      payment_mode: 'cash',
      transaction_date: '2026-12-20',
    });
    expect(offlineCheck.isDuplicate).toBe(true);
    expect(offlineCheck.match?.id).toBe(TX_ID);
  });

  it('submits create_transaction with exact RPC parameters and preserves idempotency replay flag', async () => {
    const storage = await createStorage();
    let calls = 0;
    const { client, rpcSpy } = createMockClient({
      rpcImpl: async (fn) => {
        if (fn === 'create_transaction') {
          calls += 1;
          return {
            data: {
              id: TX_ID,
              version: 1,
              is_duplicate: calls > 1,
              is_deleted: false,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      },
    });

    const repo = new TransactionRepository({
      client,
      storage,
      drafts: storage.drafts,
    });

    const payload = {
      clientRequestId: CLIENT_REQ_ID,
      fields: {
        type: 'debit' as const,
        transfer_direction: null,
        payment_mode: 'cash' as const,
        amount_paise: 85000,
        category_id: CAT_REPAIR_ID,
        description: 'Gate hinge weld',
        transaction_date: '2026-12-20',
        receipt_storage_path: null,
      },
      allocations: [],
    };

    const first = await repo.createTransaction(payload);
    const replay = await repo.createTransaction(payload);

    expect(first.is_duplicate).toBe(false);
    expect(replay.is_duplicate).toBe(true);
    expect(replay.id).toBe(TX_ID);
    expect(rpcSpy).toHaveBeenCalledWith('create_transaction', {
      p_client_request_id: CLIENT_REQ_ID,
      p_fields: payload.fields,
      p_allocations: [],
      p_ai_parse_log_id: null,
      p_ai_entry_index: null,
      p_confirmed_diff: null,
    });
  });

  it('queues offline Monthly Maintenance draft as parsed_ready and resolves live FIFO allocations online', async () => {
    const storage = await createStorage();
    let online = false;
    const { client } = createMockClient();

    const repo = new TransactionRepository({
      client,
      storage,
      drafts: storage.drafts,
      isOnline: () => online,
      now: () => new Date('2026-12-20T10:00:00.000Z'),
    });

    const queued = await repo.queueOfflineManualEntry({
      userId: USER_ID,
      clientRequestId: CLIENT_REQ_ID,
      referenceDateIst: '2026-12-20',
      type: 'credit',
      transferDirection: null,
      paymentMode: 'upi_bank',
      amountPaise: 500000,
      categoryId: CAT_MAINT_ID,
      categorySlug: 'monthly_maintenance',
      description: 'Flat 101 Nov+Dec maintenance',
      transactionDate: '2026-12-20',
      flatId: FLAT_101_ID,
      flatNumber: '101',
    });

    expect(queued.draft.status).toBe('parsed_ready');
    expect(queued.entry.status).toBe('pending');
    expect(queued.entry.client_request_id).toBe(CLIENT_REQ_ID);

    // Verify persisted in SQLite
    const savedDrafts = await storage.drafts.listDraftsByUser(USER_ID);
    expect(savedDrafts).toHaveLength(1);
    const savedEntries = await storage.drafts.listEntriesByDraft(USER_ID, queued.draft.id);
    expect(savedEntries).toHaveLength(1);

    // Go online and resolve live FIFO allocations
    online = true;
    const resolved = await repo.resolveOfflineDraftForConfirmation(
      USER_ID,
      savedEntries[0]!,
      '2026-12',
    );
    expect(resolved.readyToSubmit).toBe(true);
    expect(resolved.requiresCategoryReselection).toBe(false);
    expect(resolved.allocations).toEqual([
      { flat_id: FLAT_101_ID, billing_month: '2026-11', amount_paise: 250000 },
      { flat_id: FLAT_101_ID, billing_month: '2026-12', amount_paise: 250000 },
    ]);
  });

  it('flags a category deactivated while offline with amber "Tap to choose" warning', async () => {
    const storage = await createStorage();
    const { client } = createMockClient();

    const repo = new TransactionRepository({
      client,
      storage,
      drafts: storage.drafts,
      isOnline: () => false,
    });

    const queued = await repo.queueOfflineManualEntry({
      userId: USER_ID,
      clientRequestId: CLIENT_REQ_ID,
      referenceDateIst: '2026-12-20',
      type: 'debit',
      transferDirection: null,
      paymentMode: 'cash',
      amountPaise: 45000,
      categoryId: CAT_REPAIR_ID,
      categorySlug: 'repairs',
      description: 'Plumber visit',
      transactionDate: '2026-12-20',
      flatId: null,
      flatNumber: null,
    });

    const liveCategoriesWithDeactivated: CategoryRow[] = SAMPLE_CATEGORIES.map((c) =>
      c.id === CAT_REPAIR_ID ? { ...c, is_active: false } : c,
    );

    const resolved = await resolveOfflineManualDraftForOnlineConfirmation({
      entry: queued.entry,
      categories: liveCategoriesWithDeactivated,
      flats: SAMPLE_FLATS,
      currentIstMonth: '2026-12',
      fetchFlatOpenDues: async () => [],
    });

    expect(resolved.readyToSubmit).toBe(false);
    expect(resolved.requiresCategoryReselection).toBe(true);
    expect(resolved.deactivatedCategoryWarning).toBe(DEACTIVATED_CATEGORY_WARNING_LABEL);
  });
});
