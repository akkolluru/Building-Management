import { describe, expect, it, vi } from 'vitest';
import {
  maintenanceGridCacheKey,
  type MobileStoragePort,
  type ReadCacheKey,
  type ReadCacheRecord,
} from '../../src/contracts/index.js';
import {
  formatOfflineTimestampIst,
  MobileReadRepository,
  type SupabaseReadClient,
} from '../../src/data/index.js';
import { formatOfflineBannerMessage } from '../../src/ui/index.js';

const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TX_1 = '11111111-1111-4111-8111-111111111111';
const FLAT_1 = '22222222-2222-4222-8222-222222222222';
const CAT_1 = '33333333-3333-4333-8333-333333333333';

function createInMemoryStorage(): MobileStoragePort {
  const store = new Map<string, ReadCacheRecord<unknown>>();
  const keyFor = (userId: string, key: ReadCacheKey) => `${userId}::${key}`;

  return {
    async getReadCache<T>(userId: string, key: ReadCacheKey) {
      const found = store.get(keyFor(userId, key));
      return (found as ReadCacheRecord<T> | undefined) ?? null;
    },
    async setReadCache<T>(
      userId: string,
      key: ReadCacheKey,
      payload: T,
      updatedAtIso = new Date().toISOString(),
    ) {
      const record: ReadCacheRecord<T> = {
        key,
        user_id: userId,
        payload,
        updated_at_iso: updatedAtIso,
      };
      store.set(keyFor(userId, key), record);
      return record;
    },
    async clearUserDrafts() {},
    async wipeUserData(userId: string) {
      for (const k of [...store.keys()]) {
        if (k.startsWith(`${userId}::`)) {
          store.delete(k);
        }
      }
    },
  };
}

const SAMPLE_BALANCES = {
  cash_paise: 1200000,
  bank_paise: 4800000,
  total_paise: 6000000,
  has_negative_cash: false,
  has_negative_bank: false,
  as_of_date: '2026-12-07',
};

const SAMPLE_LEDGER_PAGE = {
  items: [
    {
      id: TX_1,
      client_request_id: TX_1,
      type: 'credit',
      transfer_direction: null,
      payment_mode: 'cash',
      amount_paise: 350000,
      category_id: CAT_1,
      category_slug: 'monthly_maintenance',
      category_name: 'Monthly Maintenance',
      category_kind: 'credit',
      description: 'Flat 101 maintenance',
      transaction_date: '2026-12-05',
      receipt_storage_path: null,
      ai_parse_log_id: null,
      ai_parse_entry_index: null,
      is_flagged: false,
      flag_note: null,
      flagged_by: null,
      flagged_at: null,
      version: 1,
      created_by: USER_A,
      created_at: '2026-12-05T04:15:00.000Z',
      updated_by: USER_A,
      updated_at: '2026-12-05T04:15:00.000Z',
      allocations: [],
    },
  ],
  next_cursor: {
    transaction_date: '2026-12-05',
    created_at: '2026-12-05T04:15:00.000Z',
    id: TX_1,
  },
  has_more: true,
};

const SAMPLE_MAINTENANCE_GRID = {
  billing_month: '2026-12',
  rows: [
    {
      flat_id: FLAT_1,
      flat_number: '101',
      sort_order: 1,
      resident_name_snapshot: 'Asha Menon',
      is_vacant: true,
      due_paise: 350000,
      net_paid_paise: 0,
      flat_collected_paise: 0,
      flat_pending_paise: 350000,
      is_exempt: false,
      status: 'Pending',
      cumulative_arrears_paise: 350000,
    },
  ],
  total_due_paise: 350000,
  total_collected_paise: 0,
  total_pending_dues_paise: 350000,
  collection_rate_percent: 0,
  total_cumulative_arrears_paise: 350000,
};

const SAMPLE_DISPLAY_NAMES = [{ id: USER_A, full_name: 'Ramesh Sharma', role: 'treasurer' }];

describe('MobileReadRepository', () => {
  it('performs online write-through caching and offline cache hydration with IST HH:MM timestamp', async () => {
    const storage = createInMemoryStorage();
    let online = true;

    const rpcMock = vi.fn(async (fn: string) => {
      if (!online) {
        throw new Error('Network unreachable');
      }
      if (fn === 'get_live_balances') {
        return { data: SAMPLE_BALANCES, error: null };
      }
      if (fn === 'get_ledger_page') {
        return { data: SAMPLE_LEDGER_PAGE, error: null };
      }
      if (fn === 'get_active_user_display_names') {
        return { data: SAMPLE_DISPLAY_NAMES, error: null };
      }
      if (fn === 'get_flat_maintenance_grid') {
        return { data: SAMPLE_MAINTENANCE_GRID, error: null };
      }
      return { data: null, error: { message: `Unexpected RPC ${fn}` } };
    });

    const singleMock = vi.fn(async () => ({
      data: { billing_start_month: '2026-04' },
      error: null,
    }));

    const client: SupabaseReadClient = {
      rpc: rpcMock,
      from: () => ({
        select: () => ({
          eq: () => ({
            single: singleMock,
          }),
        }),
      }),
    };

    // 2026-12-07T04:15:00.000Z === 09:45 IST
    const fixedNow = new Date('2026-12-07T04:15:00.000Z');
    const repo = new MobileReadRepository({
      client,
      storage,
      isOnline: () => online,
      now: () => fixedNow,
    });

    // 1. Online fetches write through to storage
    const liveBalances = await repo.fetchLiveBalances(USER_A);
    expect(liveBalances.fromCache).toBe(false);
    expect(liveBalances.data.total_paise).toBe(6000000);
    expect(liveBalances.cachedAtIso).toBe('2026-12-07T04:15:00.000Z');

    const ledgerFirst = await repo.fetchLedgerPage(USER_A);
    expect(ledgerFirst.fromCache).toBe(false);
    expect(ledgerFirst.data.items).toHaveLength(1);

    const names = await repo.fetchActiveUserDisplayNames(USER_A);
    expect(names.fromCache).toBe(false);
    expect(names.data[0]?.full_name).toBe('Ramesh Sharma');

    const grid = await repo.fetchMaintenanceGrid(USER_A, '2026-12');
    expect(grid.fromCache).toBe(false);
    expect(grid.data.rows[0]?.is_vacant).toBe(true);

    const billingStart = await repo.fetchBillingStartMonth(USER_A);
    expect(billingStart.fromCache).toBe(false);
    expect(billingStart.data).toBe('2026-04');

    // Verify cache key for maintenance grid
    const cachedGridRecord = await storage.getReadCache(
      USER_A,
      maintenanceGridCacheKey('2026-12'),
    );
    expect(cachedGridRecord).not.toBeNull();

    // 2. Switch offline -> hydrates directly from storage with cachedAtIso
    online = false;
    const rpcCountBeforeOffline = rpcMock.mock.calls.length;

    const offlineBalances = await repo.fetchLiveBalances(USER_A);
    expect(offlineBalances.fromCache).toBe(true);
    expect(offlineBalances.data.total_paise).toBe(6000000);
    expect(formatOfflineTimestampIst(offlineBalances.cachedAtIso)).toBe('09:45');
    expect(formatOfflineBannerMessage(offlineBalances.cachedAtIso)).toBe(
      'Offline — showing data from 09:45',
    );

    const offlineLedger = await repo.fetchLedgerPage(USER_A);
    expect(offlineLedger.fromCache).toBe(true);
    expect(offlineLedger.data.items).toHaveLength(1);

    const offlineGrid = await repo.fetchMaintenanceGrid(USER_A, '2026-12');
    expect(offlineGrid.fromCache).toBe(true);
    expect(offlineGrid.data.billing_month).toBe('2026-12');

    const offlineBillingStart = await repo.fetchBillingStartMonth(USER_A);
    expect(offlineBillingStart.fromCache).toBe(true);
    expect(offlineBillingStart.data).toBe('2026-04');

    // No network calls made while offline
    expect(rpcMock.mock.calls.length).toBe(rpcCountBeforeOffline);

    // 3. Cache is scoped by userId (User B does not see User A's cached data)
    await expect(repo.fetchLiveBalances(USER_B)).rejects.toThrow(/Offline and no cached data/);
  });

  it('falls back to cached data when online network request fails', async () => {
    const storage = createInMemoryStorage();
    await storage.setReadCache(
      USER_A,
      'live_balances',
      SAMPLE_BALANCES,
      '2026-12-07T06:00:00.000Z',
    );

    const client: SupabaseReadClient = {
      rpc: vi.fn(async () => ({ data: null, error: { message: 'Gateway timeout' } })),
      from: () => ({
        select: () => ({
          eq: () => ({
            single: vi.fn(async () => ({ data: null, error: { message: 'Gateway timeout' } })),
          }),
        }),
      }),
    };

    const repo = new MobileReadRepository({
      client,
      storage,
      isOnline: () => true,
    });

    const result = await repo.fetchLiveBalances(USER_A);
    expect(result.fromCache).toBe(true);
    expect(result.data.total_paise).toBe(6000000);
    expect(formatOfflineTimestampIst(result.cachedAtIso)).toBe('11:30');
  });

  it('rejects paginated ledger requests when offline and strips include_deleted from filters', async () => {
    const storage = createInMemoryStorage();
    let online = true;
    const rpcMock = vi.fn(async () => ({ data: SAMPLE_LEDGER_PAGE, error: null }));

    const client: SupabaseReadClient = {
      rpc: rpcMock,
      from: () => ({
        select: () => ({
          eq: () => ({
            single: vi.fn(async () => ({ data: null, error: null })),
          }),
        }),
      }),
    };

    const repo = new MobileReadRepository({
      client,
      storage,
      isOnline: () => online,
    });

    // Unsafe cast attempting to pass include_deleted should be stripped
    await repo.fetchLedgerPage(USER_A, {
      filters: {
        type: 'credit',
        include_deleted: true,
      } as unknown as { type: 'credit' },
    });

    expect(rpcMock).toHaveBeenCalledWith('get_ledger_page', {
      p_filters: { type: 'credit' },
      p_cursor: null,
      p_limit: 25,
    });

    // Paginated page while offline throws clearly
    online = false;
    await expect(
      repo.fetchLedgerPage(USER_A, {
        cursor: SAMPLE_LEDGER_PAGE.next_cursor,
      }),
    ).rejects.toThrow(/Cannot load older or filtered ledger entries while offline/);
  });
});
