import { describe, expect, it, vi } from 'vitest';
import {
  type AuditLogRow,
  type AuditLogsQueryClient,
  buildAuditTrailHref,
  computeAuditDiff,
  fetchAuditLogsPage,
  parseAuditSearchParams,
} from '@/lib/admin/audit';

const FLAT_101_ID = '11111111-1111-4111-8111-111111111111';
const FLAT_102_ID = '22222222-2222-4222-8222-222222222222';
const ACTOR_ID = '33333333-3333-4333-8333-333333333333';
const TX_ID = '44444444-4444-4444-8444-444444444444';

describe('computeAuditDiff', () => {
  it('handles empty null/null payloads', () => {
    const result = computeAuditDiff(null, null);
    expect(result).toEqual({
      entries: [],
      changedCount: 0,
      unchangedCount: 0,
      mode: 'empty',
    });
  });

  it('computes create diff when before_json is null and formats *_paise fields in INR', () => {
    const after = {
      id: TX_ID,
      type: 'debit',
      amount_paise: 150000,
      description: 'Maintenance refund for Flat 101',
      allocations: [
        {
          flat_id: FLAT_101_ID,
          billing_month: '2026-12',
          amount_paise: -150000,
        },
      ],
    };

    const result = computeAuditDiff(null, after);
    expect(result.mode).toBe('create');
    expect(result.unchangedCount).toBe(0);
    expect(result.changedCount).toBe(5);

    const amountEntry = result.entries.find((e) => e.key === 'amount_paise');
    expect(amountEntry).toBeDefined();
    expect(amountEntry?.status).toBe('added');
    expect(amountEntry?.isPaiseField).toBe(true);
    expect(amountEntry?.beforeInr).toBeNull();
    expect(amountEntry?.afterInr).toBe('₹1,500');
    expect(amountEntry?.afterDisplay).toBe('₹1,500 (150000 paise)');

    const allocEntry = result.entries.find((e) => e.key === 'allocations');
    expect(allocEntry?.status).toBe('added');
    expect(allocEntry?.allocationDiffs).toHaveLength(1);
    expect(allocEntry?.allocationDiffs?.[0]).toMatchObject({
      flat_id: FLAT_101_ID,
      billing_month: '2026-12',
      status: 'added',
      before: null,
      after: {
        flat_id: FLAT_101_ID,
        billing_month: '2026-12',
        amount_paise: -150000,
        amountInr: '-₹1,500',
      },
    });
  });

  it('computes edit diff with changed, added, removed, unchanged fields and nested allocations diff', () => {
    const before = {
      id: TX_ID,
      amount_paise: 500000,
      description: 'Flat 101 & 102 maintenance',
      payment_mode: 'cash',
      legacy_note: 'Old field',
      allocations: [
        { flat_id: FLAT_101_ID, billing_month: '2026-11', amount_paise: 250000 },
        { flat_id: FLAT_101_ID, billing_month: '2026-12', amount_paise: 250000 },
      ],
    };

    const after = {
      id: TX_ID,
      amount_paise: 525050,
      description: 'Flat 101 & 102 maintenance (revised)',
      payment_mode: 'cash',
      receipt_storage_path: 'uid/receipt.jpg',
      allocations: [
        { flat_id: FLAT_101_ID, billing_month: '2026-11', amount_paise: 250000 },
        { flat_id: FLAT_101_ID, billing_month: '2026-12', amount_paise: 125050 },
        { flat_id: FLAT_102_ID, billing_month: '2026-12', amount_paise: 150000 },
      ],
    };

    const result = computeAuditDiff(before, after);
    expect(result.mode).toBe('update');

    const byKey = new Map(result.entries.map((entry) => [entry.key, entry]));
    expect(byKey.get('id')?.status).toBe('unchanged');
    expect(byKey.get('payment_mode')?.status).toBe('unchanged');
    expect(byKey.get('description')?.status).toBe('changed');
    expect(byKey.get('legacy_note')?.status).toBe('removed');
    expect(byKey.get('receipt_storage_path')?.status).toBe('added');

    const amountEntry = byKey.get('amount_paise');
    expect(amountEntry?.status).toBe('changed');
    expect(amountEntry?.beforeInr).toBe('₹5,000');
    expect(amountEntry?.afterInr).toBe('₹5,250.50');

    const allocEntry = byKey.get('allocations');
    expect(allocEntry?.status).toBe('changed');
    expect(allocEntry?.allocationDiffs).toHaveLength(3);

    const allocByKey = new Map(allocEntry?.allocationDiffs?.map((a) => [a.key, a]));
    expect(allocByKey.get(`${FLAT_101_ID}:2026-11`)?.status).toBe('unchanged');
    expect(allocByKey.get(`${FLAT_101_ID}:2026-12`)).toMatchObject({
      status: 'changed',
      before: { amount_paise: 250000, amountInr: '₹2,500' },
      after: { amount_paise: 125050, amountInr: '₹1,250.50' },
    });
    expect(allocByKey.get(`${FLAT_102_ID}:2026-12`)).toMatchObject({
      status: 'added',
      before: null,
      after: { amount_paise: 150000, amountInr: '₹1,500' },
    });
  });

  it('computes soft-delete and restore diffs accurately', () => {
    const beforeDelete = {
      id: TX_ID,
      amount_paise: 250000,
      deleted_at: null,
      deleted_by: null,
      delete_reason: null,
      version: 1,
    };
    const afterDelete = {
      id: TX_ID,
      amount_paise: 250000,
      deleted_at: '2026-12-20T09:00:00Z',
      deleted_by: ACTOR_ID,
      delete_reason: 'Duplicate entry',
      version: 2,
    };

    const deleteDiff = computeAuditDiff(beforeDelete, afterDelete);
    expect(deleteDiff.mode).toBe('update');
    expect(deleteDiff.changedCount).toBe(4);
    expect(deleteDiff.unchangedCount).toBe(2);
    expect(deleteDiff.entries.find((e) => e.key === 'deleted_at')?.status).toBe('changed');
    expect(deleteDiff.entries.find((e) => e.key === 'delete_reason')?.afterDisplay).toBe(
      'Duplicate entry',
    );

    const afterRestore = {
      id: TX_ID,
      amount_paise: 250000,
      deleted_at: null,
      deleted_by: null,
      delete_reason: null,
      version: 3,
    };
    const restoreDiff = computeAuditDiff(afterDelete, afterRestore);
    expect(restoreDiff.changedCount).toBe(4);
    expect(restoreDiff.entries.find((e) => e.key === 'deleted_at')?.afterDisplay).toBe('null');
    expect(restoreDiff.entries.find((e) => e.key === 'version')?.afterDisplay).toBe('3');
  });

  it('formats app_settings and monthly_due *_paise fields including negative and Indian grouping', () => {
    const before = {
      opening_cash_paise: 12500000,
      due_paise: 250000,
      fee_override_paise: null,
    };
    const after = {
      opening_cash_paise: 15000050,
      due_paise: 0,
      fee_override_paise: -50000,
    };

    const result = computeAuditDiff(before, after);
    const byKey = new Map(result.entries.map((e) => [e.key, e]));

    expect(byKey.get('opening_cash_paise')?.beforeInr).toBe('₹1,25,000');
    expect(byKey.get('opening_cash_paise')?.afterInr).toBe('₹1,50,000.50');
    expect(byKey.get('due_paise')?.afterInr).toBe('₹0');
    expect(byKey.get('fee_override_paise')?.beforeInr).toBeNull();
    expect(byKey.get('fee_override_paise')?.afterInr).toBe('-₹500');
  });

  it('detects removed allocations during edit', () => {
    const before = {
      allocations: [
        { flat_id: FLAT_101_ID, billing_month: '2026-12', amount_paise: 250000 },
        { flat_id: FLAT_102_ID, billing_month: '2026-12', amount_paise: 250000 },
      ],
    };
    const after = {
      allocations: [{ flat_id: FLAT_101_ID, billing_month: '2026-12', amount_paise: 250000 }],
    };

    const result = computeAuditDiff(before, after);
    const allocEntry = result.entries.find((e) => e.key === 'allocations');
    expect(allocEntry?.status).toBe('changed');
    expect(allocEntry?.allocationDiffs).toHaveLength(2);
    const removed = allocEntry?.allocationDiffs?.find((a) => a.flat_id === FLAT_102_ID);
    expect(removed?.status).toBe('removed');
    expect(removed?.before?.amountInr).toBe('₹2,500');
    expect(removed?.after).toBeNull();
  });
});

describe('parseAuditSearchParams & buildAuditTrailHref', () => {
  it('parses valid searchParams and ignores invalid enum/uuid values', () => {
    const parsed = parseAuditSearchParams({
      entity_type: 'transaction',
      action: 'soft_delete',
      actor_id: ACTOR_ID,
      entity_id: `  ${TX_ID}  `,
      page: '3',
    });

    expect(parsed).toEqual({
      filters: {
        entity_type: 'transaction',
        action: 'soft_delete',
        actor_id: ACTOR_ID,
        entity_id: TX_ID,
      },
      page: 3,
    });

    const sanitized = parseAuditSearchParams({
      entity_type: 'not_an_entity',
      action: 'not_an_action',
      actor_id: 'not-a-uuid',
      page: '-4',
    });
    expect(sanitized).toEqual({ filters: {}, page: 1 });
  });

  it('builds clean deep-link hrefs', () => {
    expect(buildAuditTrailHref({ entity_type: 'transaction', entity_id: TX_ID })).toBe(
      `/admin/audit?entity_type=transaction&entity_id=${TX_ID}`,
    );
    expect(buildAuditTrailHref({})).toBe('/admin/audit');
  });
});

describe('fetchAuditLogsPage', () => {
  it('applies exact filters, created_at DESC + id DESC ordering, and range pagination', async () => {
    const sampleRow: AuditLogRow = {
      id: '55555555-5555-4555-8555-555555555555',
      entity_type: 'transaction',
      entity_id: TX_ID,
      action: 'edit',
      reason: 'Corrected amount',
      before_json: { amount_paise: 100000 },
      after_json: { amount_paise: 150000 },
      actor_id: ACTOR_ID,
      created_at: '2026-12-20T09:00:00Z',
    };

    const eqMock = vi.fn();
    const orderMock = vi.fn();
    const rangeMock = vi.fn();

    const builder = {
      eq: (...args: unknown[]) => {
        eqMock(...args);
        return builder;
      },
      order: (...args: unknown[]) => {
        orderMock(...args);
        return builder;
      },
      range: (...args: unknown[]) => {
        rangeMock(...args);
        return builder;
      },
      then: (
        onFulfilled: (value: {
          data: AuditLogRow[];
          error: null;
          count: number;
        }) => unknown,
      ) =>
        Promise.resolve({
          data: [sampleRow],
          error: null,
          count: 30,
        }).then(onFulfilled),
    };

    const supabase: AuditLogsQueryClient = {
      from: () => ({
        select: () => builder as never,
      }),
    };

    const result = await fetchAuditLogsPage(
      supabase,
      {
        entity_type: 'transaction',
        action: 'edit',
        actor_id: ACTOR_ID,
        entity_id: TX_ID,
      },
      1,
      25,
    );

    expect(orderMock).toHaveBeenNthCalledWith(1, 'created_at', { ascending: false });
    expect(orderMock).toHaveBeenNthCalledWith(2, 'id', { ascending: false });
    expect(eqMock).toHaveBeenCalledWith('entity_type', 'transaction');
    expect(eqMock).toHaveBeenCalledWith('action', 'edit');
    expect(eqMock).toHaveBeenCalledWith('actor_id', ACTOR_ID);
    expect(eqMock).toHaveBeenCalledWith('entity_id', TX_ID);
    expect(rangeMock).toHaveBeenCalledWith(0, 24);
    expect(result).toEqual({
      rows: [sampleRow],
      hasMore: true,
      totalCount: 30,
      page: 1,
      pageSize: 25,
    });
  });
});
