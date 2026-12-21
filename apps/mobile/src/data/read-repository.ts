import {
  type ActiveUserDisplayNameDto,
  assertValidYearMonth,
  type FlatMaintenanceGridDto,
  type LedgerCursor,
  type LiveBalancesDto,
} from '@repo/shared';
import {
  maintenanceGridCacheKey,
  type MobileStoragePort,
  type ReadCacheKey,
} from '../contracts/index.js';
import {
  type LedgerPageDto,
  type MemberLedgerFilter,
  parseActiveUserDisplayNames,
  parseAppSettingsBillingStart,
  parseFlatMaintenanceGrid,
  parseLedgerPage,
  parseLiveBalances,
} from './rpc-parsers.js';

export interface SupabaseQueryResult<T = unknown> {
  data: T | null;
  error: { message: string } | null;
}

export interface SupabaseSettingsQuery {
  select(columns: string): {
    eq(
      column: string,
      value: number,
    ): {
      single(): PromiseLike<SupabaseQueryResult>;
    };
  };
}

export interface SupabaseReadClient {
  rpc(fn: string, args?: Record<string, unknown>): PromiseLike<SupabaseQueryResult>;
  from(table: 'app_settings'): SupabaseSettingsQuery;
}

export interface ReadResult<T> {
  data: T;
  fromCache: boolean;
  cachedAtIso: string | null;
}

export interface FetchLedgerPageOptions {
  cursor?: LedgerCursor | null | undefined;
  limit?: number | undefined;
  filters?: MemberLedgerFilter | undefined;
}

export interface MobileReadRepositoryOptions {
  client: SupabaseReadClient;
  storage: MobileStoragePort;
  isOnline?: (() => boolean | Promise<boolean>) | undefined;
  now?: (() => Date) | undefined;
}

const DEFAULT_LEDGER_PAGE_LIMIT = 25;

function sanitizeReadOnlyLedgerFilters(
  filters: MemberLedgerFilter | undefined,
): Record<string, unknown> {
  if (!filters) {
    return {};
  }
  const clean: Record<string, unknown> = {};
  if (filters.date_from !== undefined) clean.date_from = filters.date_from;
  if (filters.date_to !== undefined) clean.date_to = filters.date_to;
  if (filters.month !== undefined) clean.month = filters.month;
  if (filters.type !== undefined) clean.type = filters.type;
  if (filters.payment_mode !== undefined) clean.payment_mode = filters.payment_mode;
  if (filters.category_id !== undefined) clean.category_id = filters.category_id;
  if (filters.flat_id !== undefined) clean.flat_id = filters.flat_id;
  if (filters.search !== undefined && filters.search.trim().length > 0) {
    clean.search = filters.search.trim();
  }
  if (filters.is_flagged === true) {
    clean.is_flagged = true;
  }
  return clean;
}

function isFirstUnfilteredLedgerPage(
  cursor: LedgerCursor | null | undefined,
  sanitizedFilters: Record<string, unknown>,
): boolean {
  return (cursor === undefined || cursor === null) && Object.keys(sanitizedFilters).length === 0;
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  return 'Unable to reach the server.';
}

/**
 * Online-first, write-through offline-cached read repository for mobile read-only screens.
 * Uses injected `SupabaseReadClient` and `MobileStoragePort` (SQLite in production, in-memory in tests).
 */
export class MobileReadRepository {
  private readonly client: SupabaseReadClient;
  private readonly storage: MobileStoragePort;
  private readonly isOnlineCheck: () => boolean | Promise<boolean>;
  private readonly now: () => Date;

  constructor(options: MobileReadRepositoryOptions) {
    this.client = options.client;
    this.storage = options.storage;
    this.isOnlineCheck = options.isOnline ?? (() => true);
    this.now = options.now ?? (() => new Date());
  }

  private async fetchWithCache<T>(
    userId: string,
    cacheKey: ReadCacheKey,
    remoteFetch: () => Promise<T>,
    parseCached: (raw: unknown) => T,
  ): Promise<ReadResult<T>> {
    const online = await this.isOnlineCheck();

    if (online) {
      try {
        const freshData = await remoteFetch();
        const updatedAtIso = this.now().toISOString();
        await this.storage.setReadCache(userId, cacheKey, freshData, updatedAtIso);
        return {
          data: freshData,
          fromCache: false,
          cachedAtIso: updatedAtIso,
        };
      } catch (remoteError) {
        const cached = await this.readValidatedCache(userId, cacheKey, parseCached);
        if (cached !== null) {
          return cached;
        }
        throw new Error(formatErrorMessage(remoteError), { cause: remoteError });
      }
    }

    const cached = await this.readValidatedCache(userId, cacheKey, parseCached);
    if (cached !== null) {
      return cached;
    }

    throw new Error('Offline and no cached data is available yet.');
  }

  private async readValidatedCache<T>(
    userId: string,
    cacheKey: ReadCacheKey,
    parseCached: (raw: unknown) => T,
  ): Promise<ReadResult<T> | null> {
    const record = await this.storage.getReadCache<unknown>(userId, cacheKey);
    if (record === null) {
      return null;
    }
    try {
      const validated = parseCached(record.payload);
      return {
        data: validated,
        fromCache: true,
        cachedAtIso: record.updated_at_iso,
      };
    } catch {
      return null;
    }
  }

  async fetchLiveBalances(userId: string): Promise<ReadResult<LiveBalancesDto>> {
    return this.fetchWithCache(
      userId,
      'live_balances',
      async () => {
        const { data, error } = await this.client.rpc('get_live_balances');
        if (error) {
          throw new Error(error.message);
        }
        return parseLiveBalances(data);
      },
      parseLiveBalances,
    );
  }

  async fetchLedgerPage(
    userId: string,
    options?: FetchLedgerPageOptions,
  ): Promise<ReadResult<LedgerPageDto>> {
    const cursor = options?.cursor ?? null;
    const limit = options?.limit ?? DEFAULT_LEDGER_PAGE_LIMIT;
    const sanitizedFilters = sanitizeReadOnlyLedgerFilters(options?.filters);

    const remoteFetch = async (): Promise<LedgerPageDto> => {
      const { data, error } = await this.client.rpc('get_ledger_page', {
        p_filters: sanitizedFilters,
        p_cursor: cursor,
        p_limit: limit,
      });
      if (error) {
        throw new Error(error.message);
      }
      return parseLedgerPage(data);
    };

    if (isFirstUnfilteredLedgerPage(cursor, sanitizedFilters)) {
      return this.fetchWithCache(userId, 'ledger_recent', remoteFetch, parseLedgerPage);
    }

    const online = await this.isOnlineCheck();
    if (!online) {
      throw new Error('Cannot load older or filtered ledger entries while offline.');
    }

    const freshData = await remoteFetch();
    return {
      data: freshData,
      fromCache: false,
      cachedAtIso: null,
    };
  }

  async fetchActiveUserDisplayNames(
    userId: string,
  ): Promise<ReadResult<ActiveUserDisplayNameDto[]>> {
    return this.fetchWithCache(
      userId,
      'display_names',
      async () => {
        const { data, error } = await this.client.rpc('get_active_user_display_names');
        if (error) {
          throw new Error(error.message);
        }
        return parseActiveUserDisplayNames(data);
      },
      parseActiveUserDisplayNames,
    );
  }

  async fetchMaintenanceGrid(
    userId: string,
    billingMonth: string,
  ): Promise<ReadResult<FlatMaintenanceGridDto>> {
    assertValidYearMonth(billingMonth, 'billingMonth');
    const cacheKey = maintenanceGridCacheKey(billingMonth);

    return this.fetchWithCache(
      userId,
      cacheKey,
      async () => {
        const { data, error } = await this.client.rpc('get_flat_maintenance_grid', {
          p_month: billingMonth,
        });
        if (error) {
          throw new Error(error.message);
        }
        return parseFlatMaintenanceGrid(data);
      },
      parseFlatMaintenanceGrid,
    );
  }

  async fetchBillingStartMonth(userId: string): Promise<ReadResult<string>> {
    const result = await this.fetchWithCache(
      userId,
      'app_settings',
      async () => {
        const { data, error } = await this.client
          .from('app_settings')
          .select('billing_start_month')
          .eq('id', 1)
          .single();
        if (error) {
          throw new Error(error.message);
        }
        return parseAppSettingsBillingStart(data);
      },
      parseAppSettingsBillingStart,
    );

    return {
      data: result.data.billing_start_month,
      fromCache: result.fromCache,
      cachedAtIso: result.cachedAtIso,
    };
  }
}
