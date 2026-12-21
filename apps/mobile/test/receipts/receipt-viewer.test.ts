import { SIGNED_URL_TTL_SECONDS } from '@repo/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  RECEIPT_SIGNED_URL_TTL_SECONDS,
  computeReceiptCacheKey,
  loadReceiptForViewer,
  type FileDownloaderPort,
} from '../../src/receipts/receipt-viewer.js';
import type { SupabaseReceiptStoragePort } from '../../src/receipts/receipt-upload.js';
import { DocumentFileStore, InMemoryFileSystemPort } from '../../src/storage/file-store.js';

const USER_ID = '44444444-4444-4444-8444-444444444444';
const RECEIPT_PATH = `${USER_ID}/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.jpg`;

describe('receipt-viewer', () => {
  it('mints a 5-minute (300s) signed URL on cache miss, downloads into documentDirectory/receipt_cache/<user_id>/, and serves subsequent views from local cache without a second signed URL', async () => {
    expect(RECEIPT_SIGNED_URL_TTL_SECONDS).toBe(300);
    expect(RECEIPT_SIGNED_URL_TTL_SECONDS).toBe(SIGNED_URL_TTL_SECONDS);

    const fsPort = new InMemoryFileSystemPort('file:///app-sandbox/documents/');
    const fileStore = new DocumentFileStore(fsPort);

    const createSignedUrlSpy = vi.fn(
      async () => 'https://example.supabase.co/storage/v1/object/sign/receipts/signed?token=abc',
    );
    const storagePort: SupabaseReceiptStoragePort = {
      upload: vi.fn(),
      createSignedUrl: createSignedUrlSpy,
    };

    const downloadSpy = vi.fn(async (_url: string, destinationUri: string) => {
      fsPort.writeFileForTest(destinationUri, 'jpeg-bytes');
      return destinationUri;
    });
    const downloaderPort: FileDownloaderPort = {
      downloadToFile: downloadSpy,
    };

    const firstLoad = await loadReceiptForViewer({
      userId: USER_ID,
      receiptStoragePath: RECEIPT_PATH,
      storagePort,
      fsPort,
      fileStore,
      downloaderPort,
    });

    const expectedKey = computeReceiptCacheKey(RECEIPT_PATH);
    const expectedCachedPath = `file:///app-sandbox/documents/receipt_cache/${USER_ID}/${expectedKey}`;

    expect(createSignedUrlSpy).toHaveBeenCalledTimes(1);
    expect(createSignedUrlSpy).toHaveBeenCalledWith(RECEIPT_PATH, 300);
    expect(downloadSpy).toHaveBeenCalledTimes(1);
    expect(downloadSpy).toHaveBeenCalledWith(
      'https://example.supabase.co/storage/v1/object/sign/receipts/signed?token=abc',
      expectedCachedPath,
    );
    expect(firstLoad).toEqual({
      uri: expectedCachedPath,
      source: 'downloaded_cache',
      cachedPath: expectedCachedPath,
    });
    expect(firstLoad.uri).not.toContain('cacheDirectory');

    // Second tap: must hit local cache immediately with ZERO signed URL or download calls
    const secondLoad = await loadReceiptForViewer({
      userId: USER_ID,
      receiptStoragePath: RECEIPT_PATH,
      storagePort,
      fsPort,
      fileStore,
      downloaderPort,
    });

    expect(secondLoad).toEqual({
      uri: expectedCachedPath,
      source: 'local_cache',
      cachedPath: expectedCachedPath,
    });
    expect(createSignedUrlSpy).toHaveBeenCalledTimes(1);
    expect(downloadSpy).toHaveBeenCalledTimes(1);
  });

  it('falls back to returning the 300s signed URL if local cache download fails while online', async () => {
    const fsPort = new InMemoryFileSystemPort('file:///app-sandbox/documents/');
    const fileStore = new DocumentFileStore(fsPort);
    const signedUrl = 'https://example.supabase.co/storage/v1/object/sign/receipts/fallback';

    const storagePort: SupabaseReceiptStoragePort = {
      upload: vi.fn(),
      createSignedUrl: vi.fn(async () => signedUrl),
    };
    const downloaderPort: FileDownloaderPort = {
      downloadToFile: vi.fn(async () => {
        throw new Error('Disk full');
      }),
    };

    const loaded = await loadReceiptForViewer({
      userId: USER_ID,
      receiptStoragePath: RECEIPT_PATH,
      storagePort,
      fsPort,
      fileStore,
      downloaderPort,
    });

    expect(loaded).toEqual({
      uri: signedUrl,
      source: 'signed_url_fallback',
      cachedPath: null,
    });
  });

  it('produces deterministic path-safe cache keys for distinct receipt paths', () => {
    const key1 = computeReceiptCacheKey(RECEIPT_PATH);
    const key1Repeat = computeReceiptCacheKey(RECEIPT_PATH);
    const key2 = computeReceiptCacheKey(`${USER_ID}/ffffffff-ffff-4fff-8fff-ffffffffffff.jpg`);

    expect(key1).toBe(key1Repeat);
    expect(key1).not.toBe(key2);
    expect(key1).toMatch(/^rcpt_[0-9a-f]{16}\.jpg$/);
  });
});
