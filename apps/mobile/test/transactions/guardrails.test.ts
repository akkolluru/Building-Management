import type { CategoryRow, FlatOpenDueDto } from '@repo/shared';
import { describe, expect, it } from 'vitest';
import type { LedgerItemDto } from '../../src/data/rpc-parsers.js';
import {
  buildCreateTransactionPayload,
  computeMaintenanceAllocationPreview,
  DEACTIVATED_CATEGORY_WARNING_LABEL,
  evaluateHighAmountGuardrail,
  findNearDuplicateTransaction,
  getAllowedTransactionDateBounds,
  getSelectableCategories,
  isCategoryDeactivated,
  stepTransactionDate,
  validateInrAmountInput,
  validateTransactionDateForRole,
} from '../../src/transactions/guardrails.js';

const FLAT_101_ID = '11111111-1111-4111-8111-111111111111';
const CAT_MAINT_ID = '22222222-2222-4222-8222-222222222222';
const CAT_REPAIR_ID = '33333333-3333-4333-8333-333333333333';
const CAT_REFUND_ID = '44444444-4444-4444-8444-444444444444';
const CAT_INACTIVE_ID = '55555555-5555-4555-8555-555555555555';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const SAMPLE_CATEGORIES: CategoryRow[] = [
  {
    id: CAT_MAINT_ID,
    slug: 'monthly_maintenance',
    name: 'Monthly Maintenance',
    kind: 'credit',
    is_system: true,
    is_active: true,
    sort_order: 1,
  },
  {
    id: CAT_REPAIR_ID,
    slug: 'repairs',
    name: 'Repairs & Plumbing',
    kind: 'debit',
    is_system: false,
    is_active: true,
    sort_order: 2,
  },
  {
    id: CAT_REFUND_ID,
    slug: 'maintenance_refund',
    name: 'Maintenance Refund',
    kind: 'debit',
    is_system: true,
    is_active: true,
    sort_order: 3,
  },
  {
    id: CAT_INACTIVE_ID,
    slug: 'old_misc',
    name: 'Old Misc Expense',
    kind: 'debit',
    is_system: false,
    is_active: false,
    sort_order: 4,
  },
];

describe('validateInrAmountInput', () => {
  it('converts exact decimal INR strings to integer paise', () => {
    expect(validateInrAmountInput('2500')).toEqual({ ok: true, paise: 250000 });
    expect(validateInrAmountInput('1250.5')).toEqual({ ok: true, paise: 125050 });
    expect(validateInrAmountInput('99.05')).toEqual({ ok: true, paise: 9905 });
    expect(validateInrAmountInput('0.01')).toEqual({ ok: true, paise: 1 });
  });

  it('rejects >2 decimal places, zero, negative, empty, and amounts above MAX_AMOUNT_PAISE', () => {
    const threeDecimals = validateInrAmountInput('100.123');
    expect(threeDecimals.ok).toBe(false);
    if (!threeDecimals.ok) expect(threeDecimals.code).toBe('INVALID_MONEY_FORMAT');

    const zero = validateInrAmountInput('0');
    expect(zero.ok).toBe(false);
    if (!zero.ok) expect(zero.code).toBe('AMOUNT_OUT_OF_RANGE');

    const negative = validateInrAmountInput('-500');
    expect(negative.ok).toBe(false);
    if (!negative.ok) expect(negative.code).toBe('INVALID_MONEY_FORMAT');

    const tooLarge = validateInrAmountInput('10000000.01');
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) expect(tooLarge.code).toBe('AMOUNT_OUT_OF_RANGE');

    const empty = validateInrAmountInput('   ');
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.code).toBe('EMPTY');
  });
});

describe('7-day grace IST date bounds (Treasurer vs Admin)', () => {
  it('allows previous month for Treasurer on day 7 of the month', () => {
    const bounds = getAllowedTransactionDateBounds('treasurer', '2026-12-07', '2026-04-01');
    expect(bounds).toEqual({
      minDate: '2026-11-01',
      maxDate: '2026-12-07',
      isGraceWindowActive: true,
    });

    expect(
      validateTransactionDateForRole('2026-11-15', 'treasurer', '2026-12-07', '2026-04-01').ok,
    ).toBe(true);
    expect(
      validateTransactionDateForRole('2026-10-31', 'treasurer', '2026-12-07', '2026-04-01').ok,
    ).toBe(false);
  });

  it('restricts Treasurer strictly to current month starting on day 8', () => {
    const bounds = getAllowedTransactionDateBounds('treasurer', '2026-12-08', '2026-04-01');
    expect(bounds).toEqual({
      minDate: '2026-12-01',
      maxDate: '2026-12-08',
      isGraceWindowActive: false,
    });

    expect(
      validateTransactionDateForRole('2026-11-30', 'treasurer', '2026-12-08', '2026-04-01').ok,
    ).toBe(false);
    expect(
      validateTransactionDateForRole('2026-12-01', 'treasurer', '2026-12-08', '2026-04-01').ok,
    ).toBe(true);
  });

  it('clamps Treasurer grace window to opening_balance_date when inception is mid-month', () => {
    const bounds = getAllowedTransactionDateBounds('treasurer', '2026-12-05', '2026-11-15');
    expect(bounds.minDate).toBe('2026-11-15');
  });

  it('allows Admin to backdate all the way to opening_balance_date, never future', () => {
    const bounds = getAllowedTransactionDateBounds('admin', '2026-12-20', '2026-04-01');
    expect(bounds).toEqual({
      minDate: '2026-04-01',
      maxDate: '2026-12-20',
      isGraceWindowActive: false,
    });

    expect(
      validateTransactionDateForRole('2026-04-01', 'admin', '2026-12-20', '2026-04-01').ok,
    ).toBe(true);
    expect(
      validateTransactionDateForRole('2026-12-21', 'admin', '2026-12-20', '2026-04-01').ok,
    ).toBe(false);
  });

  it('steps date within allowed bounds without overflowing', () => {
    const bounds = getAllowedTransactionDateBounds('treasurer', '2026-12-08', '2026-04-01');
    expect(stepTransactionDate('2026-12-01', -1, bounds)).toBe('2026-12-01');
    expect(stepTransactionDate('2026-12-08', 1, bounds)).toBe('2026-12-08');
    expect(stepTransactionDate('2026-12-05', -2, bounds)).toBe('2026-12-03');
  });
});

describe('High-amount & 24h near-duplicate guardrails', () => {
  it('triggers high-amount warning at or above threshold (default ₹25,000)', () => {
    expect(evaluateHighAmountGuardrail(2_499_999).triggered).toBe(false);
    expect(evaluateHighAmountGuardrail(2_500_000).triggered).toBe(true);
    expect(evaluateHighAmountGuardrail(5_000_000, 5_000_000).triggered).toBe(true);
    expect(evaluateHighAmountGuardrail(4_999_999, 5_000_000).triggered).toBe(false);
  });

  it('detects active 24h near-duplicate and ignores deleted or >24h old entries', () => {
    const baseItem: LedgerItemDto = {
      id: '99999999-9999-4999-8999-999999999999',
      client_request_id: '88888888-8888-4888-8888-888888888888',
      type: 'debit',
      transfer_direction: null,
      payment_mode: 'cash',
      amount_paise: 150000,
      category_id: CAT_REPAIR_ID,
      category_slug: 'repairs',
      category_name: 'Repairs & Plumbing',
      category_kind: 'debit',
      description: 'Pump valve replacement',
      transaction_date: '2026-12-20',
      receipt_storage_path: null,
      ai_parse_log_id: null,
      ai_parse_entry_index: null,
      is_flagged: false,
      flag_note: null,
      flagged_by: null,
      flagged_at: null,
      deleted_at: null,
      version: 1,
      created_by: USER_ID,
      created_at: '2026-12-20T06:00:00.000Z',
      updated_by: USER_ID,
      updated_at: '2026-12-20T06:00:00.000Z',
      allocations: [],
    };

    const hit = findNearDuplicateTransaction(
      {
        amount_paise: 150000,
        type: 'debit',
        payment_mode: 'cash',
        transaction_date: '2026-12-20',
      },
      [baseItem],
      '2026-12-20T18:00:00.000Z',
    );
    expect(hit.isDuplicate).toBe(true);
    expect(hit.match?.id).toBe(baseItem.id);

    const tooOld = findNearDuplicateTransaction(
      {
        amount_paise: 150000,
        type: 'debit',
        payment_mode: 'cash',
        transaction_date: '2026-12-20',
      },
      [baseItem],
      '2026-12-21T07:00:00.000Z',
    );
    expect(tooOld.isDuplicate).toBe(false);

    const deleted = findNearDuplicateTransaction(
      {
        amount_paise: 150000,
        type: 'debit',
        payment_mode: 'cash',
        transaction_date: '2026-12-20',
      },
      [{ ...baseItem, deleted_at: '2026-12-20T07:00:00.000Z' }],
      '2026-12-20T18:00:00.000Z',
    );
    expect(deleted.isDuplicate).toBe(false);
  });
});

describe('Maintenance allocation preview', () => {
  const openDues: FlatOpenDueDto[] = [
    {
      flat_id: FLAT_101_ID,
      billing_month: '2026-11',
      due_paise: 250000,
      net_paid_paise: 0,
      pending_paise: 250000,
      is_vacant: false,
      is_exempt: false,
    },
    {
      flat_id: FLAT_101_ID,
      billing_month: '2026-12',
      due_paise: 250000,
      net_paid_paise: 0,
      pending_paise: 250000,
      is_vacant: false,
      is_exempt: false,
    },
  ];

  it('produces a clean default FIFO summary', () => {
    const result = computeMaintenanceAllocationPreview({
      flatNumber: '101',
      amountPaise: 500000,
      openDues,
      currentIstMonth: '2026-12',
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.summaryText).toBe('Flat 101 · Nov 2026 (₹2,500) + Dec 2026 (₹2,500)');
      expect(result.skippedArrearsHints).toEqual([]);
    }
  });

  it('produces a calm non-blocking amber hint when explicit month selection skips older unpaid arrears', () => {
    const result = computeMaintenanceAllocationPreview({
      flatNumber: '201',
      amountPaise: 250000,
      openDues,
      currentIstMonth: '2026-12',
      selectedMonths: ['2026-12'],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.allocations).toEqual([
        { flat_id: FLAT_101_ID, billing_month: '2026-12', amount_paise: 250000 },
      ]);
      expect(result.skippedArrearsHints).toEqual([
        'Note: Flat 201 still has ₹2,500 unpaid for Nov 2026',
      ]);
    }
  });

  it('returns blocking ALLOCATION_HORIZON_EXCEEDED error for an exempt flat with ₹0 due', () => {
    const exemptDues: FlatOpenDueDto[] = [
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

    const result = computeMaintenanceAllocationPreview({
      flatNumber: '102',
      amountPaise: 250000,
      openDues: exemptDues,
      currentIstMonth: '2026-12',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('ALLOCATION_HORIZON_EXCEEDED');
      expect(result.errorMessage).toContain('12-month advance limit');
    }
  });
});

describe('Transfer mode & category selection helpers', () => {
  it('excludes maintenance_refund and inactive categories from selectable list', () => {
    const debitCats = getSelectableCategories(SAMPLE_CATEGORIES, 'debit');
    expect(debitCats.map((c) => c.slug)).toEqual(['repairs']);
    expect(isCategoryDeactivated(CAT_INACTIVE_ID, SAMPLE_CATEGORIES)).toBe(true);
    expect(isCategoryDeactivated(CAT_REPAIR_ID, SAMPLE_CATEGORIES)).toBe(false);
  });

  it('clears payment_mode, category_id, and allocations for transfer transactions', () => {
    const built = buildCreateTransactionPayload({
      form: {
        type: 'transfer',
        transferDirection: 'cash_to_bank',
        paymentMode: 'cash',
        amountInput: '10000',
        categoryId: CAT_REPAIR_ID,
        description: 'Deposit cash to society bank account',
        transactionDate: '2026-12-20',
        flatId: FLAT_101_ID,
        allocations: [{ flat_id: FLAT_101_ID, billing_month: '2026-12', amount_paise: 1000000 }],
      },
      categories: SAMPLE_CATEGORIES,
      role: 'treasurer',
      todayIst: '2026-12-20',
      openingBalanceDate: '2026-04-01',
    });

    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.p_fields).toEqual({
        type: 'transfer',
        transfer_direction: 'cash_to_bank',
        payment_mode: null,
        amount_paise: 1000000,
        category_id: null,
        description: 'Deposit cash to society bank account',
        transaction_date: '2026-12-20',
        receipt_storage_path: null,
      });
      expect(built.p_allocations).toEqual([]);
    }
  });

  it('blocks deactivated category with "Tap to choose" message', () => {
    const built = buildCreateTransactionPayload({
      form: {
        type: 'debit',
        transferDirection: null,
        paymentMode: 'cash',
        amountInput: '500',
        categoryId: CAT_INACTIVE_ID,
        description: 'Misc',
        transactionDate: '2026-12-20',
        flatId: null,
        allocations: [],
      },
      categories: SAMPLE_CATEGORIES,
      role: 'treasurer',
      todayIst: '2026-12-20',
      openingBalanceDate: '2026-04-01',
    });

    expect(built.ok).toBe(false);
    if (!built.ok) {
      expect(built.fieldErrors.category).toContain(DEACTIVATED_CATEGORY_WARNING_LABEL);
    }
  });
});
