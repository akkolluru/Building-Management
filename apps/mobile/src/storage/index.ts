import type { MobileStoragePort, ReadCacheKey, ReadCacheRecord } from '../contracts/index.js';
import { DocumentFileStore, type FileSystemPort } from './file-store.js';
import { PendingDraftsRepository, ReadCacheRepository } from './repositories.js';
import { DATABASE_NAME, initializeStorageSchema } from './schema.js';
import { ExpoSqliteExecutor, type SqliteExecutor } from './sqlite-adapter.js';
import { assertValidUserId } from './validation.js';

export interface MobileStorageServiceDependencies {
  executor: SqliteExecutor;
  fileStore?: DocumentFileStore;
  fileSystem?: FileSystemPort;
}

/**
 * Unified local persistence service for the mobile app.
 * Combines user-namespaced SQLite storage (`read_cache`, `pending_drafts`,
 * `pending_draft_entries`) with the durable `documentDirectory` file store.
 */
export class MobileStorageService implements MobileStoragePort {
  private readonly executor: SqliteExecutor;
  readonly readCache: ReadCacheRepository;
  readonly drafts: PendingDraftsRepository;
  readonly files: DocumentFileStore;

  constructor(deps: MobileStorageServiceDependencies) {
    this.executor = deps.executor;
    this.readCache = new ReadCacheRepository(deps.executor);
    this.drafts = new PendingDraftsRepository(deps.executor);
    this.files = deps.fileStore ?? new DocumentFileStore(deps.fileSystem);
  }

  static async createDefault(databaseName: string = DATABASE_NAME): Promise<MobileStorageService> {
    const executor = await ExpoSqliteExecutor.open(databaseName);
    const service = new MobileStorageService({ executor });
    await service.initialize();
    return service;
  }

  async initialize(): Promise<void> {
    await initializeStorageSchema(this.executor);
    await this.drafts.recoverStuckInFlightDrafts();
  }

  async getReadCache<T>(userId: string, key: ReadCacheKey): Promise<ReadCacheRecord<T> | null> {
    return this.readCache.getReadCache<T>(userId, key);
  }

  async setReadCache<T>(
    userId: string,
    key: ReadCacheKey,
    payload: T,
    updatedAtIso?: string,
  ): Promise<ReadCacheRecord<T>> {
    return this.readCache.setReadCache(userId, key, payload, updatedAtIso);
  }

  /**
   * Deletes all pending drafts and draft entries for `userId` in SQLite, plus
   * `<documentDirectory>pending_drafts/<userId>/`, while preserving `read_cache`
   * and `receipt_cache` (used e.g. on Treasurer -> Member demotion).
   */
  async clearUserDrafts(userId: string): Promise<void> {
    const validUserId = assertValidUserId(userId);
    await this.drafts.clearUserDrafts(validUserId);
    await this.files.deleteUserDraftFiles(validUserId);
  }

  /**
   * Atomically wipes all SQLite rows (`read_cache`, `pending_draft_entries`,
   * `pending_drafts`) and all durable files (`pending_drafts/<userId>/`,
   * `receipt_cache/<userId>/`) for `userId` without affecting any other user.
   */
  async wipeUserData(userId: string): Promise<void> {
    const validUserId = assertValidUserId(userId);

    await this.executor.withTransactionAsync(async () => {
      await this.executor.runAsync('DELETE FROM pending_draft_entries WHERE user_id = ?', [
        validUserId,
      ]);
      await this.executor.runAsync('DELETE FROM pending_drafts WHERE user_id = ?', [validUserId]);
      await this.executor.runAsync('DELETE FROM read_cache WHERE user_id = ?', [validUserId]);
    });

    await this.files.deleteAllUserFiles(validUserId);
  }
}

export * from './file-store.js';
export * from './repositories.js';
export * from './schema.js';
export * from './sqlite-adapter.js';
export * from './validation.js';
