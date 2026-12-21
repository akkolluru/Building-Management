import { MAX_RECEIPT_BYTES, STORAGE_OBJECT_NOT_FOUND } from '@repo/shared';
import { assertNonEmptyString, assertValidUserId } from '../storage/validation.js';

export const RECEIPTS_BUCKET = 'receipts' as const;
export const RECEIPT_CONTENT_TYPE = 'image/jpeg' as const;

const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const UNSAFE_STORAGE_PATH_PATTERN = /\.\.|\\|%2e/i;

export function validateReceiptStoragePath(path: string): string {
  if (typeof path !== 'string' || path.trim().length === 0) {
    throw new ReceiptUploadError(
      'INVALID_INPUT',
      'Receipt storage path must be a non-empty string',
    );
  }
  const trimmed = path.trim();
  if (UNSAFE_STORAGE_PATH_PATTERN.test(trimmed)) {
    throw new ReceiptUploadError(
      'INVALID_INPUT',
      `Receipt storage path contains forbidden traversal characters: "${trimmed}"`,
    );
  }
  return trimmed;
}

export function validateReceiptUploadBuffer(buffer: ArrayBuffer): void {
  if (buffer.byteLength <= 0) {
    throw new ReceiptUploadError('INVALID_INPUT', 'Receipt file is empty (0 bytes).');
  }
  if (buffer.byteLength > MAX_RECEIPT_BYTES) {
    throw new ReceiptUploadError(
      'INVALID_INPUT',
      `Receipt file exceeds maximum allowed size of ${String(MAX_RECEIPT_BYTES)} bytes.`,
    );
  }
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    throw new ReceiptUploadError(
      'INVALID_INPUT',
      'Receipt file is not a valid JPEG image (missing JPEG magic-byte header).',
    );
  }
}

export type ReceiptUploadErrorCode = 'INVALID_INPUT' | 'UPLOAD_FAILED' | 'SIGNED_URL_FAILED';

export class ReceiptUploadError extends Error {
  readonly code: ReceiptUploadErrorCode;

  constructor(code: ReceiptUploadErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ReceiptUploadError';
    this.code = code;
  }
}

export interface ReceiptUploadOptions {
  readonly upsert: false;
  readonly contentType: typeof RECEIPT_CONTENT_TYPE;
}

export interface SupabaseReceiptStoragePort {
  upload(
    path: string,
    fileUri: string,
    options: ReceiptUploadOptions,
  ): Promise<{ readonly path: string }>;
  createSignedUrl(path: string, expiresInSeconds: number): Promise<string>;
}

export type UuidGenerator = () => string;

export function defaultUuidGenerator(): string {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || typeof cryptoObj.randomUUID !== 'function') {
    throw new ReceiptUploadError(
      'UPLOAD_FAILED',
      'crypto.randomUUID() is unavailable in this runtime',
    );
  }
  return cryptoObj.randomUUID();
}

export function buildReceiptStoragePath(userId: string, uploadUuid: string): string {
  const safeUserId = assertValidUserId(userId);
  if (typeof uploadUuid !== 'string' || !UUID_PATTERN.test(uploadUuid)) {
    throw new ReceiptUploadError(
      'INVALID_INPUT',
      `uploadUuid must be a valid UUID (received "${String(uploadUuid)}")`,
    );
  }
  return validateReceiptStoragePath(`${safeUserId}/${uploadUuid}.jpg`);
}

export interface UploadReceiptPhotoParams {
  readonly storage: SupabaseReceiptStoragePort;
  readonly userId: string;
  readonly localFileUri: string;
  readonly generateUuid?: UuidGenerator | undefined;
}

export interface UploadedReceiptPhoto {
  readonly storagePath: string;
  readonly uploadUuid: string;
}

/**
 * Uploads a compressed receipt photo to the private `receipts` bucket using a fresh random UUIDv4
 * `<userId>/<upload_uuid>.jpg` with `upsert: false` so retries after dropped responses never hit
 * HTTP 409/403 conflicts.
 */
export async function uploadReceiptPhoto(
  params: UploadReceiptPhotoParams,
): Promise<UploadedReceiptPhoto> {
  const safeUserId = assertValidUserId(params.userId);
  const safeUri = assertNonEmptyString(params.localFileUri, 'localFileUri');
  const generateUuid = params.generateUuid ?? defaultUuidGenerator;
  const uploadUuid = generateUuid();
  const storagePath = buildReceiptStoragePath(safeUserId, uploadUuid);

  const uploaded = await params.storage.upload(storagePath, safeUri, {
    upsert: false,
    contentType: RECEIPT_CONTENT_TYPE,
  });

  return {
    storagePath: uploaded.path,
    uploadUuid,
  };
}

/**
 * Detects the standardized `STORAGE_OBJECT_NOT_FOUND` token from Postgres RPC exceptions,
 * Supabase PostgrestError objects, Error messages, or nested error causes.
 */
export function isStorageObjectNotFoundError(err: unknown): boolean {
  const visited = new Set<unknown>();
  const queue: unknown[] = [err];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === null || current === undefined || visited.has(current)) {
      continue;
    }
    visited.add(current);

    if (typeof current === 'string') {
      if (current.includes(STORAGE_OBJECT_NOT_FOUND)) {
        return true;
      }
      continue;
    }

    if (current instanceof Error) {
      if (current.message.includes(STORAGE_OBJECT_NOT_FOUND)) {
        return true;
      }
      const errorRecord = current as unknown as Record<string, unknown>;
      if (
        typeof errorRecord.code === 'string' &&
        errorRecord.code.includes(STORAGE_OBJECT_NOT_FOUND)
      ) {
        return true;
      }
      if ('cause' in current && current.cause !== undefined) {
        queue.push(current.cause);
      }
      continue;
    }

    if (typeof current === 'object') {
      const record = current as Record<string, unknown>;
      for (const key of ['message', 'code', 'details', 'hint', 'error']) {
        const value = record[key];
        if (typeof value === 'string' && value.includes(STORAGE_OBJECT_NOT_FOUND)) {
          return true;
        }
      }
      if ('cause' in record && record.cause !== undefined) {
        queue.push(record.cause);
      }
    }
  }

  return false;
}

export interface ReceiptSelfHealParams<TResult> {
  readonly initialUploadedPath: string | null | undefined;
  readonly localFileUri: string;
  readonly uploadFresh: (localFileUri: string) => Promise<string>;
  readonly persistUploadedPath: (storagePath: string) => Promise<void> | void;
  readonly clearUploadedPath: () => Promise<void> | void;
  readonly submitWithPath: (storagePath: string) => Promise<TResult>;
}

export interface ReceiptSelfHealOutcome<TResult> {
  readonly result: TResult;
  readonly storagePath: string;
  readonly retriedAfterStaleBlob: boolean;
}

/**
 * Executes a receipt-backed RPC submission with a SINGLE transparent self-heal retry if the
 * server reports `STORAGE_OBJECT_NOT_FOUND` (e.g., >72h orphan sweep purged the blob).
 *
 * Strictly guarantees at most ONE re-upload + retry: if the second attempt also fails with
 * `STORAGE_OBJECT_NOT_FOUND` (or any other error), it throws immediately without looping.
 */
export async function executeWithReceiptSelfHeal<TResult>(
  params: ReceiptSelfHealParams<TResult>,
): Promise<ReceiptSelfHealOutcome<TResult>> {
  const safeLocalUri = assertNonEmptyString(params.localFileUri, 'localFileUri');

  let activePath: string;
  if (
    typeof params.initialUploadedPath === 'string' &&
    params.initialUploadedPath.trim().length > 0
  ) {
    activePath = params.initialUploadedPath.trim();
  } else {
    activePath = await params.uploadFresh(safeLocalUri);
    await params.persistUploadedPath(activePath);
  }

  try {
    const result = await params.submitWithPath(activePath);
    return {
      result,
      storagePath: activePath,
      retriedAfterStaleBlob: false,
    };
  } catch (firstErr: unknown) {
    if (!isStorageObjectNotFoundError(firstErr)) {
      throw firstErr;
    }

    await params.clearUploadedPath();
    const freshPath = await params.uploadFresh(safeLocalUri);
    await params.persistUploadedPath(freshPath);

    // Second and FINAL attempt — never loop if this also throws STORAGE_OBJECT_NOT_FOUND.
    const retryResult = await params.submitWithPath(freshPath);
    return {
      result: retryResult,
      storagePath: freshPath,
      retriedAfterStaleBlob: true,
    };
  }
}

export interface SupabaseStorageBucketLike {
  upload(
    path: string,
    fileBody: ArrayBuffer,
    fileOptions?: { upsert?: boolean; contentType?: string },
  ): Promise<{ data: { path: string } | null; error: { message: string } | null }>;
  createSignedUrl(
    path: string,
    expiresIn: number,
  ): Promise<{ data: { signedUrl: string } | null; error: { message: string } | null }>;
}

export interface SupabaseStorageClientLike {
  storage: {
    from(bucketId: string): SupabaseStorageBucketLike;
  };
}

/**
 * Production adapter wrapping a Supabase client's `storage.from('receipts')`.
 * Reads the local JPEG file via `expo-file-system` `File.arrayBuffer()` (ZERO JS base64).
 */
export function createSupabaseReceiptStoragePort(
  supabaseClient: SupabaseStorageClientLike,
): SupabaseReceiptStoragePort {
  return {
    async upload(path, fileUri, options) {
      const safePath = validateReceiptStoragePath(path);
      const FileSystem = await import('expo-file-system');
      const localFile = new FileSystem.File(fileUri);
      const buffer = await localFile.arrayBuffer();
      validateReceiptUploadBuffer(buffer);

      const { data, error } = await supabaseClient.storage
        .from(RECEIPTS_BUCKET)
        .upload(safePath, buffer, {
          upsert: options.upsert,
          contentType: options.contentType,
        });

      if (error || !data) {
        throw new ReceiptUploadError(
          'UPLOAD_FAILED',
          error?.message ?? `Failed to upload receipt to ${safePath}`,
          { cause: error },
        );
      }

      return { path: data.path };
    },

    async createSignedUrl(path, expiresInSeconds) {
      const safePath = validateReceiptStoragePath(path);
      const { data, error } = await supabaseClient.storage
        .from(RECEIPTS_BUCKET)
        .createSignedUrl(safePath, expiresInSeconds);

      if (error || !data || typeof data.signedUrl !== 'string' || data.signedUrl.length === 0) {
        throw new ReceiptUploadError(
          'SIGNED_URL_FAILED',
          error?.message ?? `Failed to create signed URL for ${safePath}`,
          { cause: error },
        );
      }

      return data.signedUrl;
    },
  };
}
