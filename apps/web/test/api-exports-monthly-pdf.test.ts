import type { FlatMaintenanceGridDto, MonthlySummaryDto } from '@repo/shared';
import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiAuthModule from '@/lib/api-auth';
import type { MonthlyStatementData } from '@/lib/exports/monthly-statement-types';

const { mockRequireApiRole, mockRenderMonthlyStatementPdf } = vi.hoisted(() => ({
  mockRequireApiRole: vi.fn(),
  mockRenderMonthlyStatementPdf: vi.fn(),
}));

vi.mock('@/lib/api-auth', async () => {
  const actual = await vi.importActual<typeof ApiAuthModule>('@/lib/api-auth');
  return {
    ...actual,
    requireApiRole: mockRequireApiRole,
  };
});

vi.mock('@/lib/exports/monthly-pdf-renderer', () => ({
  renderMonthlyStatementPdf: mockRenderMonthlyStatementPdf,
}));

import { GET } from '@/app/api/exports/monthly-pdf/route';
import { jsonNoStore } from '@/lib/api-auth';
import {
  MonthlyStatementTieOutError,
  TRANSACTIONS_PAGE_SIZE,
  verifyMonthlyStatementTieOut,
} from '@/lib/exports/monthly-statement';

const ADMIN_ID = '11111111-1111-1111-1111-111111111111';
const TREASURER_ID = '22222222-2222-2222-2222-222222222222';
const REVOKED_USER_ID = '33333333-3333-3333-3333-333333333333';

const FLAT_101_ID = 'aaaa1111-1111-1111-1111-111111111101';
const FLAT_102_ID = 'aaaa1111-1111-1111-1111-111111111102';
const FLAT_103_ID = 'aaaa1111-1111-1111-1111-111111111103';
const FLAT_104_ID = 'aaaa1111-1111-1111-1111-111111111104';

const CAT_MAINT_ID = 'bbbb1111-1111-1111-1111-111111111101';
const CAT_REFUND_ID = 'bbbb1111-1111-1111-1111-111111111102';
const CAT_MISC_ID = 'bbbb1111-1111-1111-1111-111111111103';

interface RawTxFixture {
  id: string;
  transaction_date: string;
  created_at: string;
  type: 'credit' | 'debit' | 'transfer';
  transfer_direction: 'cash_to_bank' | 'bank_to_cash' | null;
  payment_mode: 'cash' | 'upi_bank' | null;
  amount_paise: number;
  description: string;
  is_flagged: boolean;
  created_by: string;
  category: { slug: string; name: string; kind: 'credit' | 'debit' } | null;
  maintenance_allocations: Array<{
    flat_id: string;
    billing_month: string;
    amount_paise: number;
    flat: { flat_number: string };
  }>;
}

function makeUuid(index: number): string {
  const hex = index.toString(16).padStart(12, '0');
  return `99999999-9999-4999-8999-${hex}`;
}

function buildValidSummary(overrides?: Partial<MonthlySummaryDto>): MonthlySummaryDto {
  return {
    month: '2026-10',
    is_partial_inception: false,
    period_start_date: '2026-10-01',
    period_end_date: '2026-10-31',
    opening_cash_paise: 500_000,
    opening_bank_paise: 1_500_000,
    opening_total_paise: 2_000_000,
    credits_cash_paise: 200_000,
    credits_bank_paise: 600_000,
    total_credits_paise: 800_000,
    debits_cash_paise: 100_000,
    debits_bank_paise: 50_000,
    total_debits_paise: 150_000,
    transfers_cash_to_bank_paise: 100_000,
    transfers_bank_to_cash_paise: 30_000,
    closing_cash_paise: 530_000,
    closing_bank_paise: 2_120_000,
    closing_total_paise: 2_650_000,
    category_totals: [
      {
        category_id: CAT_MAINT_ID,
        slug: 'monthly_maintenance',
        name: 'Monthly Maintenance',
        kind: 'credit',
        total_paise: 800_000,
      },
      {
        category_id: CAT_REFUND_ID,
        slug: 'maintenance_refund',
        name: 'Maintenance Refund',
        kind: 'debit',
        total_paise: 50_000,
      },
      {
        category_id: CAT_MISC_ID,
        slug: 'misc_expense',
        name: 'Miscellaneous Expense',
        kind: 'debit',
        total_paise: 100_000,
      },
    ],
    reconciliation: {
      cash_maintenance_credits_paise: 800_000,
      cash_maintenance_refunds_paise: 50_000,
      net_cash_maintenance_paise: 750_000,
      in_month_for_month_net_paise: 350_000,
      in_month_for_other_months_net_paise: 400_000,
      in_month_for_prior_months_net_paise: 200_000,
      in_month_for_future_months_net_paise: 200_000,
      other_months_for_month_net_paise: 350_000,
      prior_months_for_month_net_paise: 200_000,
      future_months_for_month_net_paise: 150_000,
      table_net_collected_paise: 700_000,
    },
    post_month_adjustments_detected: false,
    ...overrides,
  };
}

function buildValidGrid(overrides?: Partial<FlatMaintenanceGridDto>): FlatMaintenanceGridDto {
  return {
    billing_month: '2026-10',
    rows: [
      {
        flat_id: FLAT_101_ID,
        flat_number: '101',
        sort_order: 1,
        resident_name_snapshot: 'Asha Rao',
        is_vacant: false,
        due_paise: 200_000,
        net_paid_paise: 150_000,
        flat_collected_paise: 150_000,
        flat_pending_paise: 50_000,
        is_exempt: false,
        status: 'Partial',
        cumulative_arrears_paise: 50_000,
      },
      {
        flat_id: FLAT_102_ID,
        flat_number: '102',
        sort_order: 2,
        resident_name_snapshot: 'Vikram Nair',
        is_vacant: false,
        due_paise: 200_000,
        net_paid_paise: 200_000,
        flat_collected_paise: 200_000,
        flat_pending_paise: 0,
        is_exempt: false,
        status: 'Paid',
        cumulative_arrears_paise: 0,
      },
      {
        flat_id: FLAT_103_ID,
        flat_number: '103',
        sort_order: 3,
        resident_name_snapshot: 'Meera Iyer',
        is_vacant: false,
        due_paise: 200_000,
        net_paid_paise: 200_000,
        flat_collected_paise: 200_000,
        flat_pending_paise: 0,
        is_exempt: false,
        status: 'Paid',
        cumulative_arrears_paise: 0,
      },
      {
        flat_id: FLAT_104_ID,
        flat_number: '104',
        sort_order: 4,
        resident_name_snapshot: 'Rohan Das',
        is_vacant: false,
        due_paise: 200_000,
        net_paid_paise: 150_000,
        flat_collected_paise: 150_000,
        flat_pending_paise: 50_000,
        is_exempt: false,
        status: 'Partial',
        cumulative_arrears_paise: 50_000,
      },
    ],
    total_due_paise: 800_000,
    total_collected_paise: 700_000,
    total_pending_dues_paise: 100_000,
    collection_rate_percent: 87.5,
    total_cumulative_arrears_paise: 100_000,
    ...overrides,
  };
}

function buildComplexTransactions1005(): RawTxFixture[] {
  const rows: RawTxFixture[] = [
    {
      id: makeUuid(1),
      transaction_date: '2026-10-02',
      created_at: '2026-10-02T05:00:00.000Z',
      type: 'credit',
      transfer_direction: null,
      payment_mode: 'upi_bank',
      amount_paise: 600_000,
      description: 'Flat 101 Sep arrears + Oct due + Nov advance',
      is_flagged: false,
      created_by: TREASURER_ID,
      category: { slug: 'monthly_maintenance', name: 'Monthly Maintenance', kind: 'credit' },
      maintenance_allocations: [
        {
          flat_id: FLAT_101_ID,
          billing_month: '2026-09',
          amount_paise: 200_000,
          flat: { flat_number: '101' },
        },
        {
          flat_id: FLAT_101_ID,
          billing_month: '2026-10',
          amount_paise: 200_000,
          flat: { flat_number: '101' },
        },
        {
          flat_id: FLAT_101_ID,
          billing_month: '2026-11',
          amount_paise: 200_000,
          flat: { flat_number: '101' },
        },
      ],
    },
    {
      id: makeUuid(2),
      transaction_date: '2026-10-03',
      created_at: '2026-10-03T05:00:00.000Z',
      type: 'credit',
      transfer_direction: null,
      payment_mode: 'cash',
      amount_paise: 200_000,
      description: 'Flat 102 Oct maintenance cash',
      is_flagged: false,
      created_by: ADMIN_ID,
      category: { slug: 'monthly_maintenance', name: 'Monthly Maintenance', kind: 'credit' },
      maintenance_allocations: [
        {
          flat_id: FLAT_102_ID,
          billing_month: '2026-10',
          amount_paise: 200_000,
          flat: { flat_number: '102' },
        },
      ],
    },
    {
      id: makeUuid(3),
      transaction_date: '2026-10-04',
      created_at: '2026-10-04T05:00:00.000Z',
      type: 'debit',
      transfer_direction: null,
      payment_mode: 'upi_bank',
      amount_paise: 50_000,
      description: 'Flat 101 Oct partial maintenance refund',
      is_flagged: false,
      created_by: ADMIN_ID,
      category: { slug: 'maintenance_refund', name: 'Maintenance Refund', kind: 'debit' },
      maintenance_allocations: [
        {
          flat_id: FLAT_101_ID,
          billing_month: '2026-10',
          amount_paise: -50_000,
          flat: { flat_number: '101' },
        },
      ],
    },
    {
      id: makeUuid(4),
      transaction_date: '2026-10-05',
      created_at: '2026-10-05T05:00:00.000Z',
      type: 'transfer',
      transfer_direction: 'cash_to_bank',
      payment_mode: null,
      amount_paise: 100_000,
      description: 'Cash deposit to society bank account',
      is_flagged: false,
      created_by: TREASURER_ID,
      category: null,
      maintenance_allocations: [],
    },
    {
      id: makeUuid(5),
      transaction_date: '2026-10-06',
      created_at: '2026-10-06T05:00:00.000Z',
      type: 'transfer',
      transfer_direction: 'bank_to_cash',
      payment_mode: null,
      amount_paise: 30_000,
      description: 'Petty cash withdrawal from bank',
      is_flagged: true,
      created_by: REVOKED_USER_ID,
      category: null,
      maintenance_allocations: [],
    },
  ];

  // Add 1,000 cash debits of 100 paise each (= 100,000 paise total) to test >1,000-row pagination.
  for (let i = 0; i < 1000; i += 1) {
    rows.push({
      id: makeUuid(100 + i),
      transaction_date: '2026-10-15',
      created_at: `2026-10-15T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
      type: 'debit',
      transfer_direction: null,
      payment_mode: 'cash',
      amount_paise: 100,
      description: `Small cash expense #${i + 1}`,
      is_flagged: false,
      created_by: TREASURER_ID,
      category: { slug: 'misc_expense', name: 'Miscellaneous Expense', kind: 'debit' },
      maintenance_allocations: [],
    });
  }

  return rows;
}

interface MockSupabaseOptions {
  openingBalanceDate?: string;
  billingStartMonth?: string;
  summary?: MonthlySummaryDto;
  grid?: FlatMaintenanceGridDto | null;
  transactions?: RawTxFixture[];
  displayNames?: Array<{ id: string; full_name: string; role: 'admin' | 'treasurer' | 'member' }>;
}

function createMockSupabase(opts: MockSupabaseOptions = {}) {
  const openingBalanceDate = opts.openingBalanceDate ?? '2026-04-01';
  const billingStartMonth = opts.billingStartMonth ?? '2026-04';
  const summary = opts.summary ?? buildValidSummary();
  const grid = opts.grid === undefined ? buildValidGrid() : opts.grid;
  const transactions = opts.transactions ?? buildComplexTransactions1005();
  const displayNames = opts.displayNames ?? [
    { id: ADMIN_ID, full_name: 'Admin User', role: 'admin' },
    { id: TREASURER_ID, full_name: 'Treasurer User', role: 'treasurer' },
  ];

  const rangeCalls: Array<[number, number]> = [];
  const rpcSpy = vi.fn(async (fnName: string, _args?: Record<string, unknown>) => {
    if (fnName === 'get_monthly_summary') {
      return { data: summary, error: null };
    }
    if (fnName === 'get_flat_maintenance_grid') {
      return { data: grid, error: null };
    }
    if (fnName === 'get_active_user_display_names') {
      return { data: displayNames, error: null };
    }
    return { data: null, error: { message: `Unexpected RPC ${fnName}` } };
  });

  const fromSpy = vi.fn((table: string) => {
    if (table === 'app_settings') {
      return {
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            single: vi.fn().mockResolvedValue({
              data: {
                opening_balance_date: openingBalanceDate,
                billing_start_month: billingStartMonth,
              },
              error: null,
            }),
          }),
        }),
      };
    }

    if (table === 'transactions') {
      const builder = {
        select: vi.fn(),
        is: vi.fn(),
        gte: vi.fn(),
        lte: vi.fn(),
        order: vi.fn(),
        range: vi.fn(async (fromIdx: number, toIdx: number) => {
          rangeCalls.push([fromIdx, toIdx]);
          return {
            data: transactions.slice(fromIdx, toIdx + 1),
            error: null,
          };
        }),
      };
      builder.select.mockReturnValue(builder);
      builder.is.mockReturnValue(builder);
      builder.gte.mockReturnValue(builder);
      builder.lte.mockReturnValue(builder);
      builder.order.mockReturnValue(builder);
      return builder;
    }

    throw new Error(`Unexpected table ${table}`);
  });

  return {
    supabase: {
      rpc: rpcSpy,
      from: fromSpy,
    } as unknown as SupabaseClient,
    rpcSpy,
    fromSpy,
    rangeCalls,
  };
}

function mockAdminAuth(supabase: SupabaseClient) {
  mockRequireApiRole.mockResolvedValue({
    ok: true,
    authMethod: 'cookie',
    authUser: { id: ADMIN_ID },
    user: {
      id: ADMIN_ID,
      email: 'admin@example.com',
      full_name: 'Admin User',
      role: 'admin',
      flat_id: null,
      revoked_at: null,
    },
    supabase,
  });
}

describe('GET /api/exports/monthly-pdf', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRenderMonthlyStatementPdf.mockResolvedValue(new Uint8Array([0x25, 0x50, 0x44, 0x46])); // "%PDF"
  });

  it('returns 401 when unauthenticated', async () => {
    mockRequireApiRole.mockResolvedValue({
      ok: false,
      response: jsonNoStore({ error: 'Unauthorized: authentication required' }, { status: 401 }),
    });

    const res = await GET(
      new Request('http://127.0.0.1:3000/api/exports/monthly-pdf?month=2026-10'),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get('cache-control')).toBe('no-store, private');
    expect(mockRenderMonthlyStatementPdf).not.toHaveBeenCalled();
  });

  it('returns 403 when caller is not an admin', async () => {
    mockRequireApiRole.mockResolvedValue({
      ok: false,
      response: jsonNoStore({ error: 'Forbidden: insufficient role permissions' }, { status: 403 }),
    });

    const res = await GET(
      new Request('http://127.0.0.1:3000/api/exports/monthly-pdf?month=2026-10'),
    );
    expect(res.status).toBe(403);
    expect(res.headers.get('cache-control')).toBe('no-store, private');
    expect(mockRequireApiRole).toHaveBeenCalledWith(expect.any(Request), ['admin']);
    expect(mockRenderMonthlyStatementPdf).not.toHaveBeenCalled();
  });

  it('returns 400 for missing or invalid month query parameters', async () => {
    const { supabase, rpcSpy } = createMockSupabase();
    mockAdminAuth(supabase);

    const invalidUrls = [
      'http://127.0.0.1:3000/api/exports/monthly-pdf',
      'http://127.0.0.1:3000/api/exports/monthly-pdf?month=',
      'http://127.0.0.1:3000/api/exports/monthly-pdf?month=2026-13',
      'http://127.0.0.1:3000/api/exports/monthly-pdf?month=2026-1',
      'http://127.0.0.1:3000/api/exports/monthly-pdf?month=invalid',
    ];

    for (const url of invalidUrls) {
      const res = await GET(new Request(url));
      expect(res.status).toBe(400);
      expect(res.headers.get('cache-control')).toBe('no-store, private');
    }

    expect(rpcSpy).not.toHaveBeenCalled();
    expect(mockRenderMonthlyStatementPdf).not.toHaveBeenCalled();
  });

  it('returns 400 when requested month ends strictly before opening_balance_date (pre-inception)', async () => {
    const { supabase, rpcSpy } = createMockSupabase({
      openingBalanceDate: '2026-04-15',
      billingStartMonth: '2026-04',
    });
    mockAdminAuth(supabase);

    const res = await GET(
      new Request('http://127.0.0.1:3000/api/exports/monthly-pdf?month=2026-03'),
    );
    expect(res.status).toBe(400);
    expect(res.headers.get('cache-control')).toBe('no-store, private');
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('prior to opening balance date');
    expect(rpcSpy).not.toHaveBeenCalled();
    expect(mockRenderMonthlyStatementPdf).not.toHaveBeenCalled();
  });

  it('returns 200 PDF with exact tie-out across transfers, arrears, advance, refund, and >1,000-row pagination', async () => {
    const { supabase, rangeCalls } = createMockSupabase();
    mockAdminAuth(supabase);

    const res = await GET(
      new Request('http://127.0.0.1:3000/api/exports/monthly-pdf?month=2026-10'),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="statement-2026-10.pdf"',
    );
    expect(res.headers.get('cache-control')).toBe('no-store, private');
    expect(res.headers.get('pragma')).toBe('no-cache');
    expect(res.headers.get('vary')).toBe('Authorization, Cookie');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');

    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(Array.from(bytes)).toEqual([0x25, 0x50, 0x44, 0x46]);

    // Verify 1,000-row pagination fetched two chunks: [0..999] and [1000..1999]
    expect(rangeCalls).toEqual([
      [0, TRANSACTIONS_PAGE_SIZE - 1],
      [TRANSACTIONS_PAGE_SIZE, TRANSACTIONS_PAGE_SIZE * 2 - 1],
    ]);

    expect(mockRenderMonthlyStatementPdf).toHaveBeenCalledTimes(1);
    const renderedData = mockRenderMonthlyStatementPdf.mock.calls[0]?.[0] as MonthlyStatementData;
    expect(renderedData.month).toBe('2026-10');
    expect(renderedData.transactions).toHaveLength(1005);
    expect(renderedData.transactions[0]?.created_by_name).toBe('Treasurer User');
    expect(renderedData.transactions[1]?.created_by_name).toBe('Admin User');
    // Unknown/revoked creator falls back to 'Committee Member'
    expect(renderedData.transactions[4]?.created_by_name).toBe('Committee Member');
    expect(renderedData.maintenance_grid?.rows).toHaveLength(4);
  });

  it('sets maintenance_grid to null when month is prior to billing_start_month (partial inception)', async () => {
    const summary = buildValidSummary({
      month: '2026-04',
      is_partial_inception: true,
      period_start_date: '2026-04-15',
      period_end_date: '2026-04-30',
      credits_cash_paise: 0,
      credits_bank_paise: 0,
      total_credits_paise: 0,
      debits_cash_paise: 0,
      debits_bank_paise: 0,
      total_debits_paise: 0,
      transfers_cash_to_bank_paise: 0,
      transfers_bank_to_cash_paise: 0,
      closing_cash_paise: 500_000,
      closing_bank_paise: 1_500_000,
      closing_total_paise: 2_000_000,
      category_totals: [],
      reconciliation: {
        cash_maintenance_credits_paise: 0,
        cash_maintenance_refunds_paise: 0,
        net_cash_maintenance_paise: 0,
        in_month_for_month_net_paise: 0,
        in_month_for_other_months_net_paise: 0,
        in_month_for_prior_months_net_paise: 0,
        in_month_for_future_months_net_paise: 0,
        other_months_for_month_net_paise: 0,
        prior_months_for_month_net_paise: 0,
        future_months_for_month_net_paise: 0,
        table_net_collected_paise: 0,
      },
    });

    const { supabase, rpcSpy } = createMockSupabase({
      openingBalanceDate: '2026-04-15',
      billingStartMonth: '2026-05',
      summary,
      grid: null,
      transactions: [],
    });
    mockAdminAuth(supabase);

    const res = await GET(
      new Request('http://127.0.0.1:3000/api/exports/monthly-pdf?month=2026-04'),
    );
    expect(res.status).toBe(200);
    expect(rpcSpy).not.toHaveBeenCalledWith('get_flat_maintenance_grid', expect.anything());

    const renderedData = mockRenderMonthlyStatementPdf.mock.calls[0]?.[0] as MonthlyStatementData;
    expect(renderedData.maintenance_grid).toBeNull();
  });

  it('fails closed with 500 when closing_cash_paise is off by 1 paise', async () => {
    const corruptedSummary = buildValidSummary({
      closing_cash_paise: 530_001,
      closing_total_paise: 2_650_001,
    });
    const { supabase } = createMockSupabase({ summary: corruptedSummary });
    mockAdminAuth(supabase);

    const res = await GET(
      new Request('http://127.0.0.1:3000/api/exports/monthly-pdf?month=2026-10'),
    );
    expect(res.status).toBe(500);
    expect(res.headers.get('cache-control')).toBe('no-store, private');
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('Monthly statement failed mathematical tie-out verification.');
    expect(mockRenderMonthlyStatementPdf).not.toHaveBeenCalled();
  });

  it('fails closed with 500 when reconciliation table_net_collected_paise does not match', async () => {
    const valid = buildValidSummary();
    const corruptedSummary = buildValidSummary({
      reconciliation: {
        ...valid.reconciliation,
        table_net_collected_paise: valid.reconciliation.table_net_collected_paise + 1,
      },
    });
    const { supabase } = createMockSupabase({ summary: corruptedSummary });
    mockAdminAuth(supabase);

    const res = await GET(
      new Request('http://127.0.0.1:3000/api/exports/monthly-pdf?month=2026-10'),
    );
    expect(res.status).toBe(500);
    expect(res.headers.get('cache-control')).toBe('no-store, private');
    expect(mockRenderMonthlyStatementPdf).not.toHaveBeenCalled();
  });

  it('fails closed with 500 when itemized transactions do not tie out to summary totals', async () => {
    const transactions = buildComplexTransactions1005();
    const first = transactions[0];
    if (first) {
      first.amount_paise += 1; // Corrupt bank credit by 1 paise
    }
    const { supabase } = createMockSupabase({ transactions });
    mockAdminAuth(supabase);

    const res = await GET(
      new Request('http://127.0.0.1:3000/api/exports/monthly-pdf?month=2026-10'),
    );
    expect(res.status).toBe(500);
    expect(res.headers.get('cache-control')).toBe('no-store, private');
    expect(mockRenderMonthlyStatementPdf).not.toHaveBeenCalled();
  });
});

describe('verifyMonthlyStatementTieOut unit invariants', () => {
  function makeValidStatementData(): MonthlyStatementData {
    const rawTxs = buildComplexTransactions1005();
    return {
      month: '2026-10',
      generated_at_iso: '2026-12-21T00:00:00.000Z',
      opening_balance_date: '2026-04-01',
      billing_start_month: '2026-04',
      summary: buildValidSummary(),
      maintenance_grid: buildValidGrid(),
      transactions: rawTxs.map((tx) => ({
        id: tx.id,
        transaction_date: tx.transaction_date,
        created_at: tx.created_at,
        type: tx.type,
        transfer_direction: tx.transfer_direction,
        payment_mode: tx.payment_mode,
        amount_paise: tx.amount_paise,
        category_slug: tx.category?.slug ?? null,
        category_name: tx.category?.name ?? null,
        description: tx.description,
        is_flagged: tx.is_flagged,
        created_by_name: 'Treasurer User',
        allocations: tx.maintenance_allocations.map((a) => ({
          flat_id: a.flat_id,
          flat_number: a.flat.flat_number,
          billing_month: a.billing_month,
          amount_paise: a.amount_paise,
        })),
      })),
    };
  }

  it('passes when all 9 invariants hold', () => {
    expect(() => verifyMonthlyStatementTieOut(makeValidStatementData())).not.toThrow();
  });

  it('throws MonthlyStatementTieOutError listing exact discrepancies when grid net_paid sum mismatches', () => {
    const data = makeValidStatementData();
    const firstGridRow = data.maintenance_grid?.rows[0];
    if (firstGridRow) {
      firstGridRow.net_paid_paise += 100;
    }

    let caught: unknown;
    try {
      verifyMonthlyStatementTieOut(data);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(MonthlyStatementTieOutError);
    const tieOutError = caught as MonthlyStatementTieOutError;
    expect(tieOutError.discrepancies).toHaveLength(1);
    expect(tieOutError.discrepancies[0]).toContain('sum(maintenance_grid.rows.net_paid_paise)');
  });
});
