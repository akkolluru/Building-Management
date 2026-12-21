import {
  type AppSettingsRow,
  type CategoryRow,
  type CreateTransactionReplayResultDto,
  type FlatOpenDueDto,
  type FlatRow,
  type MaintenanceAllocationInput,
  paiseToDecimalString,
  type ParsedEntryDto,
  type PaymentMode,
  SYSTEM_CATEGORY_SLUGS,
  type TransactionType,
  type TransferDirection,
} from '@repo/shared';
import type {
  MobileStoragePort,
  PendingDraftRecord,
  ReadCacheKey,
} from '../contracts/index.js';
import type { ReadResult, SupabaseQueryResult } from '../data/read-repository.js';
import { parseLedgerPage } from '../data/rpc-parsers.js';
import type {
  PendingDraftsRepository,
  StoredPendingDraftEntry,
} from '../storage/repositories.js';
import {
  computeMaintenanceAllocationPreview,
  type CreateTransactionFieldsPayload,
  DEACTIVATED_CATEGORY_WARNING_LABEL,
  findNearDuplicateTransaction,
  isCategoryDeactivated,
  type MaintenanceAllocationPreviewResult,
  type NearDuplicateCandidate,
  type NearDuplicateGuardrailResult,
} from './guardrails.js';
import {
  type OfflineManualDraftPayload,
  parseAppSettings,
  parseCategories,
  parseCreateTransactionResult,
  parseFlatOpenDues,
  parseFlats,
  parseOfflineManualDraftPayload,
} from './parsers.js';

export interface SupabaseListQuery {
  select(columns: string): {
    order(
      column: string,
      options?: { ascending?: boolean },
    ): PromiseLike<SupabaseQueryResult>;
  };
}

export interface SupabaseSingleSettingsQuery {
  select(columns: string): {
    eq(
      column: string,
      value: number,
    ): {
      single(): PromiseLike<SupabaseQueryResult>;
    };
  };
}

export interface SupabaseTransactionClient {
  rpc(fn: string, args?: Record<string, unknown>): PromiseLike<SupabaseQueryResult>;
  from(table: 'categories'): SupabaseListQuery;
  from(table: 'flats'): SupabaseListQuery;
  from(table: 'app_settings'): SupabaseSingleSettingsQuery;
}

export interface TransactionRepositoryOptions {
  client: SupabaseTransactionClient;
  storage: MobileStoragePort;
  drafts?: PendingDraftsRepository | undefined;
  isOnline?: (() => boolean | Promise<boolean>) | undefined;
  now?: (() => Date) | undefined;
  generateUuid?: (() => string) | undefined;
}

export interface TransactionReferenceData {
  categories: CategoryRow[];
  flats: FlatRow[];
  appSettings: AppSettingsRow;
  fromCache: boolean;
  cachedAtIso: string | null;
}

export interface CreateTransactionRpcInput {
  clientRequestId: string;
  fields: CreateTransactionFieldsPayload;
  allocations?: readonly MaintenanceAllocationInput[] | undefined;
  aiParseLogId?: string | null | undefined;
  aiEntryIndex?: number | null | undefined;
  confirmedDiff?: Record<string, unknown> | null | undefined;
}

export interface QueueOfflineManualEntryInput {
  userId: string;
  clientRequestId: string;
  referenceDateIst: string;
  type: TransactionType;
  transferDirection: TransferDirection | null;
  paymentMode: PaymentMode | null;
  amountPaise: number;
  categoryId: string | null;
  categorySlug: string | null;
  description: string;
  transactionDate: string;
  flatId: string | null;
  flatNumber: string | null;
  spokenMonths?: readonly string[] | undefined;
  receiptStoragePath?: string | null | undefined;
  localReceiptUri?: string | null | undefined;
}

export interface QueuedOfflineManualDraftResult {
  draft: PendingDraftRecord;
  entry: StoredPendingDraftEntry;
}

export interface ResolveOfflineManualDraftInput {
  entry: StoredPendingDraftEntry;
  categories: readonly CategoryRow[];
  flats: readonly FlatRow[];
  currentIstMonth: string;
  fetchFlatOpenDues: (flatId: string) => Promise<FlatOpenDueDto[]>;
}

export interface ResolvedOfflineManualDraftResult {
  payload: OfflineManualDraftPayload;
  readyToSubmit: boolean;
  allocations: MaintenanceAllocationInput[];
  allocationPreview: MaintenanceAllocationPreviewResult | null;
  requiresCategoryReselection: boolean;
  deactivatedCategoryWarning: string | null;
  blockingError: string | null;
}

/** Generates a standard RFC 4122 UUID v4 string. */
export function generateClientRequestId(): string {
  const cryptoObj = globalThis.crypto as { randomUUID?: () => string } | undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  const template = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx';
  return template.replace(/[xy]/g, (char) => {
    const rand = Math.floor(Math.random() * 16);
    const value = char === 'x' ? rand : (rand & 0x3) | 0x8;
    return value.toString(16);
  });
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  return 'Unable to reach the server.';
}

/**
 * Resolves a queued offline Manual Form draft when connectivity returns:
 * - Flags any category deactivated (`is_active === false`) while offline with amber `"Tap to choose"`
 * - For `Monthly Maintenance`, fetches live `get_flat_open_dues(flat_id)` online and computes
 *   FIFO allocations via `splitMaintenanceAllocations` (handling 12-month horizon overflow).
 */
export async function resolveOfflineManualDraftForOnlineConfirmation(
  input: ResolveOfflineManualDraftInput,
): Promise<ResolvedOfflineManualDraftResult> {
  const payload = parseOfflineManualDraftPayload(input.entry.edited_payload);

  const requiresCategoryReselection =
    payload.type !== 'transfer' && isCategoryDeactivated(payload.category_id, input.categories);
  const deactivatedCategoryWarning = requiresCategoryReselection
    ? DEACTIVATED_CATEGORY_WARNING_LABEL
    : null;

  const isMonthlyMaintenance =
    payload.type === 'credit' &&
    payload.category_slug === SYSTEM_CATEGORY_SLUGS.MONTHLY_MAINTENANCE;

  if (!isMonthlyMaintenance) {
    return {
      payload,
      readyToSubmit: !requiresCategoryReselection,
      allocations: [],
      allocationPreview: null,
      requiresCategoryReselection,
      deactivatedCategoryWarning,
      blockingError: requiresCategoryReselection
        ? `Category was deactivated while offline. ${DEACTIVATED_CATEGORY_WARNING_LABEL}.`
        : null,
    };
  }

  if (!payload.flat_id) {
    return {
      payload,
      readyToSubmit: false,
      allocations: [],
      allocationPreview: null,
      requiresCategoryReselection,
      deactivatedCategoryWarning,
      blockingError: 'Please choose a flat for Monthly Maintenance.',
    };
  }

  const openDues = await input.fetchFlatOpenDues(payload.flat_id);
  const flat = input.flats.find((f) => f.id === payload.flat_id);
  const flatNumber = flat?.flat_number ?? payload.flat_id.slice(0, 8);

  const allocationPreview = computeMaintenanceAllocationPreview({
    flatNumber,
    amountPaise: payload.amount_paise,
    openDues,
    currentIstMonth: input.currentIstMonth,
    selectedMonths: payload.spoken_months,
  });

  if (!allocationPreview.ok) {
    return {
      payload,
      readyToSubmit: false,
      allocations: [],
      allocationPreview,
      requiresCategoryReselection,
      deactivatedCategoryWarning,
      blockingError: allocationPreview.errorMessage,
    };
  }

  return {
    payload,
    readyToSubmit: !requiresCategoryReselection,
    allocations: allocationPreview.allocations,
    allocationPreview,
    requiresCategoryReselection,
    deactivatedCategoryWarning,
    blockingError: requiresCategoryReselection
      ? `Category was deactivated while offline. ${DEACTIVATED_CATEGORY_WARNING_LABEL}.`
      : null,
  };
}

/**
 * Transaction data, RPC, guardrail-lookup, and offline Manual Form queueing repository.
 */
export class TransactionRepository {
  private readonly client: SupabaseTransactionClient;
  private readonly storage: MobileStoragePort;
  private readonly drafts: PendingDraftsRepository | null;
  private readonly isOnlineCheck: () => boolean | Promise<boolean>;
  private readonly now: () => Date;
  private readonly generateUuid: () => string;

  constructor(options: TransactionRepositoryOptions) {
    this.client = options.client;
    this.storage = options.storage;
    this.drafts = options.drafts ?? null;
    this.isOnlineCheck = options.isOnline ?? (() => true);
    this.now = options.now ?? (() => new Date());
    this.generateUuid = options.generateUuid ?? generateClientRequestId;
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

    throw new Error(`Offline and no cached ${cacheKey} data is available yet.`);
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

  async fetchCategories(userId: string): Promise<ReadResult<CategoryRow[]>> {
    return this.fetchWithCache(
      userId,
      'categories',
      async () => {
        const { data, error } = await this.client
          .from('categories')
          .select('id, slug, name, kind, is_system, is_active, sort_order')
          .order('sort_order', { ascending: true });
        if (error) {
          throw new Error(error.message);
        }
        return parseCategories(data);
      },
      parseCategories,
    );
  }

  async fetchFlats(userId: string): Promise<ReadResult<FlatRow[]>> {
    return this.fetchWithCache(
      userId,
      'flats',
      async () => {
        const { data, error } = await this.client
          .from('flats')
          .select('id, flat_number, resident_name, is_vacant, fee_override_paise, sort_order, updated_at')
          .order('sort_order', { ascending: true });
        if (error) {
          throw new Error(error.message);
        }
        return parseFlats(data);
      },
      parseFlats,
    );
  }

  async fetchAppSettings(userId: string): Promise<ReadResult<AppSettingsRow>> {
    return this.fetchWithCache(
      userId,
      'app_settings',
      async () => {
        const { data, error } = await this.client
          .from('app_settings')
          .select(
            'id, opening_cash_paise, opening_bank_paise, opening_balance_date, default_monthly_fee_paise, billing_start_month, high_amount_warning_paise, updated_at',
          )
          .eq('id', 1)
          .single();
        if (error) {
          throw new Error(error.message);
        }
        return parseAppSettings(data);
      },
      parseAppSettings,
    );
  }

  async fetchReferenceData(userId: string): Promise<TransactionReferenceData> {
    const [categoriesRes, flatsRes, settingsRes] = await Promise.all([
      this.fetchCategories(userId),
      this.fetchFlats(userId),
      this.fetchAppSettings(userId),
    ]);

    const fromCache = categoriesRes.fromCache || flatsRes.fromCache || settingsRes.fromCache;
    const cachedAtIso =
      settingsRes.cachedAtIso ?? categoriesRes.cachedAtIso ?? flatsRes.cachedAtIso;

    return {
      categories: categoriesRes.data,
      flats: flatsRes.data,
      appSettings: settingsRes.data,
      fromCache,
      cachedAtIso,
    };
  }

  async fetchFlatOpenDues(flatId: string): Promise<FlatOpenDueDto[]> {
    const online = await this.isOnlineCheck();
    if (!online) {
      throw new Error('Live maintenance dues cannot be loaded while offline.');
    }

    const { data, error } = await this.client.rpc('get_flat_open_dues', {
      p_flat_id: flatId,
    });
    if (error) {
      throw new Error(error.message);
    }
    return parseFlatOpenDues(data);
  }

  /**
   * Checks for a 24h near-duplicate active transaction with identical
   * `(amount_paise, type, payment_mode, transaction_date)`.
   * Online: queries `get_ledger_page` for `transaction_date`.
   * Offline (or RPC error): falls back to SQLite `read_cache` key `'ledger_recent'`.
   */
  async checkNearDuplicate24h(
    userId: string,
    candidate: NearDuplicateCandidate,
  ): Promise<NearDuplicateGuardrailResult> {
    const nowIso = this.now().toISOString();
    const online = await this.isOnlineCheck();

    if (online) {
      try {
        const { data, error } = await this.client.rpc('get_ledger_page', {
          p_filters: {
            date_from: candidate.transaction_date,
            date_to: candidate.transaction_date,
          },
          p_cursor: null,
          p_limit: 50,
        });
        if (error) {
          throw new Error(error.message);
        }
        const page = parseLedgerPage(data);
        return findNearDuplicateTransaction(candidate, page.items, nowIso);
      } catch {
        // Fall through to SQLite ledger_recent cache fallback
      }
    }

    const cachedPage = await this.readValidatedCache(userId, 'ledger_recent', parseLedgerPage);
    if (cachedPage === null) {
      return { isDuplicate: false, match: null, message: null };
    }

    return findNearDuplicateTransaction(candidate, cachedPage.data.items, nowIso);
  }

  /**
   * Calls `public.create_transaction(...)` with an idempotent `p_client_request_id`.
   */
  async createTransaction(
    input: CreateTransactionRpcInput,
  ): Promise<CreateTransactionReplayResultDto> {
    const { data, error } = await this.client.rpc('create_transaction', {
      p_client_request_id: input.clientRequestId,
      p_fields: input.fields,
      p_allocations: input.allocations ?? [],
      p_ai_parse_log_id: input.aiParseLogId ?? null,
      p_ai_entry_index: input.aiEntryIndex ?? null,
      p_confirmed_diff: input.confirmedDiff ?? null,
    });

    if (error) {
      throw new Error(error.message);
    }

    return parseCreateTransactionResult(data);
  }

  /**
   * Queues an offline Manual Form submission into SQLite `pending_drafts` (`status: 'parsed_ready'`)
   * and `pending_draft_entries` (`status: 'pending'`).
   * For `Monthly Maintenance`, stores `(flat_id, amount_paise, payment_mode, transaction_date, description)`
   * so live FIFO allocation can be computed once online.
   */
  async queueOfflineManualEntry(
    input: QueueOfflineManualEntryInput,
  ): Promise<QueuedOfflineManualDraftResult> {
    if (this.drafts === null) {
      throw new Error('Offline draft storage is not configured on TransactionRepository.');
    }

    const nowIso = this.now().toISOString();
    const draftId = this.generateUuid();
    const entryId = this.generateUuid();
    const draftClientReqId = this.generateUuid();

    const editedPayload: OfflineManualDraftPayload = {
      kind: 'manual_form',
      type: input.type,
      transfer_direction: input.type === 'transfer' ? input.transferDirection : null,
      payment_mode: input.type === 'transfer' ? null : input.paymentMode,
      amount_paise: input.amountPaise,
      category_id: input.type === 'transfer' ? null : input.categoryId,
      category_slug: input.type === 'transfer' ? null : input.categorySlug,
      description: input.description.trim(),
      transaction_date: input.transactionDate,
      flat_id: input.type === 'transfer' ? null : input.flatId,
      spoken_months: input.spokenMonths ? [...input.spokenMonths] : [],
      receipt_storage_path: input.receiptStoragePath ?? null,
      local_receipt_uri: input.localReceiptUri ?? null,
    };

    const parsedEntry: ParsedEntryDto = {
      entry_index: 0,
      type: editedPayload.type,
      transfer_direction: editedPayload.transfer_direction,
      amount_inr: paiseToDecimalString(editedPayload.amount_paise),
      payment_mode: editedPayload.payment_mode,
      category_slug: editedPayload.category_slug,
      description: editedPayload.description,
      transaction_date: editedPayload.transaction_date,
      flat_number: input.flatNumber,
      maintenance_months: editedPayload.spoken_months,
      confidence: 1,
      ambiguity_notes: null,
    };

    const draft: PendingDraftRecord = {
      id: draftId,
      user_id: input.userId,
      client_request_id: draftClientReqId,
      input_mode: 'text',
      status: 'parsed_ready',
      local_audio_uri: null,
      audio_storage_path: null,
      raw_text_input: editedPayload.description,
      reference_date_ist: input.referenceDateIst,
      ai_parse_log_id: null,
      transcript: null,
      parse_warnings: [],
      error_message: null,
      created_at_iso: nowIso,
      updated_at_iso: nowIso,
    };

    await this.drafts.upsertDraft(draft);
    const [storedEntry] = await this.drafts.upsertDraftEntries(input.userId, draftId, [
      {
        id: entryId,
        draft_id: draftId,
        user_id: input.userId,
        entry_index: 0,
        client_request_id: input.clientRequestId,
        status: 'pending',
        parsed_entry: parsedEntry,
        edited_payload: editedPayload,
        uploaded_receipt_path: editedPayload.receipt_storage_path,
        local_receipt_uri: editedPayload.local_receipt_uri,
        transaction_id: null,
        error_message: null,
        created_at_iso: nowIso,
        updated_at_iso: nowIso,
      },
    ]);

    if (!storedEntry) {
      throw new Error('Failed to persist offline manual draft entry.');
    }

    return {
      draft,
      entry: storedEntry,
    };
  }

  /**
   * Convenience wrapper around `resolveOfflineManualDraftForOnlineConfirmation` using this repository.
   */
  async resolveOfflineDraftForConfirmation(
    userId: string,
    entry: StoredPendingDraftEntry,
    currentIstMonth: string,
  ): Promise<ResolvedOfflineManualDraftResult> {
    const [categoriesRes, flatsRes] = await Promise.all([
      this.fetchCategories(userId),
      this.fetchFlats(userId),
    ]);

    return resolveOfflineManualDraftForOnlineConfirmation({
      entry,
      categories: categoriesRes.data,
      flats: flatsRes.data,
      currentIstMonth,
      fetchFlatOpenDues: (flatId) => this.fetchFlatOpenDues(flatId),
    });
  }
}
