import { describe, expect, it, vi } from 'vitest';
import {
  executeFlagTransaction,
  executeQuickUndo,
  type SupabaseUndoFlagClient,
  UndoFlagServiceError,
} from '../../src/undo/undo-flag-service.js';
import { DEFAULT_QUICK_UNDO_REASON } from '../../src/undo/undo-window.js';

const TX_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('MOB-09 executeQuickUndo', () => {
  it('invokes treasurer_undo_recent_transaction with 1-tap chip reason and p_expected_version', async () => {
    const rpcSpy = vi.fn<SupabaseUndoFlagClient['rpc']>(async () => ({
      data: {
        id: TX_ID,
        version: 2,
        deleted_at: '2026-12-21T10:01:00.000Z',
        delete_reason: 'Wrong amount',
      },
      error: null,
    }));

    const result = await executeQuickUndo({
      client: { rpc: rpcSpy },
      transactionId: TX_ID,
      expectedVersion: 1,
      reason: '  Wrong amount  ',
    });

    expect(rpcSpy).toHaveBeenCalledTimes(1);
    expect(rpcSpy).toHaveBeenCalledWith('treasurer_undo_recent_transaction', {
      p_transaction_id: TX_ID,
      p_reason: 'Wrong amount',
      p_expected_version: 1,
    });
    expect(result).toEqual({
      id: TX_ID,
      version: 2,
      deleted_at: '2026-12-21T10:01:00.000Z',
      delete_reason: 'Wrong amount',
    });
  });

  it('passes DEFAULT_QUICK_UNDO_REASON when reason is blank, null, or omitted', async () => {
    const rpcSpy = vi.fn<SupabaseUndoFlagClient['rpc']>(async () => ({
      data: {
        id: TX_ID,
        version: 2,
        deleted_at: '2026-12-21T10:01:00.000Z',
        delete_reason: DEFAULT_QUICK_UNDO_REASON,
      },
      error: null,
    }));

    for (const reason of [undefined, null, '', '   \n\t  ']) {
      await executeQuickUndo({
        client: { rpc: rpcSpy },
        transactionId: TX_ID,
        expectedVersion: 1,
        reason,
      });
    }

    expect(rpcSpy).toHaveBeenCalledTimes(4);
    for (const call of rpcSpy.mock.calls) {
      expect(call).toEqual([
        'treasurer_undo_recent_transaction',
        {
          p_transaction_id: TX_ID,
          p_reason: DEFAULT_QUICK_UNDO_REASON,
          p_expected_version: 1,
        },
      ]);
    }
  });

  it('maps expired-window and version-mismatch RPC errors to typed UndoFlagServiceError', async () => {
    const expiredClient: SupabaseUndoFlagClient = {
      rpc: async () => ({
        data: null,
        error: {
          code: '42501',
          message: `Quick undo window of 2 minutes has expired for transaction (${TX_ID}); flag the transaction instead`,
        },
      }),
    };

    await expect(
      executeQuickUndo({
        client: expiredClient,
        transactionId: TX_ID,
        expectedVersion: 1,
      }),
    ).rejects.toMatchObject({
      name: 'UndoFlagServiceError',
      code: 'WINDOW_EXPIRED',
    });

    const versionClient: SupabaseUndoFlagClient = {
      rpc: async () => ({
        data: null,
        error: {
          code: '40001',
          message: `Version mismatch for transaction (${TX_ID}): expected 1, current 2`,
        },
      }),
    };

    await expect(
      executeQuickUndo({
        client: versionClient,
        transactionId: TX_ID,
        expectedVersion: 1,
      }),
    ).rejects.toMatchObject({
      name: 'UndoFlagServiceError',
      code: 'VERSION_MISMATCH',
    });
  });

  it('rejects invalid transactionId or expectedVersion client-side before calling RPC', async () => {
    const rpcSpy = vi.fn<SupabaseUndoFlagClient['rpc']>();

    await expect(
      executeQuickUndo({
        client: { rpc: rpcSpy },
        transactionId: '   ',
        expectedVersion: 1,
      }),
    ).rejects.toBeInstanceOf(UndoFlagServiceError);

    await expect(
      executeQuickUndo({
        client: { rpc: rpcSpy },
        transactionId: TX_ID,
        expectedVersion: 0,
      }),
    ).rejects.toBeInstanceOf(UndoFlagServiceError);

    expect(rpcSpy).not.toHaveBeenCalled();
  });
});

describe('MOB-09 executeFlagTransaction', () => {
  it('rejects empty or whitespace-only flag notes client-side without calling RPC', async () => {
    const rpcSpy = vi.fn<SupabaseUndoFlagClient['rpc']>();

    for (const flagNote of ['', '   ', '\n\t']) {
      await expect(
        executeFlagTransaction({
          client: { rpc: rpcSpy },
          transactionId: TX_ID,
          expectedVersion: 1,
          flagNote,
        }),
      ).rejects.toMatchObject({
        name: 'UndoFlagServiceError',
        code: 'VALIDATION_ERROR',
      });
    }

    expect(rpcSpy).not.toHaveBeenCalled();
  });

  it('invokes flag_transaction with trimmed p_flag_note and p_expected_version', async () => {
    const rpcSpy = vi.fn<SupabaseUndoFlagClient['rpc']>(async () => ({
      data: {
        id: TX_ID,
        version: 2,
        is_flagged: true,
        flag_note: 'Entered ₹500 instead of ₹5,000',
        flagged_by: USER_ID,
        flagged_at: '2026-12-21T10:05:00.000Z',
      },
      error: null,
    }));

    const result = await executeFlagTransaction({
      client: { rpc: rpcSpy },
      transactionId: TX_ID,
      expectedVersion: 3,
      flagNote: '  Entered ₹500 instead of ₹5,000  ',
    });

    expect(rpcSpy).toHaveBeenCalledTimes(1);
    expect(rpcSpy).toHaveBeenCalledWith('flag_transaction', {
      p_transaction_id: TX_ID,
      p_flag_note: 'Entered ₹500 instead of ₹5,000',
      p_expected_version: 3,
    });
    expect(result).toEqual({
      id: TX_ID,
      version: 2,
      is_flagged: true,
      flag_note: 'Entered ₹500 instead of ₹5,000',
      flagged_by: USER_ID,
      flagged_at: '2026-12-21T10:05:00.000Z',
    });
  });

  it('throws RPC_ERROR if flag_transaction returns malformed payload', async () => {
    const malformedClient: SupabaseUndoFlagClient = {
      rpc: async () => ({
        data: { id: TX_ID },
        error: null,
      }),
    };

    await expect(
      executeFlagTransaction({
        client: malformedClient,
        transactionId: TX_ID,
        expectedVersion: 1,
        flagNote: 'Wrong amount',
      }),
    ).rejects.toMatchObject({
      name: 'UndoFlagServiceError',
      code: 'RPC_ERROR',
    });
  });
});
