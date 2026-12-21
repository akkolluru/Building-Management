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
import {
  computeReceiptCacheKey,
  loadReceiptForViewer,
  RECEIPT_DOWNLOAD_TIMEOUT_MS,
  type FileDownloaderPort,
} from '../src/receipts/receipt-viewer.js';
import type { SupabaseReceiptStoragePort } from '../src/receipts/receipt-upload.js';
import {
  executeGuardedParseOperation,
  type ParseGuardRefs,
} from '../src/screens/TreasurerRecordFlowScreen.js';
import { DocumentFileStore, InMemoryFileSystemPort } from '../src/storage/file-store.js';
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
