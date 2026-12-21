import { STORAGE_OBJECT_NOT_FOUND } from '@repo/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  attachReceiptPostSave,
  createSupabaseAttachReceiptRpcClient,
  type AttachReceiptRpcClient,
} from '../../src/receipts/receipt-append.js';
import type { SupabaseReceiptStoragePort } from '../../src/receipts/receipt-upload.js';

const USER_ID = '22222222-2222-4222-8222-222222222222';
const TX_ID = '33333333-3333-4333-8333-333333333333';
const UUID_1 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const UUID_2 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

describe('receipt-append', () => {
  it('uploads fresh UUID path with upsert:false and invokes attach_transaction_receipt with exact params & version propagation', async () => {
    const uploadSpy = vi.fn(async (path: string) => ({ path }));
    const storagePort: SupabaseReceiptStoragePort = {
      upload: uploadSpy,
      createSignedUrl: vi.fn(),
    };

    const attachSpy = vi.fn(async (params) => ({
      id: params.p_transaction_id,
      version: params.p_expected_version + 1,
      receipt_storage_path: params.p_receipt_storage_path,
      updated_at: '2026-12-21T01:00:00Z',
    }));
    const rpcClient: AttachReceiptRpcClient = {
      attachTransactionReceipt: attachSpy,
    };

    const outcome = await attachReceiptPostSave({
      rpcClient,
      storagePort,
      userId: USER_ID,
      transactionId: TX_ID,
      expectedVersion: 3,
      localFileUri: 'file:///docs/pending_drafts/post_save.jpg',
      generateUuid: () => UUID_1,
    });

    const expectedPath = `${USER_ID}/${UUID_1}.jpg`;
    expect(uploadSpy).toHaveBeenCalledWith(
      expectedPath,
      'file:///docs/pending_drafts/post_save.jpg',
      { upsert: false, contentType: 'image/jpeg' },
    );
    expect(attachSpy).toHaveBeenCalledWith({
      p_transaction_id: TX_ID,
      p_receipt_storage_path: expectedPath,
      p_expected_version: 3,
    });
    expect(outcome.result).toEqual({
      id: TX_ID,
      version: 4,
      receipt_storage_path: expectedPath,
      updated_at: '2026-12-21T01:00:00Z',
    });
    expect(outcome.retriedAfterStaleBlob).toBe(false);
  });

  it('self-heals once on STORAGE_OBJECT_NOT_FOUND during post-save append', async () => {
    const stalePath = `${USER_ID}/${UUID_1}.jpg`;
    const freshPath = `${USER_ID}/${UUID_2}.jpg`;
    const storagePort: SupabaseReceiptStoragePort = {
      upload: vi.fn(async (path: string) => ({ path })),
      createSignedUrl: vi.fn(),
    };

    const rpcClient: AttachReceiptRpcClient = {
      attachTransactionReceipt: vi.fn(async (params) => {
        if (params.p_receipt_storage_path === stalePath) {
          throw new Error(`${STORAGE_OBJECT_NOT_FOUND}: missing blob`);
        }
        return {
          id: params.p_transaction_id,
          version: params.p_expected_version + 1,
          receipt_storage_path: params.p_receipt_storage_path,
          updated_at: '2026-12-21T01:05:00Z',
        };
      }),
    };

    const persistedPaths: string[] = [];
    const clearUploadedPath = vi.fn();

    const outcome = await attachReceiptPostSave({
      rpcClient,
      storagePort,
      userId: USER_ID,
      transactionId: TX_ID,
      expectedVersion: 1,
      localFileUri: 'file:///docs/post_save.jpg',
      initialUploadedPath: stalePath,
      persistUploadedPath: (path) => {
        persistedPaths.push(path);
      },
      clearUploadedPath,
      generateUuid: () => UUID_2,
    });

    expect(clearUploadedPath).toHaveBeenCalledTimes(1);
    expect(persistedPaths).toEqual([freshPath]);
    expect(outcome.storagePath).toBe(freshPath);
    expect(outcome.result.version).toBe(2);
    expect(outcome.retriedAfterStaleBlob).toBe(true);
  });

  it('createSupabaseAttachReceiptRpcClient forwards exact RPC name and params', async () => {
    const rpcSpy = vi.fn(async () => ({
      data: {
        id: TX_ID,
        version: 2,
        receipt_storage_path: `${USER_ID}/${UUID_1}.jpg`,
        updated_at: '2026-12-21T01:10:00Z',
      },
      error: null,
    }));

    const client = createSupabaseAttachReceiptRpcClient({ rpc: rpcSpy });
    const result = await client.attachTransactionReceipt({
      p_transaction_id: TX_ID,
      p_receipt_storage_path: `${USER_ID}/${UUID_1}.jpg`,
      p_expected_version: 1,
    });

    expect(rpcSpy).toHaveBeenCalledWith('attach_transaction_receipt', {
      p_transaction_id: TX_ID,
      p_receipt_storage_path: `${USER_ID}/${UUID_1}.jpg`,
      p_expected_version: 1,
    });
    expect(result.version).toBe(2);
  });

  it('rejects invalid expectedVersion (< 1)', async () => {
    const storagePort: SupabaseReceiptStoragePort = {
      upload: vi.fn(),
      createSignedUrl: vi.fn(),
    };
    const rpcClient: AttachReceiptRpcClient = {
      attachTransactionReceipt: vi.fn(),
    };

    await expect(
      attachReceiptPostSave({
        rpcClient,
        storagePort,
        userId: USER_ID,
        transactionId: TX_ID,
        expectedVersion: 0,
        localFileUri: 'file:///docs/post_save.jpg',
      }),
    ).rejects.toThrow(/expectedVersion/i);
  });
});
