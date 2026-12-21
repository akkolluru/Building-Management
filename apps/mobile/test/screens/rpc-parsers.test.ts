import { describe, expect, it } from 'vitest';
import {
  buildDisplayNameLookup,
  buildNegativeBalanceWarnings,
  clampBillingMonth,
  deduplicateLedgerItems,
  formatCollectionRate,
  formatOfflineTimestampIst,
  getFlatDisplayBadges,
  getMaintenanceMonthBounds,
  parseActiveUserDisplayNames,
  parseAppSettingsBillingStart,
  parseFlatMaintenanceGrid,
  parseLedgerPage,
  parseLiveBalances,
  resolveDisplayName,
  stepBillingMonth,
} from '../../src/data/index.js';
import { formatAllocationLine } from '../../src/screens/index.js';
import type { FlatMaintenanceStatus } from '@repo/shared';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';
const UUID_4 = '44444444-4444-4444-8444-444444444444';

function makeValidLedgerItem(id: string) {
  return {
    id,
    client_request_id: UUID_2,
    type: 'credit' as const,
    transfer_direction: null,
    payment_mode: 'upi_bank' as const,
    amount_paise: 350000,
    category_id: UUID_3,
    category_slug: 'monthly_maintenance',
    category_name: 'Monthly Maintenance',
    category_kind: 'credit' as const,
    description: 'Flat 101 maintenance for Dec 2026',
    transaction_date: '2026-12-05',
    receipt_storage_path: null,
    ai_parse_log_id: null,
    ai_parse_entry_index: null,
    is_flagged: false,
    flag_note: null,
    flagged_by: null,
    flagged_at: null,
    version: 1,
    created_by: UUID_4,
    created_at: '2026-12-05T05:00:00.000Z',
    updated_by: UUID_4,
    updated_at: '2026-12-05T05:00:00.000Z',
    allocations: [
      {
        id: UUID_3,
        flat_id: UUID_2,
        flat_number: '101',
        billing_month: '2026-12',
        amount_paise: 350000,
      },
    ],
  };
}

describe('RPC parsers', () => {
  it('parses valid get_live_balances() payload and rejects malformed payloads', () => {
    const valid = parseLiveBalances({
      cash_paise: 1500000,
      bank_paise: 8500000,
      total_paise: 10000000,
      has_negative_cash: false,
      has_negative_bank: false,
      as_of_date: '2026-12-07',
    });

    expect(valid.total_paise).toBe(10000000);
    expect(valid.as_of_date).toBe('2026-12-07');

    expect(() =>
      parseLiveBalances({
        cash_paise: 150.5,
        bank_paise: 0,
        total_paise: 150,
        has_negative_cash: false,
        has_negative_bank: false,
        as_of_date: '2026-12-07',
      }),
    ).toThrow(/Invalid get_live_balances/);

    expect(() =>
      parseLiveBalances({
        cash_paise: 0,
        bank_paise: 0,
        total_paise: 0,
        has_negative_cash: false,
        has_negative_bank: false,
        as_of_date: '2026-02-30',
      }),
    ).toThrow(/Invalid get_live_balances/);
  });

  it('parses valid get_ledger_page() payload and rejects malformed payloads', () => {
    const item = makeValidLedgerItem(UUID_1);
    const page = parseLedgerPage({
      items: [item],
      next_cursor: {
        transaction_date: '2026-12-05',
        created_at: '2026-12-05T05:00:00.000Z',
        id: UUID_1,
      },
      has_more: true,
    });

    expect(page.items).toHaveLength(1);
    expect(page.has_more).toBe(true);
    expect(page.items[0]?.allocations[0]?.flat_number).toBe('101');

    expect(() =>
      parseLedgerPage({
        items: [{ ...item, type: 'invalid_type' }],
        next_cursor: null,
        has_more: false,
      }),
    ).toThrow(/Invalid get_ledger_page/);

    expect(() => parseLedgerPage({ items: [] })).toThrow(/Invalid get_ledger_page/);
  });

  it('parses valid get_active_user_display_names() payload and rejects malformed payloads', () => {
    const names = parseActiveUserDisplayNames([
      { id: UUID_1, full_name: 'Ramesh Sharma', role: 'treasurer' },
      { id: UUID_2, full_name: 'Anita Rao', role: 'member' },
    ]);

    expect(names).toHaveLength(2);
    const lookup = buildDisplayNameLookup(names);
    expect(resolveDisplayName(UUID_1, lookup)).toBe('Ramesh Sharma');
    expect(resolveDisplayName(UUID_3, lookup)).toBe('Committee Member');

    expect(() =>
      parseActiveUserDisplayNames([{ id: 'not-a-uuid', full_name: 'Bad', role: 'member' }]),
    ).toThrow(/Invalid get_active_user_display_names/);
  });

  it('parses valid get_flat_maintenance_grid() payload and rejects malformed payloads', () => {
    const grid = parseFlatMaintenanceGrid({
      billing_month: '2026-12',
      rows: [
        {
          flat_id: UUID_1,
          flat_number: '101',
          sort_order: 1,
          resident_name_snapshot: 'Suresh Iyer',
          is_vacant: true,
          due_paise: 350000,
          net_paid_paise: 350000,
          flat_collected_paise: 350000,
          flat_pending_paise: 0,
          is_exempt: false,
          status: 'Paid',
          cumulative_arrears_paise: 0,
        },
      ],
      total_due_paise: 350000,
      total_collected_paise: 350000,
      total_pending_dues_paise: 0,
      collection_rate_percent: 100,
      total_cumulative_arrears_paise: 0,
    });

    expect(grid.billing_month).toBe('2026-12');
    expect(grid.rows).toHaveLength(1);

    expect(() =>
      parseFlatMaintenanceGrid({
        billing_month: '2026-13',
        rows: [],
        total_due_paise: 0,
        total_collected_paise: 0,
        total_pending_dues_paise: 0,
        collection_rate_percent: null,
        total_cumulative_arrears_paise: 0,
      }),
    ).toThrow(/Invalid get_flat_maintenance_grid/);
  });

  it('parses valid app_settings billing_start_month and rejects malformed values', () => {
    expect(parseAppSettingsBillingStart({ billing_start_month: '2026-04' })).toEqual({
      billing_start_month: '2026-04',
    });

    expect(() => parseAppSettingsBillingStart({ billing_start_month: '2026-04-01' })).toThrow(
      /Invalid app_settings billing_start_month/,
    );
  });
});

describe('deduplicateLedgerItems', () => {
  it('merges overlapping keyset pages without duplicates while preserving order', () => {
    const a = makeValidLedgerItem(UUID_1);
    const b = makeValidLedgerItem(UUID_2);
    const c = makeValidLedgerItem(UUID_3);
    const bDuplicate = { ...makeValidLedgerItem(UUID_2), description: 'Stale duplicate' };

    const merged = deduplicateLedgerItems([a, b], [bDuplicate, c]);

    expect(merged.map((item) => item.id)).toEqual([UUID_1, UUID_2, UUID_3]);
    expect(merged[1]?.description).toBe(b.description);
  });
});

describe('getMaintenanceMonthBounds & month clamping', () => {
  it('strictly clamps to [billing_start_month .. current_ist_month + 12]', () => {
    const bounds = getMaintenanceMonthBounds('2026-04', '2026-12');
    expect(bounds).toEqual({
      minMonth: '2026-04',
      maxMonth: '2027-12',
    });

    expect(clampBillingMonth('2026-01', bounds.minMonth, bounds.maxMonth)).toBe('2026-04');
    expect(clampBillingMonth('2028-01', bounds.minMonth, bounds.maxMonth)).toBe('2027-12');
    expect(clampBillingMonth('2027-06', bounds.minMonth, bounds.maxMonth)).toBe('2027-06');

    expect(stepBillingMonth('2026-04', -1, bounds.minMonth, bounds.maxMonth)).toBe('2026-04');
    expect(stepBillingMonth('2027-12', 1, bounds.minMonth, bounds.maxMonth)).toBe('2027-12');
    expect(stepBillingMonth('2026-12', 1, bounds.minMonth, bounds.maxMonth)).toBe('2027-01');
  });

  it('keeps non-empty range if billing_start_month exceeds current_ist_month + 12', () => {
    const bounds = getMaintenanceMonthBounds('2028-03', '2026-12');
    expect(bounds).toEqual({
      minMonth: '2028-03',
      maxMonth: '2028-03',
    });
  });
});

describe('Orthogonal Vacant badge logic', () => {
  it('displays Vacant independently alongside every payment status', () => {
    const statuses: FlatMaintenanceStatus[] = ['Paid', 'Partial', 'Pending', 'Exempt'];

    for (const status of statuses) {
      expect(getFlatDisplayBadges({ is_vacant: true, status })).toEqual([status, 'Vacant']);
      expect(getFlatDisplayBadges({ is_vacant: false, status })).toEqual([status]);
    }
  });
});

describe('IST offline timestamp, negative balance warnings, and formatting helpers', () => {
  it('formats ISO timestamps to 24-hour HH:MM in Asia/Kolkata', () => {
    // 2026-04-10T04:15:00.000Z === 09:45 IST
    expect(formatOfflineTimestampIst('2026-04-10T04:15:00.000Z')).toBe('09:45');
    // 2026-04-10T18:45:00.000Z === 00:15 IST next day
    expect(formatOfflineTimestampIst('2026-04-10T18:45:00.000Z')).toBe('00:15');
    expect(formatOfflineTimestampIst(null)).toBeNull();
    expect(formatOfflineTimestampIst('invalid')).toBeNull();
  });

  it('builds non-blocking warnings when cash or bank is negative', () => {
    const clean = buildNegativeBalanceWarnings({
      cash_paise: 100000,
      bank_paise: 200000,
      total_paise: 300000,
      has_negative_cash: false,
      has_negative_bank: false,
      as_of_date: '2026-12-07',
    });
    expect(clean).toHaveLength(0);

    const bothNegative = buildNegativeBalanceWarnings({
      cash_paise: -50000,
      bank_paise: -125000,
      total_paise: -175000,
      has_negative_cash: true,
      has_negative_bank: true,
      as_of_date: '2026-12-07',
    });
    expect(bothNegative.map((w) => w.bucket)).toEqual(['cash', 'bank']);
    expect(bothNegative[0]?.message).toContain('-₹500');
    expect(bothNegative[1]?.message).toContain('-₹1,250');
  });

  it('formats collection rate as N/A when total_due_paise is 0 or percent is null', () => {
    expect(formatCollectionRate(null, 0)).toBe('N/A');
    expect(formatCollectionRate(0, 0)).toBe('N/A');
    expect(formatCollectionRate(87.5, 7000000)).toBe('87.5%');
  });

  it('formats maintenance allocation lines clearly', () => {
    expect(
      formatAllocationLine({
        flat_number: '204',
        billing_month: '2026-12',
        amount_paise: 350000,
      }),
    ).toBe('Flat 204 · 2026-12 · ₹3,500');
  });
});
