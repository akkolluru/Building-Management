import { STORAGE_OBJECT_NOT_FOUND } from '@repo/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  RECEIPT_CONTENT_TYPE,
  buildReceiptStoragePath,
  executeWithReceiptSelfHeal,
  isStorageObjectNotFoundError,
  uploadReceiptPhoto,
  type SupabaseReceiptStoragePort,
} from '../../src/receipts/receipt-upload.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const UUID_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UUID_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

describe('receipt-upload', () => {
  it('generates a fresh decoupled <userId>/<upload_uuid>.jpg per attempt with upsert: false', async () => {
    const uploadSpy = vi.fn(async (path: string) => ({ path }));
    const storage: SupabaseReceiptStoragePort = {
      upload: uploadSpy,
      createSignedUrl: vi.fn(),
    };

    const uuids = [UUID_1, UUID_2];
    const generateUuid = vi.fn(() => {
      const next = uuids.shift();
      if (!next) {
        throw new Error('Out of UUIDs');
      }
      return next;
    });

    const first = await uploadReceiptPhoto({
      storage,
      userId: USER_ID,
      localFileUri: 'file:///docs/pending_drafts/receipt.jpg',
      generateUuid,
    });
    const second = await uploadReceiptPhoto({
      storage,
      userId: USER_ID,
      localFileUri: 'file:///docs/pending_drafts/receipt.jpg',
      generateUuid,
    });

    expect(first.storagePath).toBe(`${USER_ID}/${UUID_1}.jpg`);
    expect(second.storagePath).toBe(`${USER_ID}/${UUID_2}.jpg`);
    expect(first.storagePath).not.toBe(second.storagePath);

    expect(uploadSpy).toHaveBeenNthCalledWith(
      1,
      `${USER_ID}/${UUID_1}.jpg`,
      'file:///docs/pending_drafts/receipt.jpg',
      { upsert: false, contentType: RECEIPT_CONTENT_TYPE },
    );
    expect(uploadSpy).toHaveBeenNthCalledWith(
      2,
      `${USER_ID}/${UUID_2}.jpg`,
      'file:///docs/pending_drafts/receipt.jpg',
      { upsert: false, contentType: RECEIPT_CONTENT_TYPE },
    );
  });

  it('rejects invalid UUIDs in buildReceiptStoragePath', () => {
    expect(() => buildReceiptStoragePath(USER_ID, 'not-a-uuid')).toThrow(/valid UUID/i);
  });

  it('detects STORAGE_OBJECT_NOT_FOUND across Error messages, codes, and nested causes', () => {
    expect(
      isStorageObjectNotFoundError(
        new Error(`${STORAGE_OBJECT_NOT_FOUND}: receipt object does not exist in receipts bucket`),
      ),
    ).toBe(true);
    expect(isStorageObjectNotFoundError({ code: STORAGE_OBJECT_NOT_FOUND })).toBe(true);
    expect(
      isStorageObjectNotFoundError(
        new Error('RPC failed', {
          cause: { details: `P0002 ${STORAGE_OBJECT_NOT_FOUND}` },
        }),
      ),
    ).toBe(true);
    expect(isStorageObjectNotFoundError(new Error('Version mismatch'))).toBe(false);
    expect(isStorageObjectNotFoundError(null)).toBe(false);
  });

  it('reuses persisted initialUploadedPath without re-uploading when blob is still present', async () => {
    const persistedPath = `${USER_ID}/${UUID_1}.jpg`;
    const uploadFresh = vi.fn();
    const persistUploadedPath = vi.fn();
    const clearUploadedPath = vi.fn();
    const submitWithPath = vi.fn(async (path: string) => ({ ok: true, path }));

    const outcome = await executeWithReceiptSelfHeal({
      initialUploadedPath: persistedPath,
      localFileUri: 'file:///docs/receipt.jpg',
      uploadFresh,
      persistUploadedPath,
      clearUploadedPath,
      submitWithPath,
    });

    expect(outcome).toEqual({
      result: { ok: true, path: persistedPath },
      storagePath: persistedPath,
      retriedAfterStaleBlob: false,
    });
    expect(uploadFresh).not.toHaveBeenCalled();
    expect(clearUploadedPath).not.toHaveBeenCalled();
    expect(submitWithPath).toHaveBeenCalledTimes(1);
    expect(submitWithPath).toHaveBeenCalledWith(persistedPath);
  });

  it('performs EXACTLY ONE transparent re-upload self-heal on STORAGE_OBJECT_NOT_FOUND and succeeds', async () => {
    const stalePath = `${USER_ID}/${UUID_1}.jpg`;
    const freshPath = `${USER_ID}/${UUID_2}.jpg`;
    const events: string[] = [];

    const uploadFresh = vi.fn(async () => {
      events.push('uploadFresh');
      return freshPath;
    });
    const persistUploadedPath = vi.fn(async (path: string) => {
      events.push(`persist:${path}`);
    });
    const clearUploadedPath = vi.fn(async () => {
      events.push('clear');
    });
    const submitWithPath = vi.fn(async (path: string) => {
      events.push(`submit:${path}`);
      if (path === stalePath) {
        throw new Error(`${STORAGE_OBJECT_NOT_FOUND}: purged by 72h orphan sweep`);
      }
      return { id: 'tx-1', version: 2 };
    });

    const outcome = await executeWithReceiptSelfHeal({
      initialUploadedPath: stalePath,
      localFileUri: 'file:///docs/receipt.jpg',
      uploadFresh,
      persistUploadedPath,
      clearUploadedPath,
      submitWithPath,
    });

    expect(outcome).toEqual({
      result: { id: 'tx-1', version: 2 },
      storagePath: freshPath,
      retriedAfterStaleBlob: true,
    });
    expect(events).toEqual([
      `submit:${stalePath}`,
      'clear',
      'uploadFresh',
      `persist:${freshPath}`,
      `submit:${freshPath}`,
    ]);
    expect(clearUploadedPath).toHaveBeenCalledTimes(1);
    expect(uploadFresh).toHaveBeenCalledTimes(1);
    expect(submitWithPath).toHaveBeenCalledTimes(2);
  });

  it('MUST NOT loop when the single retry also fails with STORAGE_OBJECT_NOT_FOUND', async () => {
    const stalePath = `${USER_ID}/${UUID_1}.jpg`;
    const freshPath = `${USER_ID}/${UUID_2}.jpg`;

    const uploadFresh = vi.fn(async () => freshPath);
    const persistUploadedPath = vi.fn();
    const clearUploadedPath = vi.fn();
    const submitWithPath = vi.fn(async () => {
      throw new Error(`${STORAGE_OBJECT_NOT_FOUND}: missing on server`);
    });

    await expect(
      executeWithReceiptSelfHeal({
        initialUploadedPath: stalePath,
        localFileUri: 'file:///docs/receipt.jpg',
        uploadFresh,
        persistUploadedPath,
        clearUploadedPath,
        submitWithPath,
      }),
    ).rejects.toThrow(STORAGE_OBJECT_NOT_FOUND);

    expect(clearUploadedPath).toHaveBeenCalledTimes(1);
    expect(uploadFresh).toHaveBeenCalledTimes(1);
    expect(persistUploadedPath).toHaveBeenCalledTimes(1);
    expect(submitWithPath).toHaveBeenCalledTimes(2);
  });

  it('does not self-heal on non-STORAGE_OBJECT_NOT_FOUND errors (e.g. version conflict)', async () => {
    const uploadFresh = vi.fn(async () => `${USER_ID}/${UUID_1}.jpg`);
    const persistUploadedPath = vi.fn();
    const clearUploadedPath = vi.fn();
    const submitWithPath = vi.fn(async () => {
      throw new Error('Version mismatch for transaction: expected 1, current 2');
    });

    await expect(
      executeWithReceiptSelfHeal({
        initialUploadedPath: null,
        localFileUri: 'file:///docs/receipt.jpg',
        uploadFresh,
        persistUploadedPath,
        clearUploadedPath,
        submitWithPath,
      }),
    ).rejects.toThrow(/Version mismatch/);

    expect(uploadFresh).toHaveBeenCalledTimes(1);
    expect(clearUploadedPath).not.toHaveBeenCalled();
    expect(submitWithPath).toHaveBeenCalledTimes(1);
  });
});
