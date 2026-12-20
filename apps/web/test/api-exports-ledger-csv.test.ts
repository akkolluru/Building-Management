import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiAuthModule from '@/lib/api-auth';
import type { LedgerItemDto } from '@/lib/member/ledger';

const { mockRequireApiRole } = vi.hoisted(() => ({
  mockRequireApiRole: vi.fn(),
}));

vi.mock('@/lib/api-auth', async () => {
  const actual = await vi.importActual<typeof ApiAuthModule>('@/lib/api-auth');
  return {
    ...actual,
    requireApiRole: mockRequireApiRole,
  };
});

import { GET } from '@/app/api/exports/ledger-csv/route';
import { jsonNoStore } from '@/lib/api-auth';
import {
  buildCsv,
  buildLedgerCsv,
  escapeCsvCell,
  formatAllocationsForCsv,
  formatPaiseToCsvDecimal,
  neutralizeCsvFormula,
} from '@/lib/exports/csv';

const ADMIN_ID = '11111111-1111-1111-1111-111111111111';
const TREASURER_ID = '22222222-2222-2222-2222-222222222222';
const REVOKED_CREATOR_ID = '33333333-3333-3333-3333-333333333333';
const FLAT_101_ID = 'aaaa1111-1111-1111-1111-111111111101';
const CAT_MAINT_ID = 'bbbb1111-1111-1111-1111-111111111101';
const CAT_REPAIR_ID = 'bbbb1111-1111-1111-1111-111111111102';

function makeUuid(index: number): string {
  return `99999999-9999-4999-8999-${index.toString(16).padStart(12, '0')}`;
}

function makeLedgerItem(overrides?: Partial<LedgerItemDto>): LedgerItemDto {
  return {
    id: makeUuid(1),
    client_request_id: makeUuid(101),
    type: 'credit',
    transfer_direction: null,
    payment_mode: 'upi_bank',
    amount_paise: 150_000,
    category_id: CAT_MAINT_ID,
    category_slug: 'monthly_maintenance',
    category_name: 'Monthly Maintenance',
    category_kind: 'credit',
    description: 'Oct maintenance Flat 101',
    transaction_date: '2026-10-15',
    receipt_storage_path: null,
    ai_parse_log_id: null,
    ai_parse_entry_index: null,
    is_flagged: false,
    flag_note: null,
    flagged_by: null,
    flagged_at: null,
    deleted_at: null,
    deleted_by: null,
    delete_reason: null,
    version: 1,
    created_by: TREASURER_ID,
    created_at: '2026-10-15T10:30:00.000Z',
    updated_by: TREASURER_ID,
    updated_at: '2026-10-15T10:30:00.000Z',
    allocations: [
      {
        id: makeUuid(201),
        flat_id: FLAT_101_ID,
        flat_number: '101',
        billing_month: '2026-10',
        amount_paise: 150_000,
      },
    ],
    ...overrides,
  };
}

/** Minimal RFC 4180 CSV parser for verifying exported rows round-trip cleanly. */
function parseCsvRows(csv: string): string[][] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentCell = '';
  let inQuotes = false;

  for (let i = 0; i < csv.length; i += 1) {
    const ch = csv[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (csv[i + 1] === '"') {
          currentCell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        currentCell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      currentRow.push(currentCell);
      currentCell = '';
    } else if (ch === '\r' && csv[i + 1] === '\n') {
      currentRow.push(currentCell);
      rows.push(currentRow);
      currentRow = [];
      currentCell = '';
      i += 1;
    } else if (ch === '\n') {
      currentRow.push(currentCell);
      rows.push(currentRow);
      currentRow = [];
      currentCell = '';
    } else {
      currentCell += ch;
    }
  }

  if (currentCell.length > 0 || currentRow.length > 0) {
    currentRow.push(currentCell);
    rows.push(currentRow);
  }

  return rows;
}

function createMockSupabase(options?: {
  pages?: Array<{
    items: LedgerItemDto[];
    next_cursor: { transaction_date: string; created_at: string; id: string } | null;
    has_more: boolean;
  }>;
  ledgerError?: { code?: string; message: string } | null;
  displayNames?: Array<{ id: string; full_name: string; role: 'member' | 'treasurer' | 'admin' }>;
  displayNamesError?: { code?: string; message: string } | null;
}) {
  const pages = options?.pages ?? [
    {
      items: [makeLedgerItem()],
      next_cursor: null,
      has_more: false,
    },
  ];
  let pageCallIndex = 0;

  const rpcSpy = vi.fn(async (fnName: string, _args?: Record<string, unknown>) => {
    if (fnName === 'get_ledger_page') {
      if (options?.ledgerError) {
        return { data: null, error: options.ledgerError };
      }
      const page = pages[pageCallIndex] ?? { items: [], next_cursor: null, has_more: false };
      pageCallIndex += 1;
      return { data: page, error: null };
    }

    if (fnName === 'get_active_user_display_names') {
      if (options?.displayNamesError) {
        return { data: null, error: options.displayNamesError };
      }
      return {
        data: options?.displayNames ?? [
          { id: ADMIN_ID, full_name: 'Admin User', role: 'admin' },
          { id: TREASURER_ID, full_name: 'Treasurer User', role: 'treasurer' },
        ],
        error: null,
      };
    }

    return { data: null, error: { message: `Unexpected RPC ${fnName}` } };
  });

  return {
    supabase: { rpc: rpcSpy } as unknown as SupabaseClient,
    rpcSpy,
  };
}

function mockAdminAuth(supabase: SupabaseClient) {
  mockRequireApiRole.mockResolvedValue({
    ok: true,
    authMethod: 'bearer',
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

describe('CSV utility & formula-injection neutralization', () => {
  it('neutralizes all CWE-1236 formula prefixes (=, +, -, @, tab, CR, leading whitespace)', () => {
    expect(neutralizeCsvFormula('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(neutralizeCsvFormula('+cmd|"/C calc"!A0')).toBe('\'+cmd|"/C calc"!A0');
    expect(neutralizeCsvFormula('-2+3')).toBe("'-2+3");
    expect(neutralizeCsvFormula('@SUM(1+1)*cmd')).toBe("'@SUM(1+1)*cmd");
    expect(neutralizeCsvFormula('\t=1+1')).toBe("'\t=1+1");
    expect(neutralizeCsvFormula('\r=1+1')).toBe("'\r=1+1");
    expect(neutralizeCsvFormula('   =HYPERLINK("http://evil")')).toBe(
      '\'   =HYPERLINK("http://evil")',
    );
    expect(neutralizeCsvFormula('\n-cmd')).toBe("'\n-cmd");
    expect(neutralizeCsvFormula("'=already-safe")).toBe("'=already-safe");
    expect(neutralizeCsvFormula('Normal water tanker description')).toBe(
      'Normal water tanker description',
    );
  });

  it('escapes commas, quotes, newlines, and formula payloads per RFC 4180', () => {
    expect(escapeCsvCell(null)).toBe('');
    expect(escapeCsvCell(undefined)).toBe('');
    expect(escapeCsvCell(true)).toBe('true');
    expect(escapeCsvCell(false)).toBe('false');
    expect(escapeCsvCell(1250)).toBe('1250');
    expect(escapeCsvCell(Number.NaN)).toBe('');
    expect(escapeCsvCell('Pump repair, wing A')).toBe('"Pump repair, wing A"');
    expect(escapeCsvCell('He said "paid"')).toBe('"He said ""paid"""');
    expect(escapeCsvCell('Line 1\nLine 2')).toBe('"Line 1\nLine 2"');
    expect(escapeCsvCell('=cmd|"calc",1')).toBe('"\'=cmd|""calc"",1"');
    expect(escapeCsvCell('\r=1+1')).toBe('"\'\r=1+1"');
  });

  it('formats paise into exact 2-decimal INR strings and formats allocations', () => {
    expect(formatPaiseToCsvDecimal(0)).toBe('0.00');
    expect(formatPaiseToCsvDecimal(50)).toBe('0.50');
    expect(formatPaiseToCsvDecimal(150_000)).toBe('1500.00');
    expect(formatPaiseToCsvDecimal(123_456_789)).toBe('1234567.89');

    expect(formatAllocationsForCsv([])).toBe('');
    expect(
      formatAllocationsForCsv([
        {
          id: makeUuid(1),
          flat_id: FLAT_101_ID,
          flat_number: '101',
          billing_month: '2026-10',
          amount_paise: 150_000,
        },
        {
          id: makeUuid(2),
          flat_id: FLAT_101_ID,
          flat_number: '101',
          billing_month: '2026-11',
          amount_paise: 150_050,
        },
      ]),
    ).toBe('101 (2026-10: 1500.00); 101 (2026-11: 1500.50)');
  });

  it('enforces matching column counts in buildCsv', () => {
    expect(() => buildCsv([], [])).toThrow('CSV headers must contain at least one column.');
    expect(() => buildCsv(['A', 'B'], [['only-one']])).toThrow('expected 2');
    expect(buildCsv(['A', 'B'], [['1', '2']])).toBe('A,B\r\n1,2\r\n');
  });

  it('builds formula-safe, privacy-safe ledger CSV with optional deleted columns', () => {
    const creditItem = makeLedgerItem({
      description: '=HYPERLINK("https://evil.example","Click"), cash',
      flag_note: '+bad_flag_note',
      is_flagged: true,
      receipt_storage_path: `${TREASURER_ID}/${makeUuid(50)}.jpg`,
    });
    const transferItem = makeLedgerItem({
      id: makeUuid(2),
      type: 'transfer',
      transfer_direction: 'cash_to_bank',
      payment_mode: null,
      category_id: null,
      category_slug: null,
      category_name: null,
      category_kind: null,
      amount_paise: 500_000,
      description: 'Cash deposit to bank',
      allocations: [],
      created_by: REVOKED_CREATOR_ID,
      deleted_at: '2026-10-16T05:00:00.000Z',
      delete_reason: '@SUM(1+1)',
    });

    const csvDefault = buildLedgerCsv([creditItem, transferItem], {
      [TREASURER_ID]: 'Treasurer User',
    });
    const rowsDefault = parseCsvRows(csvDefault);
    expect(rowsDefault).toHaveLength(3);
    expect(rowsDefault[0]).not.toContain('Deleted At (IST)');
    expect(rowsDefault[0]).not.toContain('Delete Reason');
    expect(rowsDefault[1]?.[7]).toBe('\'=HYPERLINK("https://evil.example","Click"), cash');
    expect(rowsDefault[1]?.[10]).toBe("'+bad_flag_note");
    expect(rowsDefault[1]?.[11]).toBe('Yes');
    expect(rowsDefault[1]?.[12]).toBe('Treasurer User');
    expect(rowsDefault[2]?.[2]).toBe('Transfer');
    expect(rowsDefault[2]?.[5]).toBe('Cash → Bank');
    expect(rowsDefault[2]?.[12]).toBe('Committee Member');
    expect(csvDefault).not.toContain('@example.com');

    const csvWithDeleted = buildLedgerCsv(
      [creditItem, transferItem],
      { [TREASURER_ID]: 'Treasurer User' },
      { includeDeletedColumns: true },
    );
    const rowsWithDeleted = parseCsvRows(csvWithDeleted);
    expect(rowsWithDeleted[0]).toContain('Deleted At (IST)');
    expect(rowsWithDeleted[0]).toContain('Delete Reason');
    expect(rowsWithDeleted[2]?.[15]).toBe("'@SUM(1+1)");
  });
});

describe('GET /api/exports/ledger-csv', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('propagates 401 and 403 guard failures with no-store headers without querying DB', async () => {
    mockRequireApiRole.mockResolvedValue({
      ok: false,
      response: jsonNoStore({ error: 'Unauthorized: authentication required' }, { status: 401 }),
    });

    const unauthRes = await GET(new Request('http://127.0.0.1:3000/api/exports/ledger-csv'));
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get('cache-control')).toBe('no-store, private');
    expect(mockRequireApiRole).toHaveBeenCalledWith(expect.any(Request), ['admin']);

    mockRequireApiRole.mockResolvedValue({
      ok: false,
      response: jsonNoStore({ error: 'Forbidden: insufficient role permissions' }, { status: 403 }),
    });

    const forbiddenRes = await GET(new Request('http://127.0.0.1:3000/api/exports/ledger-csv'));
    expect(forbiddenRes.status).toBe(403);
    expect(forbiddenRes.headers.get('cache-control')).toBe('no-store, private');
  });

  it('returns 400 for invalid filter query parameters', async () => {
    const { supabase, rpcSpy } = createMockSupabase();
    mockAdminAuth(supabase);

    const invalidUrls = [
      'http://127.0.0.1:3000/api/exports/ledger-csv?month=2026-13',
      'http://127.0.0.1:3000/api/exports/ledger-csv?date_from=2026-02-30',
      'http://127.0.0.1:3000/api/exports/ledger-csv?date_from=2026-10-20&date_to=2026-10-01',
      'http://127.0.0.1:3000/api/exports/ledger-csv?type=invalid',
      'http://127.0.0.1:3000/api/exports/ledger-csv?payment_mode=card',
      'http://127.0.0.1:3000/api/exports/ledger-csv?category_id=not-a-uuid',
      'http://127.0.0.1:3000/api/exports/ledger-csv?flat_id=not-a-uuid',
      'http://127.0.0.1:3000/api/exports/ledger-csv?is_flagged=maybe',
      'http://127.0.0.1:3000/api/exports/ledger-csv?include_deleted=yes',
      `http://127.0.0.1:3000/api/exports/ledger-csv?search=${'x'.repeat(101)}`,
    ];

    for (const url of invalidUrls) {
      const res = await GET(new Request(url));
      expect(res.status, url).toBe(400);
      expect(res.headers.get('cache-control')).toBe('no-store, private');
    }

    expect(rpcSpy).not.toHaveBeenCalled();
  });

  it('forwards validated filters, paginates via keyset cursor, and returns safe CSV headers', async () => {
    const item1 = makeLedgerItem({
      id: makeUuid(1),
      description: '=cmd|"/C calc"!A0',
      transaction_date: '2026-10-20',
    });
    const item2 = makeLedgerItem({
      id: makeUuid(2),
      type: 'debit',
      category_id: CAT_REPAIR_ID,
      category_slug: 'repairs',
      category_name: 'Repairs & Maintenance',
      category_kind: 'debit',
      payment_mode: 'cash',
      amount_paise: 42_550,
      description: 'Lift service, "urgent"',
      transaction_date: '2026-10-12',
      allocations: [],
      deleted_at: '2026-10-21T08:00:00.000Z',
      delete_reason: '-duplicate',
    });

    const cursor1 = {
      transaction_date: item1.transaction_date,
      created_at: item1.created_at,
      id: item1.id,
    };

    const { supabase, rpcSpy } = createMockSupabase({
      pages: [
        { items: [item1], next_cursor: cursor1, has_more: true },
        { items: [item2], next_cursor: null, has_more: false },
      ],
    });
    mockAdminAuth(supabase);

    const url =
      `http://127.0.0.1:3000/api/exports/ledger-csv` +
      `?month=2026-10&type=debit&payment_mode=cash&category_id=${CAT_REPAIR_ID}` +
      `&flat_id=${FLAT_101_ID}&search=%20lift%20&is_flagged=false&include_deleted=true`;

    const res = await GET(new Request(url));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="ledger-2026-10.csv"',
    );
    expect(res.headers.get('cache-control')).toBe('no-store, private');
    expect(res.headers.get('pragma')).toBe('no-cache');
    expect(res.headers.get('vary')).toBe('Authorization, Cookie');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');

    const expectedFilter = {
      month: '2026-10',
      type: 'debit',
      payment_mode: 'cash',
      category_id: CAT_REPAIR_ID,
      flat_id: FLAT_101_ID,
      search: 'lift',
      is_flagged: false,
      include_deleted: true,
    };

    expect(rpcSpy).toHaveBeenCalledWith('get_ledger_page', {
      p_filters: expectedFilter,
      p_cursor: null,
      p_limit: 100,
    });
    expect(rpcSpy).toHaveBeenCalledWith('get_ledger_page', {
      p_filters: expectedFilter,
      p_cursor: cursor1,
      p_limit: 100,
    });
    expect(rpcSpy).toHaveBeenCalledWith('get_active_user_display_names');

    const csvText = await res.text();
    const rows = parseCsvRows(csvText);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain('Deleted At (IST)');
    expect(rows[1]?.[7]).toBe('\'=cmd|"/C calc"!A0');
    expect(rows[2]?.[6]).toBe('425.50');
    expect(rows[2]?.[7]).toBe('Lift service, "urgent"');
    expect(rows[2]?.[15]).toBe("'-duplicate");
  });

  it('uses date-range filename when date_from/date_to are supplied and returns header-only CSV when empty', async () => {
    const { supabase } = createMockSupabase({
      pages: [{ items: [], next_cursor: null, has_more: false }],
    });
    mockAdminAuth(supabase);

    const res = await GET(
      new Request(
        'http://127.0.0.1:3000/api/exports/ledger-csv?date_from=2026-10-01&date_to=2026-10-31',
      ),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="ledger-2026-10-01-to-2026-10-31.csv"',
    );
    const rows = parseCsvRows(await res.text());
    expect(rows).toHaveLength(1);
    expect(rows[0]?.[0]).toBe('Transaction ID');
  });

  it('maps RPC errors cleanly and fails closed on duplicate cursor loops', async () => {
    const forbiddenDb = createMockSupabase({
      ledgerError: { code: '42501', message: 'Forbidden' },
    });
    mockAdminAuth(forbiddenDb.supabase);
    const res403 = await GET(new Request('http://127.0.0.1:3000/api/exports/ledger-csv'));
    expect(res403.status).toBe(403);
    expect(res403.headers.get('cache-control')).toBe('no-store, private');

    const badFilterDb = createMockSupabase({
      ledgerError: { code: '22023', message: 'Invalid filter' },
    });
    mockAdminAuth(badFilterDb.supabase);
    const res400 = await GET(new Request('http://127.0.0.1:3000/api/exports/ledger-csv'));
    expect(res400.status).toBe(400);

    const item1 = makeLedgerItem();
    const stuckCursor = {
      transaction_date: item1.transaction_date,
      created_at: item1.created_at,
      id: item1.id,
    };
    const loopDb = createMockSupabase({
      pages: [
        { items: [item1], next_cursor: stuckCursor, has_more: true },
        { items: [item1], next_cursor: stuckCursor, has_more: true },
      ],
    });
    mockAdminAuth(loopDb.supabase);
    const resLoop = await GET(new Request('http://127.0.0.1:3000/api/exports/ledger-csv'));
    expect(resLoop.status).toBe(500);
    expect(resLoop.headers.get('cache-control')).toBe('no-store, private');
  });
});
