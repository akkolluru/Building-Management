import { describe, expect, it } from 'vitest';
import {
  buildDisplayNameLookup,
  countActiveLedgerFilters,
  formatAllocationMonthLabel,
  formatLedgerDateIst,
  formatLedgerEntrySubtitle,
  formatPaymentMode,
  formatSignedLedgerAmount,
  formatTransactionType,
  formatTransferDirection,
  type LedgerItemDto,
  mergeLedgerItems,
  parseActiveUserDisplayNames,
  parseLedgerPage,
  resolveDisplayName,
  serializeMemberLedgerFilter,
} from '@/lib/member/ledger';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';
const UUID_4 = '44444444-4444-4444-8444-444444444444';
const UUID_5 = '55555555-5555-4555-8555-555555555555';

function makeLedgerItem(overrides: Partial<LedgerItemDto> = {}): LedgerItemDto {
  return {
    id: UUID_1,
    client_request_id: UUID_2,
    type: 'credit',
    transfer_direction: null,
    payment_mode: 'upi_bank',
    amount_paise: 250_000,
    category_id: UUID_3,
    category_slug: 'monthly_maintenance',
    category_name: 'Monthly Maintenance',
    category_kind: 'credit',
    description: 'Flat 101 Dec maintenance',
    transaction_date: '2026-12-07',
    receipt_storage_path: null,
    ai_parse_log_id: null,
    ai_parse_entry_index: null,
    is_flagged: false,
    flag_note: null,
    flagged_by: null,
    flagged_at: null,
    version: 1,
    created_by: UUID_4,
    created_at: '2026-12-07T08:00:00Z',
    updated_by: UUID_4,
    updated_at: '2026-12-07T08:00:00Z',
    allocations: [
      {
        id: UUID_5,
        flat_id: UUID_3,
        flat_number: '101',
        billing_month: '2026-12',
        amount_paise: 250_000,
      },
    ],
    ...overrides,
  };
}

describe('member ledger helpers', () => {
  it('parses valid get_ledger_page() responses and rejects malformed payloads', () => {
    const item = makeLedgerItem();
    const page = parseLedgerPage({
      items: [item],
      next_cursor: {
        transaction_date: '2026-12-07',
        created_at: '2026-12-07T08:00:00Z',
        id: UUID_1,
      },
      has_more: true,
    });

    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.id).toBe(UUID_1);
    expect(page.has_more).toBe(true);
    expect(page.next_cursor?.id).toBe(UUID_1);

    expect(() => parseLedgerPage(null)).toThrow(/Invalid get_ledger_page/);
    expect(() =>
      parseLedgerPage({
        items: [{ ...item, amount_paise: 12.5 }],
        next_cursor: null,
        has_more: false,
      }),
    ).toThrow(/Invalid get_ledger_page/);
  });

  it('parses get_active_user_display_names() and resolves names without emails', () => {
    const users = parseActiveUserDisplayNames([
      { id: UUID_4, full_name: 'Ramesh Treasurer', role: 'treasurer' },
      { id: UUID_5, full_name: 'Anita Admin', role: 'admin' },
    ]);

    const lookup = buildDisplayNameLookup(users);
    expect(resolveDisplayName(UUID_4, lookup)).toBe('Ramesh Treasurer');
    expect(resolveDisplayName(UUID_5, lookup)).toBe('Anita Admin');
    expect(resolveDisplayName(UUID_1, lookup)).toBe('Committee Member');
    expect(resolveDisplayName(null, lookup)).toBe('Committee Member');

    expect(() =>
      parseActiveUserDisplayNames([{ id: UUID_4, full_name: 'Bad', role: 'pending' }]),
    ).toThrow(/Invalid get_active_user_display_names/);
  });

  it('validates Member filters via LedgerFilterSchema and strips include_deleted', () => {
    const valid = serializeMemberLedgerFilter({
      search: '  water tanker  ',
      month: '2026-12',
      date_from: '2026-12-01',
      date_to: '2026-12-15',
      type: 'debit',
      payment_mode: 'cash',
      category_id: UUID_3,
      flat_id: UUID_5,
      is_flagged: true,
      include_deleted: true,
    });

    expect(valid.ok).toBe(true);
    if (!valid.ok) {
      throw new Error('Expected valid filter');
    }
    expect(valid.filter).toEqual({
      search: 'water tanker',
      month: '2026-12',
      date_from: '2026-12-01',
      date_to: '2026-12-15',
      type: 'debit',
      payment_mode: 'cash',
      category_id: UUID_3,
      flat_id: UUID_5,
      is_flagged: true,
    });
    expect('include_deleted' in valid.filter).toBe(false);
    expect(countActiveLedgerFilters(valid.filter)).toBe(9);

    const invertedRange = serializeMemberLedgerFilter({
      date_from: '2026-12-20',
      date_to: '2026-12-10',
    });
    expect(invertedRange.ok).toBe(false);
    if (invertedRange.ok) {
      throw new Error('Expected invalid date range');
    }
    expect(invertedRange.error).toMatch(/date_to must be on or after date_from/i);
  });

  it('deduplicates paginated items by id while preserving order', () => {
    const a = makeLedgerItem({ id: UUID_1 });
    const b = makeLedgerItem({ id: UUID_2 });
    const c = makeLedgerItem({ id: UUID_3 });

    const merged = mergeLedgerItems([a, b], [b, c]);
    expect(merged.map((item) => item.id)).toEqual([UUID_1, UUID_2, UUID_3]);
  });

  it('formats transaction types, modes, transfer directions, signed amounts, and IST dates', () => {
    expect(formatTransactionType('credit')).toBe('Credit');
    expect(formatTransactionType('debit')).toBe('Debit');
    expect(formatTransactionType('transfer')).toBe('Transfer');

    expect(formatPaymentMode('cash')).toBe('Cash');
    expect(formatPaymentMode('upi_bank')).toBe('UPI / Bank');
    expect(formatPaymentMode(null)).toBeNull();

    expect(formatTransferDirection('cash_to_bank')).toBe('Cash → Bank');
    expect(formatTransferDirection('bank_to_cash')).toBe('Bank → Cash');
    expect(formatTransferDirection(null)).toBeNull();

    expect(formatSignedLedgerAmount('credit', 250_000)).toBe('+₹2,500');
    expect(formatSignedLedgerAmount('debit', 1_200_050)).toBe('-₹12,000.50');
    expect(formatSignedLedgerAmount('transfer', 500_000)).toBe('₹5,000');

    expect(formatLedgerDateIst('2026-12-07')).toBe('07 Dec 2026');
    expect(formatAllocationMonthLabel('2026-12')).toBe('Dec 2026');

    expect(
      formatLedgerEntrySubtitle(
        makeLedgerItem({
          type: 'transfer',
          category_name: null,
          transfer_direction: 'cash_to_bank',
        }),
      ),
    ).toBe('Cash → Bank');
    expect(formatLedgerEntrySubtitle(makeLedgerItem())).toBe('Monthly Maintenance');
  });
});
