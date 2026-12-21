import { describe, expect, it } from 'vitest';
import {
  DocumentFileStore,
  InMemoryFileSystemPort,
  StorageValidationError,
} from '../../src/storage/index.js';

describe('DocumentFileStore (durable documentDirectory enforcement)', () => {
  it('roots all pending draft and receipt cache paths under documentDirectory/<bucket>/<userId>/', async () => {
    const fs = new InMemoryFileSystemPort('file:///data/user/0/app/files');
    const store = new DocumentFileStore(fs);

    const dirs = await store.ensureUserDirs('user-101');
    expect(dirs).toEqual({
      pendingDraftsDir: 'file:///data/user/0/app/files/pending_drafts/user-101/',
      receiptCacheDir: 'file:///data/user/0/app/files/receipt_cache/user-101/',
    });
    expect(await fs.existsAsync(dirs.pendingDraftsDir)).toBe(true);
    expect(await fs.existsAsync(dirs.receiptCacheDir)).toBe(true);

    const audioPath = await store.getPendingDraftAudioPath('user-101', 'draft-abc');
    const receiptDraftPath = await store.getPendingDraftReceiptPath('user-101', 'draft-abc', 2);
    const cachedReceiptPath = await store.getCachedReceiptPath('user-101', 'tx-55.pdf');

    expect(audioPath).toBe('file:///data/user/0/app/files/pending_drafts/user-101/draft-abc.m4a');
    expect(receiptDraftPath).toBe(
      'file:///data/user/0/app/files/pending_drafts/user-101/draft-abc_entry_2.jpg',
    );
    expect(cachedReceiptPath).toBe(
      'file:///data/user/0/app/files/receipt_cache/user-101/tx-55.pdf',
    );
  });

  it('rejects null or empty documentDirectory (never falls back to cacheDirectory)', async () => {
    const nullFs = new InMemoryFileSystemPort(null);
    const nullStore = new DocumentFileStore(nullFs);

    await expect(nullStore.ensureUserDirs('user-1')).rejects.toThrow(StorageValidationError);
    await expect(nullStore.getPendingDraftAudioPath('user-1', 'd-1')).rejects.toThrow(
      /documentDirectory/i,
    );

    const emptyFs = new InMemoryFileSystemPort('   ');
    const emptyStore = new DocumentFileStore(emptyFs);
    await expect(emptyStore.getCachedReceiptPath('user-1', 'r-1.jpg')).rejects.toThrow(
      StorageValidationError,
    );
  });

  it('rejects path-traversal attempts across userId, localDraftId, entryIndex, and receiptKey', async () => {
    const fs = new InMemoryFileSystemPort('file:///sandbox/documents/');
    const store = new DocumentFileStore(fs);

    for (const badSegment of ['', ' ', '.', '..', '../other', 'a/b', 'a\\b', 'id\0bad']) {
      await expect(store.getUserPendingDraftsDir(badSegment)).rejects.toThrow(
        StorageValidationError,
      );
      await expect(store.getPendingDraftAudioPath('user-1', badSegment)).rejects.toThrow(
        StorageValidationError,
      );
      await expect(store.getCachedReceiptPath('user-1', badSegment)).rejects.toThrow(
        StorageValidationError,
      );
    }

    await expect(store.getPendingDraftReceiptPath('user-1', 'draft-1', -1)).rejects.toThrow(
      StorageValidationError,
    );
    await expect(store.getPendingDraftReceiptPath('user-1', 'draft-1', 1.5)).rejects.toThrow(
      StorageValidationError,
    );
    await expect(store.getPendingDraftAudioPath('user-1', 'draft-1', '../sh')).rejects.toThrow(
      StorageValidationError,
    );
  });

  it('isolates deleteUserDraftFiles and deleteAllUserFiles per user', async () => {
    const fs = new InMemoryFileSystemPort('file:///sandbox/documents/');
    const store = new DocumentFileStore(fs);

    const aAudio = await store.getPendingDraftAudioPath('user-a', 'd1');
    const aReceipt = await store.getCachedReceiptPath('user-a', 'r1.jpg');
    const bAudio = await store.getPendingDraftAudioPath('user-b', 'd1');
    const bReceipt = await store.getCachedReceiptPath('user-b', 'r1.jpg');

    fs.writeFileForTest(aAudio, 'a-audio');
    fs.writeFileForTest(aReceipt, 'a-receipt');
    fs.writeFileForTest(bAudio, 'b-audio');
    fs.writeFileForTest(bReceipt, 'b-receipt');

    // deleteUserDraftFiles removes only user-a pending_drafts
    await store.deleteUserDraftFiles('user-a');
    expect(await fs.existsAsync(aAudio)).toBe(false);
    expect(await fs.existsAsync(aReceipt)).toBe(true);
    expect(await fs.existsAsync(bAudio)).toBe(true);
    expect(await fs.existsAsync(bReceipt)).toBe(true);

    // deleteAllUserFiles removes remaining user-a receipt_cache, leaving user-b intact
    await store.deleteAllUserFiles('user-a');
    expect(await fs.existsAsync(aReceipt)).toBe(false);
    expect(await fs.existsAsync(bAudio)).toBe(true);
    expect(await fs.existsAsync(bReceipt)).toBe(true);
  });
});
