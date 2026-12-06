import { describe, expect, it } from 'vitest';
import {
  CalculatorError,
  computeClampedCollectionMetrics,
  computeFlatMaintenanceStatus,
  computeLiveBalances,
  computeMonthlySummary,
  splitMaintenanceAllocations,
  type BalanceTransactionInput,
  type OpenDueSlotInput,
  type SummaryAllocationInput,
  type SummaryCategoryInput,
  type SummaryTransactionInput,
} from '../src/calculators.js';

const FLAT_1 = '11111111-1111-4111-8111-111111111111';
const FLAT_2 = '22222222-2222-4222-8222-222222222222';
const CAT_MAINT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CAT_REFUND = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CAT_TANKER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const CATEGORIES: SummaryCategoryInput[] = [
  {
    id: CAT_MAINT,
    slug: 'monthly_maintenance',
    name: 'Monthly Maintenance',
    kind: 'credit',
    sort_order: 1,
  },
  {
    id: CAT_TANKER,
    slug: 'water_tanker',
    name: 'Water Tanker',
    kind: 'debit',
    sort_order: 2,
  },
  {
    id: CAT_REFUND,
    slug: 'maintenance_refund',
    name: 'Maintenance Refund',
    kind: 'debit',
    sort_order: 3,
  },
];

describe('computeLiveBalances', () => {
  it('computes cash, bank, total, and negative bucket flags accurately', () => {
    const transactions: BalanceTransactionInput[] = [
      // Pre-inception ignored
      {
        type: 'credit',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_paise: 999_999,
        transaction_date: '2026-11-14',
        deleted_at: null,
      },
      // Soft-deleted ignored
      {
        type: 'credit',
        transfer_direction: null,
        payment_mode: 'upi_bank',
        amount_paise: 500_000,
        transaction_date: '2026-11-16',
        deleted_at: '2026-11-17T00:00:00Z',
      },
      // Future after asOf ignored
      {
        type: 'credit',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_paise: 888_888,
        transaction_date: '2026-12-07',
        deleted_at: null,
      },
      // Cash credit +1000
      {
        type: 'credit',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_paise: 100_000,
        transaction_date: '2026-11-15',
        deleted_at: null,
      },
      // Bank credit +3000
      {
        type: 'credit',
        transfer_direction: null,
        payment_mode: 'upi_bank',
        amount_paise: 300_000,
        transaction_date: '2026-11-20',
        deleted_at: null,
      },
      // Cash -> Bank transfer 2000 (cash: 1000+1000-2000=0)
      {
        type: 'transfer',
        transfer_direction: 'cash_to_bank',
        payment_mode: null,
        amount_paise: 200_000,
        transaction_date: '2026-11-25',
        deleted_at: null,
      },
      // Cash debit -500 -> cash goes negative (-500)
      {
        type: 'debit',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_paise: 50_000,
        transaction_date: '2026-12-01',
        deleted_at: null,
      },
      // Bank debit -7000 -> bank goes negative (2000+3000+2000-7000=0; use 8000 -> -1000)
      {
        type: 'debit',
        transfer_direction: null,
        payment_mode: 'upi_bank',
        amount_paise: 800_000,
        transaction_date: '2026-12-02',
        deleted_at: null,
      },
      // Bank -> Cash transfer 100 (cash: -400, bank: -1100)
      {
        type: 'transfer',
        transfer_direction: 'bank_to_cash',
        payment_mode: null,
        amount_paise: 10_000,
        transaction_date: '2026-12-05',
        deleted_at: null,
      },
    ];

    const result = computeLiveBalances({
      openingCashPaise: 100_000,
      openingBankPaise: 200_000,
      openingBalanceDate: '2026-11-15',
      asOfDateIst: '2026-12-06',
      transactions,
    });

    expect(result).toEqual({
      cash_paise: -40_000,
      bank_paise: -110_000,
      total_paise: -150_000,
      has_negative_cash: true,
      has_negative_bank: true,
      as_of_date: '2026-12-06',
    });
  });

  it('rejects negative opening balances', () => {
    expect(() =>
      computeLiveBalances({
        openingCashPaise: -1,
        openingBankPaise: 0,
        openingBalanceDate: '2026-11-01',
        asOfDateIst: '2026-12-01',
        transactions: [],
      }),
    ).toThrowError(CalculatorError);
  });
});

describe('computeFlatMaintenanceStatus and computeClampedCollectionMetrics', () => {
  it('computes orthogonal occupancy and payment status badges', () => {
    expect(computeFlatMaintenanceStatus({ duePaise: 0, netPaidPaise: 0, isVacant: true })).toEqual({
      status: 'Exempt',
      is_vacant: true,
      is_exempt: true,
      flat_collected_paise: 0,
      flat_pending_paise: 0,
    });

    expect(
      computeFlatMaintenanceStatus({ duePaise: 250_000, netPaidPaise: 250_000, isVacant: true }),
    ).toEqual({
      status: 'Paid',
      is_vacant: true,
      is_exempt: false,
      flat_collected_paise: 250_000,
      flat_pending_paise: 0,
    });

    expect(
      computeFlatMaintenanceStatus({ duePaise: 250_000, netPaidPaise: 100_000, isVacant: false }),
    ).toEqual({
      status: 'Partial',
      is_vacant: false,
      is_exempt: false,
      flat_collected_paise: 100_000,
      flat_pending_paise: 150_000,
    });

    expect(
      computeFlatMaintenanceStatus({ duePaise: 250_000, netPaidPaise: 0, isVacant: false }),
    ).toEqual({
      status: 'Pending',
      is_vacant: false,
      is_exempt: false,
      flat_collected_paise: 0,
      flat_pending_paise: 250_000,
    });

    expect(() =>
      computeFlatMaintenanceStatus({ duePaise: -1, netPaidPaise: 0, isVacant: false }),
    ).toThrowError(CalculatorError);
  });

  it('clamps collection metrics and matches PostgreSQL half-away-from-zero rounding', () => {
    expect(
      computeClampedCollectionMetrics([
        { duePaise: 0, netPaidPaise: 0 },
        { duePaise: 0, netPaidPaise: 0 },
      ]),
    ).toEqual({
      total_due_paise: 0,
      total_collected_paise: 0,
      total_pending_dues_paise: 0,
      collection_rate_percent: null,
    });

    // 1 / 2000 = 0.05% -> rounds half-away-from-zero to 0.1%
    expect(computeClampedCollectionMetrics([{ duePaise: 2000, netPaidPaise: 1 }])).toEqual({
      total_due_paise: 2000,
      total_collected_paise: 1,
      total_pending_dues_paise: 1999,
      collection_rate_percent: 0.1,
    });

    // Clamps negative and overpaid rows defensively
    expect(
      computeClampedCollectionMetrics([
        { duePaise: 100_000, netPaidPaise: 150_000 },
        { duePaise: 200_000, netPaidPaise: -10_000 },
      ]),
    ).toEqual({
      total_due_paise: 300_000,
      total_collected_paise: 100_000,
      total_pending_dues_paise: 200_000,
      collection_rate_percent: 33.3,
    });

    expect(() =>
      computeClampedCollectionMetrics([{ duePaise: -10, netPaidPaise: 0 }]),
    ).toThrowError(CalculatorError);
  });
});

describe('computeMonthlySummary', () => {
  const transactions: SummaryTransactionInput[] = [
    // Pre-inception ignored
    {
      id: 'tx-pre',
      type: 'credit',
      transfer_direction: null,
      payment_mode: 'cash',
      amount_paise: 500_000,
      category_id: CAT_MAINT,
      transaction_date: '2026-11-10',
      deleted_at: null,
    },
    // Soft-deleted ignored
    {
      id: 'tx-del',
      type: 'debit',
      transfer_direction: null,
      payment_mode: 'cash',
      amount_paise: 99_999,
      category_id: CAT_TANKER,
      transaction_date: '2026-11-20',
      deleted_at: '2026-11-21T00:00:00Z',
    },
    // Nov partial inception: Flat 1 pays Nov (250k) + Dec advance (250k) in cash
    {
      id: 'tx-nov-adv',
      type: 'credit',
      transfer_direction: null,
      payment_mode: 'cash',
      amount_paise: 500_000,
      category_id: CAT_MAINT,
      transaction_date: '2026-11-16',
      deleted_at: null,
    },
    // Nov expense: water tanker 120k bank
    {
      id: 'tx-nov-exp',
      type: 'debit',
      transfer_direction: null,
      payment_mode: 'upi_bank',
      amount_paise: 120_000,
      category_id: CAT_TANKER,
      transaction_date: '2026-11-22',
      deleted_at: null,
    },
    // Nov transfer: Cash -> Bank 100k
    {
      id: 'tx-nov-xfer',
      type: 'transfer',
      transfer_direction: 'cash_to_bank',
      payment_mode: null,
      amount_paise: 100_000,
      category_id: null,
      transaction_date: '2026-11-25',
      deleted_at: null,
    },
    // Dec: Flat 2 pays Nov arrear (250k) + Dec (250k) + Jan advance (250k) via UPI
    {
      id: 'tx-dec-multi',
      type: 'credit',
      transfer_direction: null,
      payment_mode: 'upi_bank',
      amount_paise: 750_000,
      category_id: CAT_MAINT,
      transaction_date: '2026-12-05',
      deleted_at: null,
    },
    // Dec: Maintenance refund for Flat 1's Dec (100k) in cash
    {
      id: 'tx-dec-refund',
      type: 'debit',
      transfer_direction: null,
      payment_mode: 'cash',
      amount_paise: 100_000,
      category_id: CAT_REFUND,
      transaction_date: '2026-12-10',
      deleted_at: null,
    },
    // Dec: Transfer Bank -> Cash 50k
    {
      id: 'tx-dec-xfer',
      type: 'transfer',
      transfer_direction: 'bank_to_cash',
      payment_mode: null,
      amount_paise: 50_000,
      category_id: null,
      transaction_date: '2026-12-12',
      deleted_at: null,
    },
    // Jan: Late payment for Dec (50k)
    {
      id: 'tx-jan-late',
      type: 'credit',
      transfer_direction: null,
      payment_mode: 'cash',
      amount_paise: 50_000,
      category_id: CAT_MAINT,
      transaction_date: '2027-01-03',
      deleted_at: null,
    },
  ];

  const allocations: SummaryAllocationInput[] = [
    // Allocation linked to soft-deleted tx ignored
    { transaction_id: 'tx-del', billing_month: '2026-11', amount_paise: 99_999 },
    // Nov tx allocations
    { transaction_id: 'tx-nov-adv', billing_month: '2026-11', amount_paise: 250_000 },
    { transaction_id: 'tx-nov-adv', billing_month: '2026-12', amount_paise: 250_000 },
    // Dec tx allocations (250k for Nov arrear, 250k for Dec, 250k for Jan advance)
    { transaction_id: 'tx-dec-multi', billing_month: '2026-11', amount_paise: 250_000 },
    { transaction_id: 'tx-dec-multi', billing_month: '2026-12', amount_paise: 250_000 },
    { transaction_id: 'tx-dec-multi', billing_month: '2027-01', amount_paise: 250_000 },
    // Dec refund allocation (-100k for Dec)
    { transaction_id: 'tx-dec-refund', billing_month: '2026-12', amount_paise: -100_000 },
    // Jan late payment for Dec (+50k for Dec)
    { transaction_id: 'tx-jan-late', billing_month: '2026-12', amount_paise: 50_000 },
  ];

  it('rejects pre-inception months and validates opening balances', () => {
    expect(() =>
      computeMonthlySummary({
        month: '2026-10',
        openingCashPaise: 100_000,
        openingBankPaise: 200_000,
        openingBalanceDate: '2026-11-15',
        transactions,
        allocations,
        categories: CATEGORIES,
      }),
    ).toThrowError(CalculatorError);

    expect(() =>
      computeMonthlySummary({
        month: '2026-11',
        openingCashPaise: -1,
        openingBankPaise: 0,
        openingBalanceDate: '2026-11-15',
        transactions: [],
        allocations: [],
        categories: CATEGORIES,
      }),
    ).toThrowError(CalculatorError);

    expect(() =>
      computeMonthlySummary({
        month: '2026-11',
        openingCashPaise: 0,
        openingBankPaise: -1,
        openingBalanceDate: '2026-11-15',
        transactions: [],
        allocations: [],
        categories: CATEGORIES,
      }),
    ).toThrowError(CalculatorError);
  });

  it('computes partial inception, month-to-month continuity, and exact refund/arrears reconciliation', () => {
    const nov = computeMonthlySummary({
      month: '2026-11',
      openingCashPaise: 100_000,
      openingBankPaise: 300_000,
      openingBalanceDate: '2026-11-15',
      transactions,
      allocations,
      categories: CATEGORIES,
      postMonthAdjustmentsDetected: false,
    });

    expect(nov.is_partial_inception).toBe(true);
    expect(nov.period_start_date).toBe('2026-11-15');
    expect(nov.period_end_date).toBe('2026-11-30');
    // Nov Cash: 100k + 500k - 100k(xfer) = 500k
    // Nov Bank: 300k - 120k + 100k(xfer) = 280k
    expect(nov.closing_cash_paise).toBe(500_000);
    expect(nov.closing_bank_paise).toBe(280_000);
    expect(nov.closing_total_paise).toBe(780_000);
    expect(nov.post_month_adjustments_detected).toBe(false);

    const dec = computeMonthlySummary({
      month: '2026-12',
      openingCashPaise: 100_000,
      openingBankPaise: 300_000,
      openingBalanceDate: '2026-11-15',
      transactions,
      allocations,
      categories: CATEGORIES,
    });

    expect(dec.is_partial_inception).toBe(false);
    // Continuity invariant: Dec Opening == Nov Closing
    expect(dec.opening_cash_paise).toBe(nov.closing_cash_paise);
    expect(dec.opening_bank_paise).toBe(nov.closing_bank_paise);
    expect(dec.post_month_adjustments_detected).toBeNull();

    // Dec Cash: 500k - 100k(refund) + 50k(xfer) = 450k
    // Dec Bank: 280k + 750k - 50k(xfer) = 980k
    expect(dec.closing_cash_paise).toBe(450_000);
    expect(dec.closing_bank_paise).toBe(980_000);

    // Closed-basis reconciliation for Dec:
    // Cash maintenance credits = 750k, refunds = 100k -> net cash maint = 650k
    // In-month for Dec = 250k - 100k = 150k
    // In-month for prior (Nov) = 250k; for future (Jan) = 250k -> in_month_for_other = 500k
    // Prior month (Nov) for Dec = 250k; future month (Jan) for Dec = 50k -> other_for_month = 300k
    // Table net collected for Dec = 150k + 300k = 450k
    expect(dec.reconciliation).toEqual({
      cash_maintenance_credits_paise: 750_000,
      cash_maintenance_refunds_paise: 100_000,
      net_cash_maintenance_paise: 650_000,
      in_month_for_month_net_paise: 150_000,
      in_month_for_other_months_net_paise: 500_000,
      in_month_for_prior_months_net_paise: 250_000,
      in_month_for_future_months_net_paise: 250_000,
      other_months_for_month_net_paise: 300_000,
      prior_months_for_month_net_paise: 250_000,
      future_months_for_month_net_paise: 50_000,
      table_net_collected_paise: 450_000,
    });
    expect(
      dec.reconciliation.net_cash_maintenance_paise -
        dec.reconciliation.in_month_for_other_months_net_paise +
        dec.reconciliation.other_months_for_month_net_paise,
    ).toBe(dec.reconciliation.table_net_collected_paise);
  });

  it('handles exact monthStartDate inception, carried negative balances, and equal sort_order tie-break', () => {
    const tiedCategories: SummaryCategoryInput[] = [
      ...CATEGORIES,
      {
        id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        slug: 'electricity',
        name: 'Electricity',
        kind: 'debit',
        sort_order: 2, // tied with water_tanker
      },
    ];

    const dec = computeMonthlySummary({
      month: '2026-12',
      openingCashPaise: 50_000,
      openingBankPaise: 50_000,
      openingBalanceDate: '2026-12-01',
      transactions: [
        {
          id: 'tx-unknown-cat',
          type: 'credit',
          transfer_direction: null,
          payment_mode: 'cash',
          amount_paise: 10_000,
          category_id: 'unknown-cat',
          transaction_date: '2026-12-01',
          deleted_at: null,
        },
        {
          id: 'tx-known-cat',
          type: 'debit',
          transfer_direction: null,
          payment_mode: 'cash',
          amount_paise: 80_000, // drives Dec closing cash to -20k
          category_id: CAT_TANKER,
          transaction_date: '2026-12-02',
          deleted_at: null,
        },
        {
          id: 'tx-tied-cat',
          type: 'debit',
          transfer_direction: null,
          payment_mode: 'upi_bank',
          amount_paise: 20_000,
          category_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          transaction_date: '2026-12-03',
          deleted_at: null,
        },
      ],
      allocations: [],
      categories: tiedCategories,
    });

    expect(dec.is_partial_inception).toBe(false);
    expect(dec.opening_cash_paise).toBe(50_000);
    expect(dec.closing_cash_paise).toBe(-20_000);
    expect(dec.category_totals.map((c) => c.slug)).toEqual(['electricity', 'water_tanker']);

    // Jan carries forward negative opening cash (-20k) cleanly
    const jan = computeMonthlySummary({
      month: '2027-01',
      openingCashPaise: 50_000,
      openingBankPaise: 50_000,
      openingBalanceDate: '2026-12-01',
      transactions: [
        {
          id: 'tx-known-cat',
          type: 'debit',
          transfer_direction: null,
          payment_mode: 'cash',
          amount_paise: 80_000,
          category_id: CAT_TANKER,
          transaction_date: '2026-12-02',
          deleted_at: null,
        },
      ],
      allocations: [],
      categories: tiedCategories,
    });
    expect(jan.opening_cash_paise).toBe(-30_000);
  });
});

describe('splitMaintenanceAllocations', () => {
  const buildOpenDues = (
    overrides?: Partial<Record<string, Partial<OpenDueSlotInput>>>,
  ): OpenDueSlotInput[] => {
    const months = [
      '2026-10',
      '2026-11',
      '2026-12',
      '2027-01',
      '2027-02',
      '2027-03',
      '2027-04',
      '2027-05',
      '2027-06',
      '2027-07',
      '2027-08',
      '2027-09',
      '2027-10',
      '2027-11',
      '2027-12',
      '2028-01', // > +12m when currentIstMonth = 2026-12 -> ignored!
    ];
    return months.map((m) => ({
      flat_id: FLAT_1,
      billing_month: m,
      due_paise: 250_000,
      net_paid_paise: 0,
      is_exempt: false,
      ...(overrides?.[m] ?? {}),
    }));
  };

  it('allocates spoken months chronologically first, overflows FIFO then sequential advance, and skips exempt slots', () => {
    const dues = buildOpenDues({
      '2026-10': { net_paid_paise: 250_000 }, // already paid
      '2026-11': { net_paid_paise: 100_000 }, // 150k pending
      '2026-12': { due_paise: 0, is_exempt: true }, // exempt
      '2027-01': { due_paise: 250_000, net_paid_paise: 0 },
      '2027-02': { due_paise: 250_000, net_paid_paise: 0 },
    });

    // Spoken ['2027-01', '2026-12'] -> 2026-12 skipped (exempt), 250k -> 2027-01, remaining 200k -> FIFO 2026-11 (150k) + advance 2027-02 (50k)
    const res = splitMaintenanceAllocations({
      amountPaise: 450_000,
      spokenMonths: ['2027-01', '2026-12', '2027-01'],
      openDues: dues,
      currentIstMonth: '2026-12',
    });

    expect(res.allocations).toEqual([
      { flat_id: FLAT_1, billing_month: '2026-11', amount_paise: 150_000 },
      { flat_id: FLAT_1, billing_month: '2027-01', amount_paise: 250_000 },
      { flat_id: FLAT_1, billing_month: '2027-02', amount_paise: 50_000 },
    ]);
    expect(res.skippedArrearsWarning).toEqual([]);
  });

  it('emits skippedArrearsWarning when spoken month bypasses unpaid older arrears', () => {
    const dues = buildOpenDues({
      '2026-10': { net_paid_paise: 250_000 },
      '2026-11': { net_paid_paise: 0 }, // 250k unpaid arrear
      '2026-12': { net_paid_paise: 0 },
    });

    const res = splitMaintenanceAllocations({
      amountPaise: 250_000,
      spokenMonths: ['2026-12'],
      openDues: dues,
      currentIstMonth: '2026-12',
    });

    expect(res.allocations).toEqual([
      { flat_id: FLAT_1, billing_month: '2026-12', amount_paise: 250_000 },
    ]);
    expect(res.skippedArrearsWarning).toEqual([
      { billing_month: '2026-11', pending_paise: 250_000 },
    ]);
  });

  it('throws clear errors on horizon overflow, exempt-flat payment, out-of-range spoken months, mixed flats, and invalid amounts', () => {
    const allExemptDues = buildOpenDues(
      Object.fromEntries(
        [
          '2026-10',
          '2026-11',
          '2026-12',
          '2027-01',
          '2027-02',
          '2027-03',
          '2027-04',
          '2027-05',
          '2027-06',
          '2027-07',
          '2027-08',
          '2027-09',
          '2027-10',
          '2027-11',
          '2027-12',
        ].map((m) => [m, { due_paise: 0, is_exempt: true }]),
      ),
    );

    expect(() =>
      splitMaintenanceAllocations({
        amountPaise: 250_000,
        openDues: allExemptDues,
        currentIstMonth: '2026-12',
      }),
    ).toThrowError(CalculatorError);

    expect(() =>
      splitMaintenanceAllocations({
        amountPaise: 250_000,
        spokenMonths: ['2028-01'],
        openDues: buildOpenDues(),
        currentIstMonth: '2026-12',
      }),
    ).toThrowError(/exceeds max advance horizon/);

    expect(() =>
      splitMaintenanceAllocations({
        amountPaise: 250_000,
        spokenMonths: ['2025-01'],
        openDues: buildOpenDues(),
        currentIstMonth: '2026-12',
      }),
    ).toThrowError(/outside the flat's open billing range/);

    expect(() =>
      splitMaintenanceAllocations({
        amountPaise: 250_000,
        openDues: [
          {
            flat_id: FLAT_1,
            billing_month: '2026-12',
            due_paise: 250_000,
            net_paid_paise: 0,
            is_exempt: false,
          },
          {
            flat_id: FLAT_2,
            billing_month: '2026-12',
            due_paise: 250_000,
            net_paid_paise: 0,
            is_exempt: false,
          },
        ],
        currentIstMonth: '2026-12',
      }),
    ).toThrowError(/one flat_id/);

    expect(() =>
      splitMaintenanceAllocations({
        amountPaise: 0,
        openDues: buildOpenDues(),
        currentIstMonth: '2026-12',
      }),
    ).toThrowError(CalculatorError);
  });
});
