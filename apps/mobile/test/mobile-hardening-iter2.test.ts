import { MAX_RECEIPT_BYTES, type CreateTransactionReplayResultDto } from '@repo/shared';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@react-native-community/netinfo', () => ({
  default: {
    fetch: vi.fn(async () => ({ isConnected: true, isInternetReachable: true })),
    addEventListener: vi.fn(() => () => {}),
  },
}));

vi.mock('expo-constants', () => ({
  default: {
    expoConfig: {
      extra: {},
      android: { versionCode: 1 },
    },
  },
}));

vi.mock('expo-status-bar', () => ({
  StatusBar: () => null,
}));

vi.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('SafeAreaProvider', null, children),
  SafeAreaView: ({ children, ...props }: Record<string, unknown>) =>
    React.createElement('SafeAreaView', props, children as React.ReactNode),
}));

import { MobileErrorBoundary } from '../App.js';
import { confirmDraftEntry } from '../src/ai-preview/preview-controller.js';
import { AuthController } from '../src/auth/auth-controller.js';
import type { AuthSecretStore } from '../src/auth/secure-store.js';
import type {
  LiveUserProfileRow,
  MobileAuthError,
  MobileSupabaseAuthPort,
} from '../src/auth/supabase-client.js';
import type {
  CachedUserProfile,
  MobileStoragePort,
  PendingDraftRecord,
} from '../src/contracts/index.js';
import { discardPendingDraft } from '../src/draft-queue/sequential-sync.js';
import {
  createSupabaseReceiptStoragePort,
  ReceiptUploadError,
  type SupabaseReceiptStoragePort,
  validateReceiptStoragePath,
  validateReceiptUploadBuffer,
} from '../src/receipts/receipt-upload.js';
import {
  computeReceiptCacheKey,
  loadReceiptForViewer,
  RECEIPT_DOWNLOAD_TIMEOUT_MS,
  type FileDownloaderPort,
} from '../src/receipts/receipt-viewer.js';
import {
  executeGuardedParseOperation,
  type ParseGuardRefs,
} from '../src/screens/TreasurerRecordFlowScreen.js';
import { DocumentFileStore, InMemoryFileSystemPort } from '../src/storage/file-store.js';
import type { StoredPendingDraftEntry } from '../src/storage/repositories.js';
import type { TransactionEditorSubmitPayload } from '../src/transactions/index.js';
import { SeniorButton } from '../src/ui/index.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const RECEIPT_PATH = `${USER_ID}/2026-12/receipt-abc.jpg`;
const SIGNED_URL = 'https://example.supabase.co/storage/v1/object/sign/receipts/receipt-abc.jpg';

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

function makeStoragePort(): SupabaseReceiptStoragePort {
  return {
    upload: vi.fn(async (path: string) => ({ path })),
    createSignedUrl: vi.fn(async () => SIGNED_URL),
  };
}

function makeGuardRefs(): ParseGuardRefs {
  return {
    mountedRef: { current: true },
    activeParseSeqRef: { current: 0 },
    inFlightDraftIdsRef: { current: new Set<string>() },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('receipt-viewer download timeout and partial cache cleanup', () => {
  it('enforces a hard 15s timeout on downloadToFile and cleans up any partial cache file', async () => {
    vi.useFakeTimers();

    const fsPort = new InMemoryFileSystemPort();
    const fileStore = new DocumentFileStore(fsPort);
    const storagePort = makeStoragePort();
    const cacheKey = computeReceiptCacheKey(RECEIPT_PATH);
    const expectedCachedPath = await fileStore.getCachedReceiptPath(USER_ID, cacheKey);

    let resolveLateDownload: ((uri: string) => void) | undefined;
    const downloaderPort: FileDownloaderPort = {
      downloadToFile: vi.fn(async (_remoteUrl: string, destinationUri: string) => {
        // Simulate a partial file written to disk before the connection stalls indefinitely.
        fsPort.writeFileForTest(destinationUri, 'partial-bytes');
        return new Promise<string>((resolve) => {
          resolveLateDownload = resolve;
        });
      }),
    };

    const loadPromise = loadReceiptForViewer({
      userId: USER_ID,
      receiptStoragePath: RECEIPT_PATH,
      storagePort,
      fsPort,
      fileStore,
      downloaderPort,
    });

    expect(RECEIPT_DOWNLOAD_TIMEOUT_MS).toBe(15_000);

    await vi.advanceTimersByTimeAsync(RECEIPT_DOWNLOAD_TIMEOUT_MS);
    const result = await loadPromise;

    expect(result).toEqual({
      uri: SIGNED_URL,
      source: 'signed_url_fallback',
      cachedPath: null,
    });
    expect(await fsPort.existsAsync(expectedCachedPath)).toBe(false);

    // Even if the stalled download later resolves and re-writes a file, late cleanup removes it.
    fsPort.writeFileForTest(expectedCachedPath, 'late-partial');
    resolveLateDownload?.(expectedCachedPath);
    await Promise.resolve();
    await Promise.resolve();
    expect(await fsPort.existsAsync(expectedCachedPath)).toBe(false);
  });

  it('cleans up partial file at cachedPath when downloadToFile rejects so cache is not poisoned', async () => {
    const fsPort = new InMemoryFileSystemPort();
    const fileStore = new DocumentFileStore(fsPort);
    const storagePort = makeStoragePort();
    const cacheKey = computeReceiptCacheKey(RECEIPT_PATH);
    const expectedCachedPath = await fileStore.getCachedReceiptPath(USER_ID, cacheKey);

    const downloaderPort: FileDownloaderPort = {
      downloadToFile: vi.fn(async (_remoteUrl: string, destinationUri: string) => {
        fsPort.writeFileForTest(destinationUri, 'corrupted-partial-jpeg');
        throw new Error('Network connection reset');
      }),
    };

    const result = await loadReceiptForViewer({
      userId: USER_ID,
      receiptStoragePath: RECEIPT_PATH,
      storagePort,
      fsPort,
      fileStore,
      downloaderPort,
    });

    expect(result).toEqual({
      uri: SIGNED_URL,
      source: 'signed_url_fallback',
      cachedPath: null,
    });
    expect(await fsPort.existsAsync(expectedCachedPath)).toBe(false);
  });
});

describe('MobileErrorBoundary fallback and recovery', () => {
  it('derives error state from uncaught errors and falls back cleanly for non-Error throws', () => {
    expect(MobileErrorBoundary.getDerivedStateFromError(new Error('Render crash'))).toEqual({
      hasError: true,
      errorMessage: 'Render crash',
    });

    expect(MobileErrorBoundary.getDerivedStateFromError('unexpected')).toEqual({
      hasError: true,
      errorMessage: 'An unexpected error occurred.',
    });
  });

  it('renders children normally, shows senior-friendly fallback on error, and recovers on Try Again', () => {
    const onReset = vi.fn();
    const childElement = React.createElement('View', { testID: 'healthy-child' });
    const boundary = new MobileErrorBoundary({
      children: childElement,
      onReset,
    });

    expect(boundary.render()).toBe(childElement);

    boundary.state = MobileErrorBoundary.getDerivedStateFromError(new Error('Boom in render'));
    const fallbackTree = boundary.render();

    expect(React.isValidElement(fallbackTree)).toBe(true);
    if (React.isValidElement<Record<string, unknown>>(fallbackTree)) {
      expect(fallbackTree.props.testID).toBe('app-error-boundary-fallback');
    }

    const buttons = collectElementsByType(fallbackTree, SeniorButton);
    expect(buttons).toHaveLength(1);
    const retryButton = buttons[0];
    expect(retryButton?.props.label).toBe('Try Again');
    expect(retryButton?.props.testID).toBe('app-error-boundary-retry-btn');

    const setStateSpy = vi.spyOn(boundary, 'setState').mockImplementation((updater) => {
      if (typeof updater === 'function') {
        const next = updater(boundary.state, boundary.props);
        if (next !== null) {
          boundary.state = { ...boundary.state, ...next };
        }
      } else if (updater !== null) {
        boundary.state = { ...boundary.state, ...updater };
      }
    });

    const onPress = retryButton?.props.onPress as (() => void) | undefined;
    expect(typeof onPress).toBe('function');
    onPress?.();

    expect(setStateSpy).toHaveBeenCalledWith({ hasError: false, errorMessage: null });
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(boundary.state).toEqual({ hasError: false, errorMessage: null });
    expect(boundary.render()).toBe(childElement);
  });
});

describe('TreasurerRecordFlowScreen stale-parse sequence guard', () => {
  it('ignores concurrent parses on the same draft and releases the lock after completion', async () => {
    const refs = makeGuardRefs();
    let resolveFirst!: (value: string) => void;
    const onStart = vi.fn();
    const onResult = vi.fn();
    const onError = vi.fn();

    const firstParse = executeGuardedParseOperation({
      ...refs,
      draftId: 'draft-1',
      onStart,
      execute: () =>
        new Promise<string>((resolve) => {
          resolveFirst = resolve;
        }),
      onResult,
      onError,
    });

    const duplicateOutcome = await executeGuardedParseOperation({
      ...refs,
      draftId: 'draft-1',
      onStart,
      execute: async () => 'duplicate',
      onResult,
      onError,
    });

    expect(duplicateOutcome).toBe('ignored_in_flight');
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(refs.inFlightDraftIdsRef.current.has('draft-1')).toBe(true);

    resolveFirst('parsed-ok');
    expect(await firstParse).toBe('completed');
    expect(onResult).toHaveBeenCalledWith('parsed-ok');
    expect(onError).not.toHaveBeenCalled();
    expect(refs.inFlightDraftIdsRef.current.has('draft-1')).toBe(false);

    // After completion, the same draft can be parsed again.
    const retryOutcome = await executeGuardedParseOperation({
      ...refs,
      draftId: 'draft-1',
      onStart,
      execute: async () => 'retry-ok',
      onResult,
      onError,
    });
    expect(retryOutcome).toBe('completed');
    expect(onStart).toHaveBeenCalledTimes(2);
  });

  it('ignores stale async completion after Escape Hatch or mode switch without hijacking screen', async () => {
    const refs = makeGuardRefs();
    let resolveSlowParse!: (value: string) => void;
    let capturedIsCurrent: (() => boolean) | undefined;
    const onResult = vi.fn();
    const onError = vi.fn();

    const slowParse = executeGuardedParseOperation({
      ...refs,
      draftId: 'draft-slow',
      onStart: () => {},
      execute: (isCurrent) => {
        capturedIsCurrent = isCurrent;
        return new Promise<string>((resolve) => {
          resolveSlowParse = resolve;
        });
      },
      onResult,
      onError,
    });

    expect(capturedIsCurrent?.()).toBe(true);

    // User taps Escape Hatch ("Enter Manually") -> increments activeParseSeqRef.
    refs.activeParseSeqRef.current += 1;
    expect(capturedIsCurrent?.()).toBe(false);

    resolveSlowParse('late-preview-result');
    expect(await slowParse).toBe('stale_ignored');
    expect(onResult).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(refs.inFlightDraftIdsRef.current.has('draft-slow')).toBe(false);
  });

  it('ignores completions after unmount and handles unexpected rejections safely without freezing', async () => {
    const refs = makeGuardRefs();
    const onResult = vi.fn();
    const onError = vi.fn();

    // Case 1: Unexpected rejection while active -> caught and passed to onError, lock released.
    const failedOutcome = await executeGuardedParseOperation({
      ...refs,
      draftId: 'draft-throw',
      onStart: () => {},
      execute: async () => {
        throw new Error('Unexpected pipeline crash');
      },
      onResult,
      onError,
    });

    expect(failedOutcome).toBe('error_handled');
    expect(onResult).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect(refs.inFlightDraftIdsRef.current.has('draft-throw')).toBe(false);

    // Case 2: Unmount before rejection settles -> silently ignored.
    const onUnmountError = vi.fn();
    let rejectAfterUnmount!: (reason: Error) => void;

    const unmountedParse = executeGuardedParseOperation({
      ...refs,
      draftId: 'draft-unmount',
      onStart: () => {},
      execute: () =>
        new Promise<string>((_resolve, reject) => {
          rejectAfterUnmount = reject;
        }),
      onResult,
      onError: onUnmountError,
    });

    refs.mountedRef.current = false;
    rejectAfterUnmount(new Error('Late rejection'));

    expect(await unmountedParse).toBe('stale_ignored');
    expect(onUnmountError).not.toHaveBeenCalled();
    expect(refs.inFlightDraftIdsRef.current.has('draft-unmount')).toBe(false);
  });
});

function makeAuthDeps(overrides?: {
  supabase?: Partial<MobileSupabaseAuthPort>;
  cachedProfile?: CachedUserProfile | null;
}) {
  let storedProfile: CachedUserProfile | null = overrides?.cachedProfile ?? null;

  const secretStore: AuthSecretStore = {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => {}),
    removeItem: vi.fn(async () => {}),
    getCachedUserProfile: vi.fn(async () => storedProfile),
    setCachedUserProfile: vi.fn(async (profile: CachedUserProfile) => {
      storedProfile = profile;
    }),
    clearCachedUserProfile: vi.fn(async () => {
      storedProfile = null;
    }),
    clearAllAuthSecrets: vi.fn(async () => {
      storedProfile = null;
    }),
  };

  const storage: MobileStoragePort = {
    getReadCache: vi.fn(async () => null),
    setReadCache: vi.fn(async (userId, key, payload, updatedAtIso) => ({
      user_id: userId,
      key,
      payload,
      updated_at_iso: updatedAtIso ?? '2026-12-21T00:00:00.000Z',
    })),
    wipeUserData: vi.fn(async () => {}),
    clearUserDrafts: vi.fn(async () => {}),
  };

  const supabase: MobileSupabaseAuthPort = {
    getSession: vi.fn(async () => ({
      session: {
        accessToken: 'tok-1',
        refreshToken: 'ref-1',
        expiresAtEpochSeconds: Math.floor(Date.now() / 1000) + 3600,
        userId: USER_ID,
      },
      error: null,
    })),
    refreshSession: vi.fn(async () => ({
      session: {
        accessToken: 'tok-2',
        refreshToken: 'ref-2',
        expiresAtEpochSeconds: Math.floor(Date.now() / 1000) + 3600,
        userId: USER_ID,
      },
      error: null,
    })),
    signInWithGoogleIdToken: vi.fn(async () => ({ session: null, error: null })),
    fetchUserProfile: vi.fn(async () => ({
      data: {
        id: USER_ID,
        email: 'treasurer@example.com',
        full_name: 'Treasurer User',
        role: 'treasurer' as const,
        flat_id: null,
      },
      error: null,
    })),
    submitAccessRequest: vi.fn(async () => ({ error: null })),
    signOut: vi.fn(async () => ({ error: null })),
    ...overrides?.supabase,
  };

  const googleSignIn = {
    configure: vi.fn(),
    signIn: vi.fn(async () => ({ idToken: 'google-id-token' })),
    signOut: vi.fn(async () => {}),
  };

  return { supabase, googleSignIn, secretStore, storage, getStoredProfile: () => storedProfile };
}

describe('Iteration 3 hardening regressions', () => {
  it('AuthController generation guard prevents stale refreshProfile from resurrecting a signed-out session', async () => {
    let resolveProfile!: (val: {
      data: {
        id: string;
        email: string;
        full_name: string;
        role: 'treasurer';
        flat_id: null;
      };
      error: null;
    }) => void;
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve;
    });

    const deps = makeAuthDeps({
      cachedProfile: {
        user_id: USER_ID,
        email: 'treasurer@example.com',
        full_name: 'Treasurer User',
        role: 'treasurer',
        flat_id: null,
        cached_at_iso: '2026-12-21T00:00:00.000Z',
      },
      supabase: {
        fetchUserProfile: vi.fn(
          () =>
            new Promise<{ data: LiveUserProfileRow | null; error: MobileAuthError | null }>(
              (resolve) => {
                resolveProfile = resolve;
                markFetchStarted();
              },
            ),
        ),
      },
    });

    const controller = new AuthController(deps);

    // Start refreshProfile() and wait until fetchUserProfile is actively in flight.
    const staleRefreshPromise = controller.refreshProfile();
    await fetchStarted;

    // User signs out while refreshProfile() is still in flight.
    await controller.signOut();
    expect(controller.getSnapshot().status).toBe('unauthenticated');
    expect(deps.getStoredProfile()).toBeNull();

    // Now the stale fetchUserProfile resolves with a valid treasurer row.
    resolveProfile({
      data: {
        id: USER_ID,
        email: 'treasurer@example.com',
        full_name: 'Treasurer User',
        role: 'treasurer',
        flat_id: null,
      },
      error: null,
    });

    await staleRefreshPromise;

    // Session MUST remain unauthenticated and SecureStore MUST NOT be repopulated.
    expect(controller.getSnapshot().status).toBe('unauthenticated');
    expect(controller.getSnapshot().profile).toBeNull();
    expect(controller.getSnapshot().accessToken).toBeNull();
    expect(deps.secretStore.setCachedUserProfile).not.toHaveBeenCalled();
    expect(deps.getStoredProfile()).toBeNull();
  });

  it('AuthController generation guard prevents stale refreshProfile from resurrecting a revoked session', async () => {
    let resolveSlowProfile!: (val: {
      data: {
        id: string;
        email: string;
        full_name: string;
        role: 'treasurer';
        flat_id: null;
      };
      error: null;
    }) => void;
    let markFirstFetchStarted!: () => void;
    const firstFetchStarted = new Promise<void>((resolve) => {
      markFirstFetchStarted = resolve;
    });

    let callCount = 0;
    const deps = makeAuthDeps({
      supabase: {
        fetchUserProfile: vi.fn(() => {
          callCount += 1;
          if (callCount === 1) {
            return new Promise<{ data: LiveUserProfileRow | null; error: MobileAuthError | null }>(
              (resolve) => {
                resolveSlowProfile = resolve;
                markFirstFetchStarted();
              },
            );
          }
          return Promise.resolve({
            data: {
              id: USER_ID,
              email: 'treasurer@example.com',
              full_name: 'Treasurer User',
              role: 'revoked' as const,
              flat_id: null,
            },
            error: null,
          });
        }),
      },
    });

    const controller = new AuthController(deps);
    const staleRefreshPromise = controller.refreshProfile();
    await firstFetchStarted;

    // Second refresh observes role === 'revoked' and performs revocation wipe.
    await controller.refreshProfile();
    expect(controller.getSnapshot().status).toBe('revoked');

    // Stale first refresh resolves afterwards with old 'treasurer' role.
    resolveSlowProfile({
      data: {
        id: USER_ID,
        email: 'treasurer@example.com',
        full_name: 'Treasurer User',
        role: 'treasurer',
        flat_id: null,
      },
      error: null,
    });

    await staleRefreshPromise;

    expect(controller.getSnapshot().status).toBe('revoked');
    expect(controller.getSnapshot().profile).toBeNull();
    expect(deps.secretStore.setCachedUserProfile).not.toHaveBeenCalled();
  });

  it('discardPendingDraft rejects partially-confirmed and submitting drafts without deleting files or rows', async () => {
    const draft: PendingDraftRecord = {
      id: 'draft-multi-1',
      user_id: USER_ID,
      client_request_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      input_mode: 'voice',
      raw_text_input: null,
      local_audio_uri: 'file:///docs/audio-1.m4a',
      audio_storage_path: null,
      reference_date_ist: '2026-12-21',
      ai_parse_log_id: 'log-1',
      transcript: null,
      parse_warnings: [],
      status: 'parsed_ready',
      error_message: null,
      created_at_iso: '2026-12-21T10:00:00.000Z',
      updated_at_iso: '2026-12-21T10:00:00.000Z',
    };

    const makeEntry = (
      id: string,
      entryIndex: number,
      status: StoredPendingDraftEntry['status'],
    ): StoredPendingDraftEntry => ({
      id,
      draft_id: draft.id,
      user_id: USER_ID,
      entry_index: entryIndex,
      client_request_id: `req-${id}`,
      parsed_entry: {
        entry_index: entryIndex,
        type: 'debit',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_inr: '500.00',
        category_slug: 'repairs',
        description: 'Plumbing',
        transaction_date: '2026-12-21',
        flat_number: null,
        maintenance_months: [],
        confidence: 0.9,
        ambiguity_notes: null,
      },
      edited_payload: null,
      local_receipt_uri: 'file:///docs/receipt-1.jpg',
      uploaded_receipt_path: null,
      status,
      transaction_id: status === 'confirmed' ? 'tx-confirmed-1' : null,
      error_message: null,
      created_at_iso: '2026-12-21T10:00:00.000Z',
      updated_at_iso: '2026-12-21T10:01:00.000Z',
    });

    for (const protectedStatus of ['confirmed', 'submitting'] as const) {
      const deleteDraft = vi.fn(async () => true);
      const deleteIfExistsAsync = vi.fn(async () => {});

      await expect(
        discardPendingDraft({
          userId: USER_ID,
          draftId: draft.id,
          draftsRepo: {
            getDraftById: vi.fn(async () => draft),
            listEntriesByDraft: vi.fn(async () => [
              makeEntry('e-1', 0, protectedStatus),
              makeEntry('e-2', 1, 'pending'),
            ]),
            deleteDraft,
          },
          fsPort: { deleteIfExistsAsync },
        }),
      ).rejects.toThrow(/confirmed or submitting/i);

      expect(deleteIfExistsAsync).not.toHaveBeenCalled();
      expect(deleteDraft).not.toHaveBeenCalled();
    }
  });

  it('confirmDraftEntry preserves existing uploaded_receipt_path when override is null or undefined', async () => {
    const existingReceiptPath = `${USER_ID}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg`;

    for (const overrideValue of [null, undefined] as const) {
      const draft: PendingDraftRecord = {
        id: 'draft-receipt-1',
        user_id: USER_ID,
        client_request_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        input_mode: 'text',
        raw_text_input: 'Paid 500 for repairs',
        local_audio_uri: null,
        audio_storage_path: null,
        reference_date_ist: '2026-12-21',
        ai_parse_log_id: 'parse-log-1',
        transcript: null,
        parse_warnings: [],
        status: 'parsed_ready',
        error_message: null,
        created_at_iso: '2026-12-21T10:00:00.000Z',
        updated_at_iso: '2026-12-21T10:00:00.000Z',
      };

      let storedEntry: StoredPendingDraftEntry = {
        id: 'entry-1',
        draft_id: draft.id,
        user_id: USER_ID,
        entry_index: 0,
        client_request_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        parsed_entry: {
          entry_index: 0,
          type: 'debit',
          transfer_direction: null,
          payment_mode: 'cash',
          amount_inr: '500.00',
          category_slug: 'repairs',
          description: 'Repairs',
          transaction_date: '2026-12-21',
          flat_number: null,
          maintenance_months: [],
          confidence: 0.95,
          ambiguity_notes: null,
        },
        edited_payload: null,
        local_receipt_uri: 'file:///docs/receipt.jpg',
        uploaded_receipt_path: existingReceiptPath,
        status: 'pending',
        transaction_id: null,
        error_message: null,
        created_at_iso: '2026-12-21T10:00:00.000Z',
        updated_at_iso: '2026-12-21T10:00:00.000Z',
      };

      const submitPayload: TransactionEditorSubmitPayload = {
        clientRequestId: storedEntry.client_request_id,
        fields: {
          type: 'debit',
          transfer_direction: null,
          payment_mode: 'cash',
          amount_paise: 50_000,
          category_id: 'cat-repairs',
          description: 'Repairs',
          transaction_date: '2026-12-21',
          receipt_storage_path: null,
        },
        allocations: [],
        categorySlug: 'repairs',
        flatId: null,
        flatNumber: null,
        selectedMonths: [],
        guardrailsConfirmed: { highAmount: false, nearDuplicate: false },
      };

      const createTransaction = vi.fn(async (): Promise<CreateTransactionReplayResultDto> => ({
        id: 'tx-1',
        version: 1,
        is_duplicate: false,
        is_deleted: false,
      }));

      const draftsRepo = {
        getDraftById: vi.fn(async () => draft),
        updateDraftStatus: vi.fn(async () => true),
        deleteDraft: vi.fn(async () => true),
        listEntriesByDraft: vi.fn(async () => [storedEntry]),
        upsertDraftEntries: vi.fn(async (_u, _d, entries) => {
          const updated = entries[0];
          if (updated) {
            storedEntry = {
              ...storedEntry,
              status: updated.status,
              edited_payload: updated.edited_payload ?? null,
              uploaded_receipt_path: updated.uploaded_receipt_path ?? null,
              transaction_id: updated.transaction_id ?? null,
              error_message: updated.error_message ?? null,
              updated_at_iso: updated.updated_at_iso ?? storedEntry.updated_at_iso,
            };
          }
          return [storedEntry];
        }),
        updateEntryStatus: vi.fn(async () => true),
      };

      await confirmDraftEntry({
        draft,
        entry: storedEntry,
        submitPayload,
        transactionRepo: { createTransaction },
        draftsRepo,
        fileSystemPort: new InMemoryFileSystemPort(),
        receiptStoragePath: overrideValue,
      });

      expect(createTransaction).toHaveBeenCalledWith(
        expect.objectContaining({
          fields: expect.objectContaining({
            receipt_storage_path: existingReceiptPath,
          }),
        }),
      );
      expect(storedEntry.uploaded_receipt_path).toBe(existingReceiptPath);
    }
  });

  it('confirmDraftEntry uploads offline local_receipt_uri when uploaded_receipt_path is null instead of dropping it', async () => {
    const uploadedPath = `${USER_ID}/cccccccc-cccc-4ccc-8ccc-cccccccccccc.jpg`;
    const localUri = 'file:///docs/offline-manual-receipt.jpg';

    const draft: PendingDraftRecord = {
      id: 'draft-offline-manual-1',
      user_id: USER_ID,
      client_request_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      input_mode: 'text',
      raw_text_input: null,
      local_audio_uri: null,
      audio_storage_path: null,
      reference_date_ist: '2026-12-21',
      ai_parse_log_id: null,
      transcript: null,
      parse_warnings: [],
      status: 'parsed_ready',
      error_message: null,
      created_at_iso: '2026-12-21T10:00:00.000Z',
      updated_at_iso: '2026-12-21T10:00:00.000Z',
    };

    let storedEntry: StoredPendingDraftEntry = {
      id: 'entry-offline-1',
      draft_id: draft.id,
      user_id: USER_ID,
      entry_index: 0,
      client_request_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      parsed_entry: {
        entry_index: 0,
        type: 'debit',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_inr: '750.00',
        category_slug: 'repairs',
        description: 'Offline plumbing bill',
        transaction_date: '2026-12-21',
        flat_number: null,
        maintenance_months: [],
        confidence: 1,
        ambiguity_notes: null,
      },
      edited_payload: null,
      local_receipt_uri: localUri,
      uploaded_receipt_path: null,
      status: 'pending',
      transaction_id: null,
      error_message: null,
      created_at_iso: '2026-12-21T10:00:00.000Z',
      updated_at_iso: '2026-12-21T10:00:00.000Z',
    };

    const submitPayload: TransactionEditorSubmitPayload = {
      clientRequestId: storedEntry.client_request_id,
      fields: {
        type: 'debit',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_paise: 75_000,
        category_id: 'cat-repairs',
        description: 'Offline plumbing bill',
        transaction_date: '2026-12-21',
        receipt_storage_path: null,
      },
      allocations: [],
      categorySlug: 'repairs',
      flatId: null,
      flatNumber: null,
      selectedMonths: [],
      guardrailsConfirmed: { highAmount: false, nearDuplicate: false },
    };

    const uploadLocalReceipt = vi.fn(async () => uploadedPath);
    const createTransaction = vi.fn(async (): Promise<CreateTransactionReplayResultDto> => ({
      id: 'tx-offline-1',
      version: 1,
      is_duplicate: false,
      is_deleted: false,
    }));

    const draftsRepo = {
      getDraftById: vi.fn(async () => draft),
      updateDraftStatus: vi.fn(async () => true),
      deleteDraft: vi.fn(async () => true),
      listEntriesByDraft: vi.fn(async () => [storedEntry]),
      upsertDraftEntries: vi.fn(async (_u, _d, entries) => {
        const updated = entries[0];
        if (updated) {
          storedEntry = {
            ...storedEntry,
            status: updated.status,
            edited_payload: updated.edited_payload ?? null,
            uploaded_receipt_path: updated.uploaded_receipt_path ?? null,
            transaction_id: updated.transaction_id ?? null,
            error_message: updated.error_message ?? null,
            updated_at_iso: updated.updated_at_iso ?? storedEntry.updated_at_iso,
          };
        }
        return [storedEntry];
      }),
      updateEntryStatus: vi.fn(async () => true),
    };

    await confirmDraftEntry({
      draft,
      entry: storedEntry,
      submitPayload,
      transactionRepo: { createTransaction },
      draftsRepo,
      fileSystemPort: new InMemoryFileSystemPort(),
      receiptStoragePath: null,
      uploadLocalReceipt,
    });

    expect(uploadLocalReceipt).toHaveBeenCalledTimes(1);
    expect(uploadLocalReceipt).toHaveBeenCalledWith(localUri, storedEntry.client_request_id);
    expect(createTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        fields: expect.objectContaining({
          receipt_storage_path: uploadedPath,
        }),
      }),
    );
    expect(storedEntry.uploaded_receipt_path).toBe(uploadedPath);
    expect(storedEntry.status).toBe('confirmed');
  });

  it('receipt-upload rejects 0-byte, oversized, non-JPEG buffers, and traversal storage paths', async () => {
    // 0-byte buffer
    expect(() => validateReceiptUploadBuffer(new ArrayBuffer(0))).toThrow(ReceiptUploadError);

    // Oversized buffer (> MAX_RECEIPT_BYTES)
    const oversized = new Uint8Array(MAX_RECEIPT_BYTES + 1);
    oversized[0] = 0xff;
    oversized[1] = 0xd8;
    oversized[2] = 0xff;
    expect(() => validateReceiptUploadBuffer(oversized.buffer)).toThrow(ReceiptUploadError);

    // Non-JPEG magic bytes (e.g. PNG header)
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    expect(() => validateReceiptUploadBuffer(pngBytes.buffer)).toThrow(ReceiptUploadError);

    // Valid JPEG magic bytes pass
    const validJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    expect(() => validateReceiptUploadBuffer(validJpeg.buffer)).not.toThrow();

    // Traversal storage paths rejected (.., \, %2e, %2E)
    for (const badPath of [
      `${USER_ID}/../other-user/receipt.jpg`,
      `${USER_ID}\\receipt.jpg`,
      `${USER_ID}/%2e%2e/receipt.jpg`,
      `${USER_ID}/%2E%2E/receipt.jpg`,
    ]) {
      expect(() => validateReceiptStoragePath(badPath)).toThrow(ReceiptUploadError);
    }

    // createSupabaseReceiptStoragePort rejects traversal paths before calling storage
    const uploadSpy = vi.fn();
    const signedUrlSpy = vi.fn();
    const port = createSupabaseReceiptStoragePort({
      storage: {
        from: () => ({
          upload: uploadSpy,
          createSignedUrl: signedUrlSpy,
        }),
      },
    });

    await expect(
      port.upload(`${USER_ID}/../escape.jpg`, 'file:///tmp/a.jpg', {
        upsert: false,
        contentType: 'image/jpeg',
      }),
    ).rejects.toThrow(ReceiptUploadError);
    await expect(port.createSignedUrl(`${USER_ID}/%2E%2E/escape.jpg`, 300)).rejects.toThrow(
      ReceiptUploadError,
    );
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(signedUrlSpy).not.toHaveBeenCalled();
  });
});
