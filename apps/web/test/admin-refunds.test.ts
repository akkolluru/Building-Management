import { describe, expect, it, vi } from 'vitest';
import {
  buildReversingAllocations,
  fetchFlatRefundableMonths,
  type RefundableMonth,
  submitMaintenanceRefund,
  validateMaintenanceRefundForm,
} from '@/lib/admin/refunds';

const FLAT_ID = '22222222-2222-4222-8222-222222222222';
const CLIENT_REQUEST_ID = '33333333-3333-4333-8333-333333333333';

const SAMPLE_REFUNDABLE_MONTHS: RefundableMonth[] = [
  {
    billing_month: '2026-04',
    due_paise: 200_000, // ₹2,000
    net_paid_paise: 200_000, // ₹2,000
    pending_paise: 0,
  },
  {
    billing_month: '2026-05',
    due_paise: 200_000, // ₹2,000
    net_paid_paise: 150_050, // ₹1,500.50
    pending_paise: 49_950,
  },
  {
    billing_month: '2026-06',
    due_paise: 200_000, // ₹2,000
    net_paid_paise: 50_000, // ₹500
    pending_paise: 150_000,
  },
];

describe('buildReversingAllocations', () => {
  it('auto-sums exact integer paise across multiple months with strictly negative signs', () => {
    const result = buildReversingAllocations(SAMPLE_REFUNDABLE_MONTHS, {
      '2026-04': '1000',
      '2026-05': '500.50',
      '2026-06': '250.25',
    });

    expect(result).toEqual({
      ok: true,
      totalRefundPaise: 175_075,
      allocations: [
        { billing_month: '2026-04', amount_paise: -100_000 },
        { billing_month: '2026-05', amount_paise: -50_050 },
        { billing_month: '2026-06', amount_paise: -25_025 },
      ],
    });
  });

  it('allows exact full-month refund capped at net_paid_paise and omits blank/zero months', () => {
    const result = buildReversingAllocations(SAMPLE_REFUNDABLE_MONTHS, {
      '2026-04': '0',
      '2026-05': '1500.50',
      '2026-06': '0.00',
    });

    expect(result).toEqual({
      ok: true,
      totalRefundPaise: 150_050,
      allocations: [{ billing_month: '2026-05', amount_paise: -150_050 }],
    });
  });

  it('rejects over-refund exceeding net_paid_paise for a month', () => {
    const result = buildReversingAllocations(SAMPLE_REFUNDABLE_MONTHS, {
      '2026-04': '2000.01',
      '2026-05': '500',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.monthErrors['2026-04']).toMatch(/Cannot exceed paid amount/);
      expect(result.monthErrors['2026-05']).toBeUndefined();
      // Valid months still contribute to live total preview
      expect(result.totalRefundPaise).toBe(50_000);
    }
  });

  it('rejects empty or all-zero refund inputs', () => {
    const emptyResult = buildReversingAllocations(SAMPLE_REFUNDABLE_MONTHS, {});
    expect(emptyResult.ok).toBe(false);
    if (!emptyResult.ok) {
      expect(emptyResult.totalRefundPaise).toBe(0);
      expect(emptyResult.summaryError).toMatch(/at least one paid month/i);
    }

    const zeroResult = buildReversingAllocations(SAMPLE_REFUNDABLE_MONTHS, {
      '2026-04': '0',
      '2026-05': '0.00',
      '2026-06': '   ',
    });
    expect(zeroResult.ok).toBe(false);
    if (!zeroResult.ok) {
      expect(zeroResult.totalRefundPaise).toBe(0);
    }
  });

  it('rejects negative signs or >2 decimal places in INR input', () => {
    const result = buildReversingAllocations(SAMPLE_REFUNDABLE_MONTHS, {
      '2026-04': '-100',
      '2026-05': '100.123',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.monthErrors['2026-04']).toMatch(/valid positive amount/i);
      expect(result.monthErrors['2026-05']).toMatch(/valid positive amount/i);
    }
  });
});

describe('validateMaintenanceRefundForm', () => {
  it('builds the exact RPC payload and flags high-amount refunds', () => {
    const res = validateMaintenanceRefundForm({
      clientRequestId: CLIENT_REQUEST_ID,
      draft: {
        flatId: FLAT_ID,
        paymentMode: 'upi_bank',
        transactionDate: '2026-06-15',
        description: '  Maintenance refund for Flat 101  ',
        reason: '  Duplicate UPI payment returned  ',
        inputByMonth: {
          '2026-04': '2000',
          '2026-05': '1000',
        },
      },
      refundableMonths: SAMPLE_REFUNDABLE_MONTHS,
      openingBalanceDate: '2026-04-01',
      todayIst: '2026-06-20',
      highAmountWarningPaise: 250_000, // ₹2,500 threshold
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.totalRefundPaise).toBe(300_000);
      expect(res.isHighAmount).toBe(true);
      expect(res.payload).toEqual({
        p_client_request_id: CLIENT_REQUEST_ID,
        p_flat_id: FLAT_ID,
        p_payment_mode: 'upi_bank',
        p_transaction_date: '2026-06-15',
        p_description: 'Maintenance refund for Flat 101',
        p_reversing_allocations: [
          { billing_month: '2026-04', amount_paise: -200_000 },
          { billing_month: '2026-05', amount_paise: -100_000 },
        ],
        p_reason: 'Duplicate UPI payment returned',
      });
    }
  });

  it('rejects missing mandatory audit reason, description, and out-of-bounds date', () => {
    const res = validateMaintenanceRefundForm({
      clientRequestId: CLIENT_REQUEST_ID,
      draft: {
        flatId: FLAT_ID,
        paymentMode: 'cash',
        transactionDate: '2026-03-31',
        description: '   ',
        reason: '   ',
        inputByMonth: { '2026-04': '500' },
      },
      refundableMonths: SAMPLE_REFUNDABLE_MONTHS,
      openingBalanceDate: '2026-04-01',
      todayIst: '2026-06-20',
      highAmountWarningPaise: 2_500_000,
    });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.fieldErrors.transactionDate).toMatch(/precede opening balance date/i);
      expect(res.fieldErrors.description).toBeDefined();
      expect(res.fieldErrors.reason).toBeDefined();
    }
  });
});

describe('fetchFlatRefundableMonths & submitMaintenanceRefund', () => {
  it('filters get_flat_open_dues results strictly to net_paid_paise > 0', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: [
        {
          flat_id: FLAT_ID,
          billing_month: '2026-04',
          due_paise: 200_000,
          net_paid_paise: 200_000,
          pending_paise: 0,
          is_vacant: false,
          is_exempt: false,
        },
        {
          flat_id: FLAT_ID,
          billing_month: '2026-05',
          due_paise: 200_000,
          net_paid_paise: 0,
          pending_paise: 200_000,
          is_vacant: false,
          is_exempt: false,
        },
      ],
      error: null,
    });

    const months = await fetchFlatRefundableMonths({ rpc } as never, FLAT_ID);
    expect(rpc).toHaveBeenCalledWith('get_flat_open_dues', { p_flat_id: FLAT_ID });
    expect(months).toEqual([
      {
        billing_month: '2026-04',
        due_paise: 200_000,
        net_paid_paise: 200_000,
        pending_paise: 0,
      },
    ]);
  });

  it('calls admin_create_maintenance_refund and surfaces RPC errors cleanly', async () => {
    const okRpc = vi.fn().mockResolvedValue({
      data: { id: '99999999-9999-4999-8999-999999999999', is_duplicate: false },
      error: null,
    });

    const payload = {
      p_client_request_id: CLIENT_REQUEST_ID,
      p_flat_id: FLAT_ID,
      p_payment_mode: 'cash' as const,
      p_transaction_date: '2026-06-15',
      p_description: 'Maintenance refund for Flat 101',
      p_reversing_allocations: [{ billing_month: '2026-04', amount_paise: -100_000 }],
      p_reason: 'Resident overpaid',
    };

    const result = await submitMaintenanceRefund({ rpc: okRpc } as never, payload);
    expect(okRpc).toHaveBeenCalledWith('admin_create_maintenance_refund', payload);
    expect(result).toEqual({
      transactionId: '99999999-9999-4999-8999-999999999999',
      isDuplicate: false,
    });

    const errRpc = vi.fn().mockResolvedValue({
      data: null,
      error: { message: 'Forbidden: Admin role required' },
    });

    await expect(submitMaintenanceRefund({ rpc: errRpc } as never, payload)).rejects.toThrow(
      /Only active administrators may issue maintenance refunds/i,
    );
  });
});
