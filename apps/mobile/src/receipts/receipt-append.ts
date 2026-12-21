import { assertNonEmptyString, assertValidUserId } from '../storage/validation.js';
import {
  ReceiptUploadError,
  executeWithReceiptSelfHeal,
  uploadReceiptPhoto,
  type SupabaseReceiptStoragePort,
  type UuidGenerator,
} from './receipt-upload.js';

export interface AttachTransactionReceiptParams {
  readonly p_transaction_id: string;
  readonly p_receipt_storage_path: string;
  readonly p_expected_version: number;
}

export interface AttachTransactionReceiptResult {
  readonly id: string;
  readonly version: number;
  readonly receipt_storage_path: string;
  readonly updated_at: string;
}

export interface AttachReceiptRpcClient {
  attachTransactionReceipt(
    params: AttachTransactionReceiptParams,
  ): Promise<AttachTransactionReceiptResult>;
}

export interface SupabaseRpcClientLike {
  rpc(
    fn: 'attach_transaction_receipt',
    params: AttachTransactionReceiptParams,
  ): Promise<{ data: unknown; error: { message: string; code?: string } | null }>;
}

function parseAttachReceiptResult(raw: unknown): AttachTransactionReceiptResult {
  if (typeof raw !== 'object' || raw === null) {
    throw new ReceiptUploadError(
      'UPLOAD_FAILED',
      'attach_transaction_receipt returned an unexpected empty payload',
    );
  }

  const record = raw as Record<string, unknown>;
  if (
    typeof record.id !== 'string' ||
    typeof record.version !== 'number' ||
    typeof record.receipt_storage_path !== 'string' ||
    typeof record.updated_at !== 'string'
  ) {
    throw new ReceiptUploadError(
      'UPLOAD_FAILED',
      'attach_transaction_receipt returned a malformed payload',
    );
  }

  return {
    id: record.id,
    version: record.version,
    receipt_storage_path: record.receipt_storage_path,
    updated_at: record.updated_at,
  };
}

/**
 * Production adapter invoking `public.attach_transaction_receipt`.
 */
export function createSupabaseAttachReceiptRpcClient(
  supabaseClient: SupabaseRpcClientLike,
): AttachReceiptRpcClient {
  return {
    async attachTransactionReceipt(params) {
      const { data, error } = await supabaseClient.rpc('attach_transaction_receipt', params);
      if (error) {
        const err = new Error(error.message) as Error & { code?: string };
        if (error.code !== undefined) {
          err.code = error.code;
        }
        throw err;
      }
      return parseAttachReceiptResult(data);
    },
  };
}

export interface AttachReceiptPostSaveParams {
  readonly rpcClient: AttachReceiptRpcClient;
  readonly storagePort: SupabaseReceiptStoragePort;
  readonly userId: string;
  readonly transactionId: string;
  readonly expectedVersion: number;
  readonly localFileUri: string;
  readonly initialUploadedPath?: string | null | undefined;
  readonly persistUploadedPath?: ((storagePath: string) => Promise<void> | void) | undefined;
  readonly clearUploadedPath?: (() => Promise<void> | void) | undefined;
  readonly generateUuid?: UuidGenerator | undefined;
}

export interface AttachReceiptPostSaveOutcome {
  readonly result: AttachTransactionReceiptResult;
  readonly storagePath: string;
  readonly retriedAfterStaleBlob: boolean;
}

/**
 * Post-save append flow: uploads a fresh `<userId>/<upload_uuid>.jpg` (`upsert: false`) and
 * calls `attach_transaction_receipt({ p_transaction_id, p_receipt_storage_path, p_expected_version })`
 * with a single transparent self-heal retry on `STORAGE_OBJECT_NOT_FOUND`.
 */
export async function attachReceiptPostSave(
  params: AttachReceiptPostSaveParams,
): Promise<AttachReceiptPostSaveOutcome> {
  const safeUserId = assertValidUserId(params.userId);
  const safeTransactionId = assertNonEmptyString(params.transactionId, 'transactionId');
  const safeLocalUri = assertNonEmptyString(params.localFileUri, 'localFileUri');

  if (!Number.isInteger(params.expectedVersion) || params.expectedVersion < 1) {
    throw new ReceiptUploadError(
      'INVALID_INPUT',
      `expectedVersion must be a positive integer (received ${String(params.expectedVersion)})`,
    );
  }

  return executeWithReceiptSelfHeal({
    initialUploadedPath: params.initialUploadedPath,
    localFileUri: safeLocalUri,
    uploadFresh: async (fileUri) => {
      const uploaded = await uploadReceiptPhoto({
        storage: params.storagePort,
        userId: safeUserId,
        localFileUri: fileUri,
        generateUuid: params.generateUuid,
      });
      return uploaded.storagePath;
    },
    persistUploadedPath: params.persistUploadedPath ?? (() => {}),
    clearUploadedPath: params.clearUploadedPath ?? (() => {}),
    submitWithPath: async (storagePath) =>
      params.rpcClient.attachTransactionReceipt({
        p_transaction_id: safeTransactionId,
        p_receipt_storage_path: storagePath,
        p_expected_version: params.expectedVersion,
      }),
  });
}
