import { type FlatOpenDueDto, splitMaintenanceAllocations } from '@repo/shared';
import { describe, expect, it, vi } from 'vitest';
import type { AdminLedgerSettings } from '@/lib/admin/manual-entry';
import {
  adminEditTransaction,
  adminRestoreTransaction,
  adminSoftDeleteTransaction,
  buildEditTransactionPayload,
  creditBackTransactionAllocationsToOpenDues,
  filterSelectableEditCategories,
  flagTransaction,
  getEditClosedMonthWarnings,
  getMutationClosedMonthWarnings,
  isMaintenanceRefundTransaction,
  isVersionConflictError,
  MAINTENANCE_REFUND_EDIT_LOCK_MESSAGE,
  parseTransactionMutationError,
  type RpcClientLike,
  VERSION_CONFLICT_MESSAGE,
} from '@/lib/admin/transaction-mutations';
import type { LedgerCategoryOption } from '@/lib/member/ledger';

const TX_ID = '11111111-1111-4111-8111-111111111111';
const FLAT_101_ID = '22222222-2222-4222-8222-222222222222';
const FLAT_102_ID = '33333333-3333-4333-8333-333333333333';

const SAMPLE_SETTINGS: AdminLedgerSettings = {
  opening_balance_date: '2026-04-01',
  billing_start_month: '2026-04',
  high_amount_warning_paise: 2_500_000, // ₹25,000
};

const CAT_MAINT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const CAT_OTHER_INCOME = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const CAT_RETIRED_CREDIT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const CAT_WATER_TANKER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const CAT_REFUND = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const CAT_RETIRED_DEBIT_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3';
const CAT_RETIRED_DEBIT_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4';

const SAMPLE_CATEGORIES: LedgerCategoryOption[] = [
  {
    id: CAT_MAINT,
    slug: 'monthly_maintenance',
    name: 'Monthly Maintenance',
    kind: 'credit',
    is_active: true,
  },
  {
    id: CAT_OTHER_INCOME,
    slug: 'other_income',
    name: 'Other Income',
    kind: 'credit',
    is_active: true,
  },
  {
    id: CAT_RETIRED_CREDIT,
    slug: 'retired_credit',
    name: 'Retired Credit',
    kind: 'credit',
    is_active: false,
  },
  {
    id: CAT_WATER_TANKER,
    slug: 'water_tanker',
    name: 'Water Tanker',
    kind: 'debit',
    is_active: true,
  },
  {
    id: CAT_REFUND,
    slug: 'maintenance_refund',
    name: 'Maintenance Refund',
    kind: 'debit',
    is_active: true,
  },
  {
    id: CAT_RETIRED_DEBIT_1,
    slug: 'retired_debit_1',
    name: 'Old Generator Fuel',
    kind: 'debit',
    is_active: false,
  },
  {
    id: CAT_RETIRED_DEBIT_2,
    slug: 'retired_debit_2',
    name: 'Old Pest Control',
    kind: 'debit',
    is_active: false,
  },
];

describe('isVersionConflictError & parseTransactionMutationError', () => {
  it('matches PostgreSQL SQLSTATE 40001 and Version mismatch messages', () => {
    expect(isVersionConflictError({ code: '40001', message: 'serialization failure' })).toBe(true);
    expect(
      isVersionConflictError({
        code: 'P0001',
        message: 'Version mismatch: expected 2, found 3',
      }),
    ).toBe(true);
    expect(isVersionConflictError({ message: 'version mismatch' })).toBe(true);

    expect(isVersionConflictError({ code: '22023', message: 'Invalid amount' })).toBe(false);
    expect(isVersionConflictError(null)).toBe(false);
    expect(isVersionConflictError(undefined)).toBe(false);
  });

  it('normalizes conflict errors to the unified reload message and preserves other errors', () => {
    expect(parseTransactionMutationError({ code: '40001' }, 'Fallback')).toEqual({
      isVersionConflict: true,
      message: VERSION_CONFLICT_MESSAGE,
    });

    expect(
      parseTransactionMutationError(
        { code: '22023', message: 'A non-empty reason is required' },
        'Fallback',
      ),
    ).toEqual({
      isVersionConflict: false,
      message: 'A non-empty reason is required',
    });

    expect(parseTransactionMutationError({ code: '22023', message: '   ' }, 'Fallback')).toEqual({
      isVersionConflict: false,
      message: 'Fallback',
    });
  });
});

describe('closed-month warnings for mutations', () => {
  it('warns when either original or new transaction_date is in a prior IST month', () => {
    const origPrior = getEditClosedMonthWarnings('2026-11-10', '2026-12-05', '2026-12');
    expect(origPrior).toHaveLength(1);
    expect(origPrior[0]?.monthYm).toBe('2026-11');
    expect(origPrior[0]?.message).toContain('Affects prior month Nov 2026');

    const newPrior = getEditClosedMonthWarnings('2026-12-05', '2026-10-20', '2026-12');
    expect(newPrior).toHaveLength(1);
    expect(newPrior[0]?.monthYm).toBe('2026-10');
    expect(newPrior[0]?.message).toContain('Affects prior month Oct 2026');
  });

  it('deduplicates same prior month and sorts multiple prior months chronologically', () => {
    const sameMonth = getEditClosedMonthWarnings('2026-11-01', '2026-11-28', '2026-12');
    expect(sameMonth).toHaveLength(1);
    expect(sameMonth[0]?.monthYm).toBe('2026-11');

    const twoMonths = getEditClosedMonthWarnings('2026-11-15', '2026-09-12', '2026-12');
    expect(twoMonths.map((w) => w.monthYm)).toEqual(['2026-09', '2026-11']);
  });

  it('returns empty array when dates are in the current month or invalid', () => {
    expect(getEditClosedMonthWarnings('2026-12-01', '2026-12-20', '2026-12')).toEqual([]);
    expect(getMutationClosedMonthWarnings([null, undefined, 'invalid'], '2026-12')).toEqual([]);
  });
});

describe('maintenance_refund edit lock & retired-category retention', () => {
  it('detects maintenance_refund transactions', () => {
    expect(isMaintenanceRefundTransaction({ category_slug: 'maintenance_refund' })).toBe(true);
    expect(isMaintenanceRefundTransaction({ category_slug: 'water_tanker' })).toBe(false);
    expect(isMaintenanceRefundTransaction({ category_slug: null })).toBe(false);
    expect(isMaintenanceRefundTransaction(null)).toBe(false);
  });

  it('retains current retired category while hiding other inactive categories and maintenance_refund', () => {
    const debitOptions = filterSelectableEditCategories(
      SAMPLE_CATEGORIES,
      'debit',
      CAT_RETIRED_DEBIT_1,
    );
    expect(debitOptions.map((c) => c.id)).toEqual([CAT_WATER_TANKER, CAT_RETIRED_DEBIT_1]);

    const debitWithoutRetired = filterSelectableEditCategories(
      SAMPLE_CATEGORIES,
      'debit',
      CAT_WATER_TANKER,
    );
    expect(debitWithoutRetired.map((c) => c.id)).toEqual([CAT_WATER_TANKER]);
  });

  it('blocks editing maintenance_refund rows and blocks converting to maintenance_refund', () => {
    const refundEdit = buildEditTransactionPayload({
      transaction: {
        category_id: CAT_REFUND,
        category_slug: 'maintenance_refund',
        deleted_at: null,
      },
      draft: {
        type: 'debit',
        transfer_direction: 'cash_to_bank',
        payment_mode: 'upi_bank',
        category_id: CAT_WATER_TANKER,
        amount_inr: '2000',
        description: 'Attempted refund edit',
        transaction_date: '2026-12-10',
        reason: 'Trying to edit refund',
      },
      categories: SAMPLE_CATEGORIES,
      settings: SAMPLE_SETTINGS,
      todayIst: '2026-12-20',
      allocations: [],
      allocationError: null,
      isLoadingAllocations: false,
    });
    expect(refundEdit.ok).toBe(false);
    if (!refundEdit.ok) {
      expect(refundEdit.message).toBe(MAINTENANCE_REFUND_EDIT_LOCK_MESSAGE);
    }

    const convertToRefund = buildEditTransactionPayload({
      transaction: {
        category_id: CAT_WATER_TANKER,
        category_slug: 'water_tanker',
        deleted_at: null,
      },
      draft: {
        type: 'debit',
        transfer_direction: 'cash_to_bank',
        payment_mode: 'cash',
        category_id: CAT_REFUND,
        amount_inr: '1500',
        description: 'Convert to refund',
        transaction_date: '2026-12-10',
        reason: 'Convert',
      },
      categories: SAMPLE_CATEGORIES,
      settings: SAMPLE_SETTINGS,
      todayIst: '2026-12-20',
      allocations: [],
      allocationError: null,
      isLoadingAllocations: false,
    });
    expect(convertToRefund.ok).toBe(false);
    if (!convertToRefund.ok) {
      expect(convertToRefund.fieldErrors.category_id).toBeDefined();
    }
  });

  it('permits retaining a retired category on edit but rejects switching to another retired category', () => {
    const retainRetired = buildEditTransactionPayload({
      transaction: {
        category_id: CAT_RETIRED_DEBIT_1,
        category_slug: 'retired_debit_1',
        deleted_at: null,
      },
      draft: {
        type: 'debit',
        transfer_direction: 'cash_to_bank',
        payment_mode: 'cash',
        category_id: CAT_RETIRED_DEBIT_1,
        amount_inr: '1250.50',
        description: 'Updated description',
        transaction_date: '2026-12-10',
        reason: 'Fixed typo in description',
      },
      categories: SAMPLE_CATEGORIES,
      settings: SAMPLE_SETTINGS,
      todayIst: '2026-12-20',
      allocations: [],
      allocationError: null,
      isLoadingAllocations: false,
    });
    expect(retainRetired.ok).toBe(true);
    if (retainRetired.ok) {
      expect(retainRetired.fields.category_id).toBe(CAT_RETIRED_DEBIT_1);
      expect(retainRetired.fields.amount_paise).toBe(125_050);
    }

    const switchToOtherRetired = buildEditTransactionPayload({
      transaction: {
        category_id: CAT_RETIRED_DEBIT_1,
        category_slug: 'retired_debit_1',
        deleted_at: null,
      },
      draft: {
        type: 'debit',
        transfer_direction: 'cash_to_bank',
        payment_mode: 'cash',
        category_id: CAT_RETIRED_DEBIT_2,
        amount_inr: '1250.50',
        description: 'Switch retired',
        transaction_date: '2026-12-10',
        reason: 'Switching category',
      },
      categories: SAMPLE_CATEGORIES,
      settings: SAMPLE_SETTINGS,
      todayIst: '2026-12-20',
      allocations: [],
      allocationError: null,
      isLoadingAllocations: false,
    });
    expect(switchToOtherRetired.ok).toBe(false);
    if (!switchToOtherRetired.ok) {
      expect(switchToOtherRetired.fieldErrors.category_id).toBeDefined();
    }
  });
});

describe('creditBackTransactionAllocationsToOpenDues', () => {
  const baseOpenDues: FlatOpenDueDto[] = [
    {
      flat_id: FLAT_101_ID,
      billing_month: '2026-10',
      due_paise: 200_000,
      net_paid_paise: 200_000,
      pending_paise: 0,
      is_vacant: false,
      is_exempt: false,
    },
    {
      flat_id: FLAT_101_ID,
      billing_month: '2026-11',
      due_paise: 200_000,
      net_paid_paise: 150_000,
      pending_paise: 50_000,
      is_vacant: false,
      is_exempt: false,
    },
    {
      flat_id: FLAT_101_ID,
      billing_month: '2026-12',
      due_paise: 0,
      net_paid_paise: 0,
      pending_paise: 0,
      is_vacant: true,
      is_exempt: true,
    },
  ];

  it('credits back existing allocations for the selected flat so editing does not over-allocate', () => {
    const existingAllocations = [
      { flat_id: FLAT_101_ID, billing_month: '2026-10', amount_paise: 200_000 },
      { flat_id: FLAT_101_ID, billing_month: '2026-11', amount_paise: 100_000 },
    ];

    const adjusted = creditBackTransactionAllocationsToOpenDues(
      baseOpenDues,
      existingAllocations,
      FLAT_101_ID,
    );

    expect(adjusted[0]).toMatchObject({
      billing_month: '2026-10',
      net_paid_paise: 0,
      pending_paise: 200_000,
    });
    expect(adjusted[1]).toMatchObject({
      billing_month: '2026-11',
      net_paid_paise: 50_000,
      pending_paise: 150_000,
    });
    expect(adjusted[2]).toMatchObject({
      billing_month: '2026-12',
      pending_paise: 0,
      is_exempt: true,
    });

    // Now re-splitting ₹3,500 across Oct + Nov succeeds cleanly without over-allocation
    const split = splitMaintenanceAllocations({
      amountPaise: 350_000,
      spokenMonths: [],
      openDues: adjusted,
      currentIstMonth: '2026-12',
    });
    expect(split.allocations).toEqual([
      { flat_id: FLAT_101_ID, billing_month: '2026-10', amount_paise: 200_000 },
      { flat_id: FLAT_101_ID, billing_month: '2026-11', amount_paise: 150_000 },
    ]);
  });

  it('does not credit back allocations belonging to a different flat', () => {
    const existingAllocations = [
      { flat_id: FLAT_102_ID, billing_month: '2026-10', amount_paise: 200_000 },
    ];

    const adjusted = creditBackTransactionAllocationsToOpenDues(
      baseOpenDues,
      existingAllocations,
      FLAT_101_ID,
    );
    expect(adjusted).toEqual(baseOpenDues);
  });
});

describe('buildEditTransactionPayload validation & RPC wrappers', () => {
  it('requires a non-empty audit reason and builds transfer payloads cleanly', () => {
    const missingReason = buildEditTransactionPayload({
      transaction: { category_id: null, category_slug: null, deleted_at: null },
      draft: {
        type: 'transfer',
        transfer_direction: 'bank_to_cash',
        payment_mode: 'cash',
        category_id: '',
        amount_inr: '5000',
        description: 'ATM withdrawal',
        transaction_date: '2026-12-10',
        reason: '   ',
      },
      categories: SAMPLE_CATEGORIES,
      settings: SAMPLE_SETTINGS,
      todayIst: '2026-12-20',
      allocations: [],
      allocationError: null,
      isLoadingAllocations: false,
    });
    expect(missingReason.ok).toBe(false);
    if (!missingReason.ok) {
      expect(missingReason.fieldErrors.reason).toBeDefined();
    }

    const validTransfer = buildEditTransactionPayload({
      transaction: {
        category_id: CAT_WATER_TANKER,
        category_slug: 'water_tanker',
        deleted_at: null,
      },
      draft: {
        type: 'transfer',
        transfer_direction: 'bank_to_cash',
        payment_mode: 'cash',
        category_id: CAT_WATER_TANKER,
        amount_inr: '30000',
        description: '  ATM withdrawal  ',
        transaction_date: '2026-12-10',
        reason: '  Was actually a bank-to-cash withdrawal  ',
      },
      categories: SAMPLE_CATEGORIES,
      settings: SAMPLE_SETTINGS,
      todayIst: '2026-12-20',
      allocations: [],
      allocationError: null,
      isLoadingAllocations: false,
    });
    expect(validTransfer.ok).toBe(true);
    if (validTransfer.ok) {
      expect(validTransfer.fields).toEqual({
        type: 'transfer',
        transfer_direction: 'bank_to_cash',
        payment_mode: null,
        amount_paise: 3_000_000,
        category_id: null,
        description: 'ATM withdrawal',
        transaction_date: '2026-12-10',
      });
      expect(validTransfer.reason).toBe('Was actually a bank-to-cash withdrawal');
      expect(validTransfer.isHighAmount).toBe(true);
    }
  });

  it('calls the locked RPC names and maps 40001 version conflicts consistently', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: { id: TX_ID, version: 3 }, error: null });
    const supabase: RpcClientLike = { rpc };

    const editRes = await adminEditTransaction(supabase, {
      transactionId: TX_ID,
      fields: {
        type: 'debit',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_paise: 150_000,
        category_id: CAT_WATER_TANKER,
        description: 'Tanker bill',
        transaction_date: '2026-12-10',
      },
      allocations: [],
      reason: 'Fixed amount',
      expectedVersion: 2,
    });
    expect(editRes.ok).toBe(true);
    expect(rpc).toHaveBeenCalledWith('admin_edit_transaction', {
      p_transaction_id: TX_ID,
      p_fields: {
        type: 'debit',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_paise: 150_000,
        category_id: CAT_WATER_TANKER,
        description: 'Tanker bill',
        transaction_date: '2026-12-10',
      },
      p_allocations: [],
      p_reason: 'Fixed amount',
      p_expected_version: 2,
    });

    await adminSoftDeleteTransaction(supabase, {
      transactionId: TX_ID,
      reason: 'Duplicate entry',
      expectedVersion: 3,
    });
    expect(rpc).toHaveBeenCalledWith('admin_soft_delete_transaction', {
      p_transaction_id: TX_ID,
      p_reason: 'Duplicate entry',
      p_expected_version: 3,
    });

    await adminRestoreTransaction(supabase, {
      transactionId: TX_ID,
      reason: 'Confirmed valid',
      expectedVersion: 4,
    });
    expect(rpc).toHaveBeenCalledWith('admin_restore_transaction', {
      p_transaction_id: TX_ID,
      p_reason: 'Confirmed valid',
      p_expected_version: 4,
    });

    rpc.mockResolvedValueOnce({
      data: null,
      error: { code: '40001', message: 'Version mismatch' },
    });
    const flagRes = await flagTransaction(supabase, {
      transactionId: TX_ID,
      flagNote: 'Check receipt',
      expectedVersion: 4,
    });
    expect(flagRes).toEqual({
      ok: false,
      isVersionConflict: true,
      message: VERSION_CONFLICT_MESSAGE,
    });
    expect(rpc).toHaveBeenCalledWith('flag_transaction', {
      p_transaction_id: TX_ID,
      p_flag_note: 'Check receipt',
      p_expected_version: 4,
    });
  });
});
