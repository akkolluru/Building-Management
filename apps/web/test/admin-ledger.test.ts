import { describe, expect, it } from 'vitest';
import {
  countActiveAdminLedgerFilters,
  EMPTY_ADMIN_LEDGER_FILTER_DRAFT,
  formatIstTimestamp,
  getTransactionRowState,
  parseAdminDismissFlagError,
  parseFlaggedTransactions,
  serializeAdminLedgerFilter,
} from '@/lib/admin/ledger';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';
const UUID_4 = '44444444-4444-4444-8444-444444444444';

describe('serializeAdminLedgerFilter', () => {
  it('returns an empty filter object for default draft', () => {
    const result = serializeAdminLedgerFilter(EMPTY_ADMIN_LEDGER_FILTER_DRAFT);
    expect(result).toEqual({ ok: true, filter: {} });
    if (result.ok) {
      expect(countActiveAdminLedgerFilters(result.filter)).toBe(0);
    }
  });

  it('includes admin-only include_deleted and is_flagged alongside standard filters', () => {
    const result = serializeAdminLedgerFilter({
      search: '  water tanker  ',
      date_from: '2026-12-01',
      date_to: '2026-12-08',
      type: 'debit',
      payment_mode: 'cash',
      category_id: UUID_1,
      flat_id: UUID_2,
      is_flagged: true,
      include_deleted: true,
    });

    expect(result).toEqual({
      ok: true,
      filter: {
        search: 'water tanker',
        date_from: '2026-12-01',
        date_to: '2026-12-08',
        type: 'debit',
        payment_mode: 'cash',
        category_id: UUID_1,
        flat_id: UUID_2,
        is_flagged: true,
        include_deleted: true,
      },
    });
    if (result.ok) {
      expect(countActiveAdminLedgerFilters(result.filter)).toBe(9);
    }
  });

  it('rejects date_from > date_to via LedgerFilterSchema', () => {
    const result = serializeAdminLedgerFilter({
      date_from: '2026-12-20',
      date_to: '2026-12-10',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/date_to must be on or after date_from/i);
    }
  });
});

describe('getTransactionRowState', () => {
  it('prioritizes deleted over flagged and active', () => {
    expect(getTransactionRowState({ deleted_at: '2026-12-08T05:00:00Z', is_flagged: true })).toBe(
      'deleted',
    );
    expect(getTransactionRowState({ deleted_at: null, is_flagged: true })).toBe('flagged');
    expect(getTransactionRowState({ deleted_at: null, is_flagged: false })).toBe('active');
  });
});

describe('parseFlaggedTransactions', () => {
  it('normalizes PostgREST joined category and maintenance allocations', () => {
    const rows = parseFlaggedTransactions([
      {
        id: UUID_1,
        client_request_id: UUID_2,
        type: 'credit',
        transfer_direction: null,
        payment_mode: 'upi_bank',
        amount_paise: 150000,
        category_id: UUID_3,
        description: 'Flat 101 maintenance',
        transaction_date: '2026-12-08',
        receipt_storage_path: null,
        ai_parse_log_id: null,
        ai_parse_entry_index: null,
        is_flagged: true,
        flag_note: 'Duplicate check needed',
        flagged_by: UUID_4,
        flagged_at: '2026-12-08T06:30:00.000Z',
        deleted_at: null,
        deleted_by: null,
        delete_reason: null,
        version: 2,
        created_by: UUID_4,
        created_at: '2026-12-08T06:00:00.000Z',
        updated_by: UUID_4,
        updated_at: '2026-12-08T06:30:00.000Z',
        category: {
          slug: 'monthly_maintenance',
          name: 'Monthly Maintenance',
          kind: 'credit',
        },
        maintenance_allocations: [
          {
            id: UUID_2,
            flat_id: UUID_3,
            billing_month: '2026-12',
            amount_paise: 150000,
            flat: { flat_number: '101' },
          },
        ],
      },
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]?.category_name).toBe('Monthly Maintenance');
    expect(rows[0]?.allocations[0]?.flat_number).toBe('101');
  });
});

describe('parseAdminDismissFlagError', () => {
  it('detects Postgres 40001 version mismatch errors', () => {
    const res = parseAdminDismissFlagError({
      code: '40001',
      message: 'Version mismatch for transaction',
    });
    expect(res.isVersionConflict).toBe(true);
    expect(res.message).toMatch(/modified by another session/i);
  });

  it('passes through non-conflict errors cleanly', () => {
    const res = parseAdminDismissFlagError({
      code: '22023',
      message: 'A non-empty reason is required to dismiss a flag',
    });
    expect(res.isVersionConflict).toBe(false);
    expect(res.message).toBe('A non-empty reason is required to dismiss a flag');
  });
});

describe('formatIstTimestamp', () => {
  it('formats valid timestamps in IST and returns em-dash for invalid/null', () => {
    expect(formatIstTimestamp(null)).toBe('—');
    expect(formatIstTimestamp('not-a-date')).toBe('—');
    expect(formatIstTimestamp('2026-12-08T06:30:00.000Z')).toContain('IST');
  });
});
