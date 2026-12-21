import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import React from 'react';
import { APK_RELEASES_URL_PREFIX } from '@repo/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthController } from '../src/auth/auth-controller.js';
import type { GoogleSignInPort } from '../src/auth/google-signin.js';
import { SecureStoreAdapter, createInMemorySecureStoreDriver } from '../src/auth/secure-store.js';
import {
  createMobileSupabaseClient,
  createTimeoutFetch,
  type MobileSupabaseAuthPort,
} from '../src/auth/supabase-client.js';
import type {
  AppUpdateInfo,
  CachedUserProfile,
  MobileStoragePort,
  PendingDraftRecord,
} from '../src/contracts/index.js';
import {
  InMemorySqliteExecutor,
  MobileStorageService,
  type SqliteBindValue,
  type SqliteExecutor,
  type SqliteRunResult,
} from '../src/storage/index.js';
import { SeniorButton } from '../src/ui/index.js';
import {
  checkForApkUpdate,
  UpdateBanner,
  type LinkingImpl,
  type UpdateFetchImpl,
} from '../src/update/index.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const NOW_MS = Date.parse('2026-12-21T06:00:00.000Z');
const NOW_EPOCH_S = Math.floor(NOW_MS / 1000);
const ORIGINAL_UPDATED_AT = '2026-12-20T10:00:00.000Z';

function makeDraft(overrides: Partial<PendingDraftRecord> = {}): PendingDraftRecord {
  return {
    id: 'draft-1',
    user_id: USER_ID,
    client_request_id: 'req-draft-1',
    input_mode: 'voice',
    status: 'captured_offline',
    local_audio_uri: `file:///app-sandbox/documents/pending_drafts/${USER_ID}/draft-1.m4a`,
    audio_storage_path: null,
    raw_text_input: null,
    reference_date_ist: '2026-12-20',
    ai_parse_log_id: null,
    transcript: null,
    parse_warnings: [],
    error_message: null,
    created_at_iso: ORIGINAL_UPDATED_AT,
    updated_at_iso: ORIGINAL_UPDATED_AT,
    ...overrides,
  };
}

function toNodeSqliteParams(params: readonly SqliteBindValue[]): SQLInputValue[] {
  return params.map((value) => (typeof value === 'boolean' ? (value ? 1 : 0) : value));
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
    this.db.exec('BEGIN');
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

function collectElementsByType(
  node: React.ReactNode,
  targetType: unknown,
): React.ReactElement<Record<string, unknown>>[] {
  const matches: React.ReactElement<Record<string, unknown>>[] = [];

  const visit = (current: React.ReactNode): void => {
    if (current === null || current === undefined || typeof current === 'boolean') {
      return;
    }
    if (Array.isArray(current)) {
      for (const child of current) {
        visit(child);
      }
      return;
    }
    if (React.isValidElement<Record<string, unknown>>(current)) {
      if (current.type === targetType) {
        matches.push(current);
      }
      visit(current.props.children as React.ReactNode);
    }
  };

  visit(node);
  return matches;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('Mobile Hardening Iter 1: Crash recovery for stuck in-flight drafts', () => {
  it('resets uploading, parsing, and submitting drafts on cold start while preserving stable drafts (InMemorySqliteExecutor)', async () => {
    const executor = new InMemorySqliteExecutor();
    const initialService = new MobileStorageService({ executor });
    await initialService.initialize();

    await initialService.drafts.upsertDraft(
      makeDraft({
        id: 'd-uploading-null',
        client_request_id: 'req-1',
        status: 'uploading',
        ai_parse_log_id: null,
      }),
    );
    await initialService.drafts.upsertDraft(
      makeDraft({
        id: 'd-parsing-null',
        client_request_id: 'req-2',
        status: 'parsing',
        ai_parse_log_id: null,
      }),
    );
    await initialService.drafts.upsertDraft(
      makeDraft({
        id: 'd-parsing-with-log',
        client_request_id: 'req-3',
        status: 'parsing',
        ai_parse_log_id: 'parse-log-3',
      }),
    );
    await initialService.drafts.upsertDraft(
      makeDraft({
        id: 'd-submitting-with-log',
        client_request_id: 'req-4',
        status: 'submitting',
        ai_parse_log_id: 'parse-log-4',
      }),
    );
    await initialService.drafts.upsertDraft(
      makeDraft({
        id: 'd-captured',
        client_request_id: 'req-5',
        status: 'captured_offline',
      }),
    );
    await initialService.drafts.upsertDraft(
      makeDraft({
        id: 'd-parsed-ready',
        client_request_id: 'req-6',
        status: 'parsed_ready',
        ai_parse_log_id: 'parse-log-6',
      }),
    );
    await initialService.drafts.upsertDraft(
      makeDraft({
        id: 'd-confirmed',
        client_request_id: 'req-7',
        status: 'confirmed',
        ai_parse_log_id: 'parse-log-7',
      }),
    );

    // Simulate OS kill + cold start reopen from persisted snapshot
    const reopenedExecutor = InMemorySqliteExecutor.fromSnapshot(executor.exportSnapshot());
    const coldStartService = new MobileStorageService({ executor: reopenedExecutor });
    await coldStartService.initialize();

    const uploadingRecovered = await coldStartService.drafts.getDraftById(
      USER_ID,
      'd-uploading-null',
    );
    const parsingNullRecovered = await coldStartService.drafts.getDraftById(
      USER_ID,
      'd-parsing-null',
    );
    const parsingLogRecovered = await coldStartService.drafts.getDraftById(
      USER_ID,
      'd-parsing-with-log',
    );
    const submittingRecovered = await coldStartService.drafts.getDraftById(
      USER_ID,
      'd-submitting-with-log',
    );
    const capturedUntouched = await coldStartService.drafts.getDraftById(USER_ID, 'd-captured');
    const parsedReadyUntouched = await coldStartService.drafts.getDraftById(
      USER_ID,
      'd-parsed-ready',
    );
    const confirmedUntouched = await coldStartService.drafts.getDraftById(USER_ID, 'd-confirmed');

    expect(uploadingRecovered?.status).toBe('captured_offline');
    expect(uploadingRecovered?.updated_at_iso).not.toBe(ORIGINAL_UPDATED_AT);

    expect(parsingNullRecovered?.status).toBe('captured_offline');
    expect(parsingNullRecovered?.updated_at_iso).not.toBe(ORIGINAL_UPDATED_AT);

    expect(parsingLogRecovered?.status).toBe('parse_failed');
    expect(parsingLogRecovered?.updated_at_iso).not.toBe(ORIGINAL_UPDATED_AT);

    expect(submittingRecovered?.status).toBe('parse_failed');
    expect(submittingRecovered?.updated_at_iso).not.toBe(ORIGINAL_UPDATED_AT);

    expect(capturedUntouched?.status).toBe('captured_offline');
    expect(capturedUntouched?.updated_at_iso).toBe(ORIGINAL_UPDATED_AT);

    expect(parsedReadyUntouched?.status).toBe('parsed_ready');
    expect(parsedReadyUntouched?.updated_at_iso).toBe(ORIGINAL_UPDATED_AT);

    expect(confirmedUntouched?.status).toBe('confirmed');
    expect(confirmedUntouched?.updated_at_iso).toBe(ORIGINAL_UPDATED_AT);
  });

  it('recovers stuck drafts against real SQLite engine and returns exact recovered row count', async () => {
    const executor = new NodeSqliteTestExecutor();
    const service = new MobileStorageService({ executor });
    await service.initialize();

    await service.drafts.upsertDraft(
      makeDraft({
        id: 'sql-uploading',
        client_request_id: 'sql-req-1',
        status: 'uploading',
        ai_parse_log_id: null,
      }),
    );
    await service.drafts.upsertDraft(
      makeDraft({
        id: 'sql-submitting',
        client_request_id: 'sql-req-2',
        status: 'submitting',
        ai_parse_log_id: 'log-99',
      }),
    );
    await service.drafts.upsertDraft(
      makeDraft({
        id: 'sql-parsed-ready',
        client_request_id: 'sql-req-3',
        status: 'parsed_ready',
        ai_parse_log_id: 'log-100',
      }),
    );

    const recoveryIso = '2026-12-21T08:00:00.000Z';
    const recoveredCount = await service.drafts.recoverStuckInFlightDrafts(recoveryIso);
    expect(recoveredCount).toBe(2);

    const uploading = await service.drafts.getDraftById(USER_ID, 'sql-uploading');
    const submitting = await service.drafts.getDraftById(USER_ID, 'sql-submitting');
    const parsedReady = await service.drafts.getDraftById(USER_ID, 'sql-parsed-ready');

    expect(uploading?.status).toBe('captured_offline');
    expect(uploading?.updated_at_iso).toBe(recoveryIso);
    expect(submitting?.status).toBe('parse_failed');
    expect(submitting?.updated_at_iso).toBe(recoveryIso);
    expect(parsedReady?.status).toBe('parsed_ready');
    expect(parsedReady?.updated_at_iso).toBe(ORIGINAL_UPDATED_AT);
  });
});

describe('Mobile Hardening Iter 1: Resilient revocation wipe', () => {
  it('clears SecureStore and calls supabase.signOut() and googleSignIn.signOut() even when wipeUserData throws', async () => {
    const driver = createInMemorySecureStoreDriver();
    const secretStore = new SecureStoreAdapter(driver);
    const cachedProfile: CachedUserProfile = {
      user_id: USER_ID,
      email: 'revoked@building.org',
      full_name: 'Revoked User',
      role: 'treasurer',
      flat_id: null,
      cached_at_iso: ORIGINAL_UPDATED_AT,
    };
    await secretStore.setItem('sb-session', 'secret-token');
    await secretStore.setCachedUserProfile(cachedProfile);

    const clearAllSpy = vi.spyOn(secretStore, 'clearAllAuthSecrets');

    const storage: MobileStoragePort = {
      async getReadCache() {
        return null;
      },
      async setReadCache(userId, key, payload, updatedAtIso) {
        return {
          key,
          user_id: userId,
          payload,
          updated_at_iso: updatedAtIso ?? new Date(NOW_MS).toISOString(),
        };
      },
      clearUserDrafts: vi.fn(async () => {}),
      wipeUserData: vi.fn(async () => {
        throw new Error('SQLite disk I/O error during wipeUserData');
      }),
    };

    const googleSignIn: GoogleSignInPort = {
      configure: vi.fn(),
      signIn: vi.fn(async () => ({ idToken: 'unused' })),
      signOut: vi.fn(async () => {}),
    };

    const supabase: MobileSupabaseAuthPort = {
      getSession: vi.fn(async () => ({
        session: {
          userId: USER_ID,
          accessToken: 'stale-jwt',
          expiresAtEpochSeconds: NOW_EPOCH_S + 3600,
        },
        error: null,
      })),
      refreshSession: vi.fn(async () => ({ session: null, error: null })),
      signInWithGoogleIdToken: vi.fn(async () => ({ session: null, error: null })),
      signOut: vi.fn(async () => ({ error: null })),
      fetchUserProfile: vi.fn(async () => ({
        data: {
          id: USER_ID,
          email: 'revoked@building.org',
          full_name: 'Revoked User',
          role: 'revoked' as const,
          flat_id: null,
        },
        error: null,
      })),
      submitAccessRequest: vi.fn(async () => ({ error: null })),
    };

    const controller = new AuthController({
      supabase,
      googleSignIn,
      secretStore,
      storage,
      nowMs: () => NOW_MS,
    });

    const snapshot = await controller.initialize();

    expect(snapshot.status).toBe('revoked');
    expect(snapshot.profile).toBeNull();
    expect(snapshot.accessToken).toBeNull();
    expect(storage.wipeUserData).toHaveBeenCalledWith(USER_ID);
    expect(clearAllSpy).toHaveBeenCalledTimes(1);
    expect(await secretStore.getItem('sb-session')).toBeNull();
    expect(await secretStore.getCachedUserProfile()).toBeNull();
    expect(supabase.signOut).toHaveBeenCalledTimes(1);
    expect(googleSignIn.signOut).toHaveBeenCalledTimes(1);
  });
});

describe('Mobile Hardening Iter 1: Network timeouts and safe UpdateBanner linking', () => {
  it('aborts hung fetch cleanly in checkForApkUpdate and returns null', async () => {
    vi.useFakeTimers();

    let capturedSignal: AbortSignal | undefined;
    const hungFetch: UpdateFetchImpl = (_url, init) => {
      capturedSignal = init?.signal;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new Error('Request aborted due to timeout'));
        });
      });
    };

    const pendingResult = checkForApkUpdate({
      apiBaseUrl: 'https://api.example.org',
      currentVersionCode: 1,
      fetchImpl: hungFetch,
      timeoutMs: 10_000,
    });

    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(10_000);

    const result = await pendingResult;
    expect(result).toBeNull();
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('aborts hung Supabase requests on timeout and preserves caller AbortSignal', async () => {
    vi.useFakeTimers();

    let observedSignal: AbortSignal | undefined;
    const baseFetch = vi.fn<typeof fetch>((_input, init) => {
      observedSignal = init?.signal ?? undefined;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new Error('Aborted'));
        });
      });
    });

    const wrappedFetch = createTimeoutFetch(15_000, baseFetch);
    const timeoutPromise = wrappedFetch('https://project.supabase.co/rest/v1/users');
    const caughtTimeout = timeoutPromise.catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(15_000);
    const timeoutError = await caughtTimeout;
    expect(timeoutError).toBeInstanceOf(Error);
    expect(observedSignal?.aborted).toBe(true);

    // Caller AbortSignal should also abort immediately
    const callerController = new AbortController();
    const callerPromise = wrappedFetch('https://project.supabase.co/rest/v1/users', {
      signal: callerController.signal,
    });
    const caughtCaller = callerPromise.catch((err: unknown) => err);
    callerController.abort();

    const callerError = await caughtCaller;
    expect(callerError).toBeInstanceOf(Error);
    expect(observedSignal?.aborted).toBe(true);

    // Verify createMobileSupabaseClient accepts custom fetchImpl/timeoutMs cleanly
    const driver = createInMemorySecureStoreDriver();
    const secretStore = new SecureStoreAdapter(driver);
    const client = createMobileSupabaseClient({
      url: 'https://project.supabase.co',
      anonKey: 'anon-key-123',
      storage: secretStore,
      timeoutMs: 15_000,
      fetchImpl: baseFetch,
    });
    expect(client).toBeDefined();
  });

  it('UpdateBanner catches Linking.openURL rejection without unhandled promise rejection', async () => {
    const updateInfo: AppUpdateInfo = {
      available: true,
      versionCode: 9,
      versionName: '1.5.0',
      downloadUrl: `${APK_RELEASES_URL_PREFIX}v1.5.0/apt-ledger-v1.5.0.apk`,
      sha256: 'b'.repeat(64),
      releaseNotes: 'Resilience hardening release.',
    };

    const failingLinking: LinkingImpl = {
      openURL: vi.fn(async () => {
        throw new Error('No Activity found to handle Intent');
      }),
    };

    const tree = UpdateBanner({
      updateInfo,
      linkingImpl: failingLinking,
      testID: 'update-banner',
    });

    const buttons = collectElementsByType(tree, SeniorButton);
    expect(buttons.length).toBeGreaterThan(0);

    const downloadButton = buttons[0];
    const onPress = downloadButton?.props.onPress as (() => void) | undefined;
    expect(typeof onPress).toBe('function');

    expect(() => {
      onPress?.();
    }).not.toThrow();

    await Promise.resolve();
    expect(failingLinking.openURL).toHaveBeenCalledWith(updateInfo.downloadUrl);
  });
});
