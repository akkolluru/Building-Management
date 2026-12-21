import { SIGNED_URL_TTL_SECONDS } from '@repo/shared';
import {
  DocumentFileStore,
  ExpoFileSystemPort,
  type FileSystemPort,
} from '../storage/file-store.js';
import { assertNonEmptyString, assertValidUserId } from '../storage/validation.js';
import type { SupabaseReceiptStoragePort } from './receipt-upload.js';

export const RECEIPT_SIGNED_URL_TTL_SECONDS = SIGNED_URL_TTL_SECONDS; // 300 seconds (5 minutes)
export const RECEIPT_DOWNLOAD_TIMEOUT_MS = 15_000;

export interface FileDownloaderPort {
  downloadToFile(remoteUrl: string, destinationUri: string): Promise<string>;
}

/**
 * Production FileDownloaderPort backed by `expo-file-system` (`File.downloadFileAsync`).
 */
export class ExpoFileDownloaderPort implements FileDownloaderPort {
  async downloadToFile(remoteUrl: string, destinationUri: string): Promise<string> {
    const FileSystem = await import('expo-file-system');
    const destinationFile = new FileSystem.File(destinationUri);
    const downloaded = await FileSystem.File.downloadFileAsync(remoteUrl, destinationFile, {
      idempotent: true,
    });
    return downloaded.uri;
  }
}

/**
 * Deterministic, path-safe `<safeHash>.jpg` filename for a receipt storage path.
 * Uses dual 32-bit FNV-1a hashes (64-bit hex digest) with only `[a-f0-9._-]` characters so it
 * passes `DocumentFileStore` segment validation without requiring Node-only `node:crypto`.
 */
export function computeReceiptCacheKey(receiptStoragePath: string): string {
  const normalized = assertNonEmptyString(receiptStoragePath, 'receiptStoragePath').trim();
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;

  for (let i = 0; i < normalized.length; i += 1) {
    const code = normalized.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }

  const hex1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const hex2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `rcpt_${hex1}${hex2}.jpg`;
}

export type LoadedReceiptSource = 'local_cache' | 'downloaded_cache' | 'signed_url_fallback';

export interface LoadedReceiptResult {
  readonly uri: string;
  readonly source: LoadedReceiptSource;
  readonly cachedPath: string | null;
}

export interface LoadReceiptForViewerParams {
  readonly userId: string;
  readonly receiptStoragePath: string;
  readonly storagePort: SupabaseReceiptStoragePort;
  readonly fsPort?: FileSystemPort | undefined;
  readonly fileStore?: DocumentFileStore | undefined;
  readonly downloaderPort?: FileDownloaderPort | undefined;
  readonly downloadTimeoutMs?: number | undefined;
}

async function downloadToFileWithTimeout(params: {
  readonly downloaderPort: FileDownloaderPort;
  readonly fsPort: FileSystemPort;
  readonly remoteUrl: string;
  readonly destinationUri: string;
  readonly timeoutMs: number;
}): Promise<string> {
  const { downloaderPort, fsPort, remoteUrl, destinationUri, timeoutMs } = params;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const downloadPromise = downloaderPort.downloadToFile(remoteUrl, destinationUri);

  // Prevent unhandled rejections or late partial files from poisoning cache after timeout.
  const trackedDownload = downloadPromise.then(
    (uri) => {
      if (timedOut) {
        void fsPort.deleteIfExistsAsync(destinationUri).catch(() => undefined);
      }
      return uri;
    },
    (error: unknown) => {
      if (timedOut) {
        void fsPort.deleteIfExistsAsync(destinationUri).catch(() => undefined);
        return '';
      }
      throw error;
    },
  );

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`Receipt download timed out after ${String(timeoutMs)}ms.`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([trackedDownload, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Lazily loads a receipt image ONLY on explicit user tap (never in list queries).
 *
 * 1. Checks `documentDirectory/receipt_cache/<user_id>/<safeHash>.jpg` first; on cache hit,
 *    returns the local `file://` URI immediately without minting a signed URL.
 * 2. On cache miss, requests a 5-minute (`300s`) signed URL from Supabase Storage, downloads the
 *    file into `documentDirectory/receipt_cache/<user_id>/`, and returns the local URI.
 * 3. If the local download fails while online, falls back to returning the signed URL so the
 *    receipt can still be displayed.
 */
export async function loadReceiptForViewer(
  params: LoadReceiptForViewerParams,
): Promise<LoadedReceiptResult> {
  const safeUserId = assertValidUserId(params.userId);
  const safeReceiptPath = assertNonEmptyString(
    params.receiptStoragePath,
    'receiptStoragePath',
  ).trim();

  const fsPort = params.fsPort ?? new ExpoFileSystemPort();
  const fileStore = params.fileStore ?? new DocumentFileStore(fsPort);
  const downloaderPort = params.downloaderPort ?? new ExpoFileDownloaderPort();

  const cacheKey = computeReceiptCacheKey(safeReceiptPath);
  const cachedPath = await fileStore.getCachedReceiptPath(safeUserId, cacheKey);

  if (await fsPort.existsAsync(cachedPath)) {
    return {
      uri: cachedPath,
      source: 'local_cache',
      cachedPath,
    };
  }

  const signedUrl = await params.storagePort.createSignedUrl(
    safeReceiptPath,
    RECEIPT_SIGNED_URL_TTL_SECONDS,
  );

  try {
    await fileStore.ensureUserDirs(safeUserId);
    const localUri = await downloadToFileWithTimeout({
      downloaderPort,
      fsPort,
      remoteUrl: signedUrl,
      destinationUri: cachedPath,
      timeoutMs: params.downloadTimeoutMs ?? RECEIPT_DOWNLOAD_TIMEOUT_MS,
    });
    return {
      uri: localUri,
      source: 'downloaded_cache',
      cachedPath: localUri,
    };
  } catch {
    await fsPort.deleteIfExistsAsync(cachedPath).catch(() => undefined);
    return {
      uri: signedUrl,
      source: 'signed_url_fallback',
      cachedPath: null,
    };
  }
}
