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
  UTF8_BOM,
} from '@/lib/exports/csv';

const ADMIN_ID = '11111111-1111-1111-1111-111111111111';
const TREASURER_ID = '22222222-2222-2222-2222-222222222222';
const REVOKED_CREATOR_ID = '33333333-3333-3333-3333-333333333333';
const FLAT_101_ID = 'aaaa1111-1111-1111-1111-111111111101';
const CAT_MAINT_ID = 'bbbb1111-1111-1111-1111-111111111101';
const CAT_REPAIR_ID = 'bbbb1111-1111-1111-1111-111111111102';

interface RawMockTransactionRow {
  id: string;
  client_request_id: string;
  type: 'credit' | 'debit' | 'transfer';
  transfer_direction: 'cash_to_bank' | 'bank_to_cash' | null;
  payment_mode: 'cash' | 'upi_bank' | null;
  amount_paise: number;
  category_id: string | null;
  description: string;
  transaction_date: string;
  receipt_storage_path: string | null;
  ai_parse_log_id: string | null;
  ai_parse_entry_index: number | null;
  is_flagged: boolean;
  flag_note: string | null;
  flagged_by: string | null;
  flagged_at: string | null;
  deleted_at: string | null;
  deleted_by: string | null;
  delete_reason: string | null;
  version: number;
  created_by: string;
  created_at: string;
  updated_by: string;
  updated_at: string;
  category: { slug: string; name: string; kind: 'credit' | 'debit' } | null;
  maintenance_allocations: Array<{
    id: string;
    flat_id: string;
    billing_month: string;
    amount_paise: number;
    flat: { flat_number: string } | null;
  }>;
}

interface RecordedTransactionQuery {
  selectClause: string;
  filters: Array<{ op: string; args: unknown[] }>;
  orders: Array<{ column: string; ascending: boolean }>;
  range: { from: number; to: number } | null;
}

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

function makeRawTransactionRow(overrides?: Partial<RawMockTransactionRow>): RawMockTransactionRow {
  return {
    id: makeUuid(1),
    client_request_id: makeUuid(101),
    type: 'credit',
    transfer_direction: null,
    payment_mode: 'upi_bank',
    amount_paise: 150_000,
    category_id: CAT_MAINT_ID,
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
    category: {
      slug: 'monthly_maintenance',
      name: 'Monthly Maintenance',
      kind: 'credit',
    },
    maintenance_allocations: [
      {
        id: makeUuid(201),
        flat_id: FLAT_101_ID,
        billing_month: '2026-10',
        amount_paise: 150_000,
        flat: { flat_number: '101' },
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

/** Asserts raw UTF-8 BOM (0xEF 0xBB 0xBF / \uFEFF) and returns the CSV body without BOM. */
async function readCsvResponseCheckingBom(res: Response): Promise<string> {
  const bytes = new Uint8Array(await res.arrayBuffer());
  expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
  const decoded = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
  expect(decoded.startsWith(UTF8_BOM)).toBe(true);
  return decoded.slice(UTF8_BOM.length);
}

function createMockSupabase(options?: {
  rows?: RawMockTransactionRow[];
  pagesByCallIndex?: RawMockTransactionRow[][];
  queryError?: { code?: string; message: string } | null;
  displayNames?: Array<{ id: string; full_name: string; role: 'member' | 'treasurer' | 'admin' }>;
  displayNamesError?: { code?: string; message: string } | null;
}) {
  const allRows = options?.rows ?? [makeRawTransactionRow()];
  const recordedQueries: RecordedTransactionQuery[] = [];
  let pageCallIndex = 0;

  const fromSpy = vi.fn((tableName: string) => {
    expect(tableName).toBe('transactions');
    return {
      select: (selectClause: string) => {
        const record: RecordedTransactionQuery = {
          selectClause,
          filters: [],
          orders: [],
          range: null,
        };
        recordedQueries.push(record);

        const builder = {
          is: (col: string, val: unknown) => {
            record.filters.push({ op: 'is', args: [col, val] });
            return builder;
          },
          gte: (col: string, val: unknown) => {
            record.filters.push({ op: 'gte', args: [col, val] });
            return builder;
          },
          lte: (col: string, val: unknown) => {
            record.filters.push({ op: 'lte', args: [col, val] });
            return builder;
          },
          eq: (col: string, val: unknown) => {
            record.filters.push({ op: 'eq', args: [col, val] });
            return builder;
          },
          ilike: (col: string, val: unknown) => {
            record.filters.push({ op: 'ilike', args: [col, val] });
            return builder;
          },
          order: (column: string, opts?: { ascending?: boolean }) => {
            record.orders.push({ column, ascending: opts?.ascending ?? true });
            return builder;
          },
          range: async (from: number, to: number) => {
            record.range = { from, to };
            if (options?.queryError) {
              return { data: null, error: options.queryError };
            }
            if (options?.pagesByCallIndex) {
              const page = options.pagesByCallIndex[pageCallIndex] ?? [];
              pageCallIndex += 1;
              return { data: page, error: null };
            }
            return { data: allRows.slice(from, to + 1), error: null };
          },
        };

        return builder;
      },
    };
  });

  const rpcSpy = vi.fn(async (fnName: string) => {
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
    supabase: { from: fromSpy, rpc: rpcSpy } as unknown as SupabaseClient,
    fromSpy,
    rpcSpy,
    recordedQueries,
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

  it('enforces matching column counts and prepends UTF-8 BOM in buildCsv', () => {
    expect(UTF8_BOM).toBe('\uFEFF');
    expect(() => buildCsv([], [])).toThrow('CSV headers must contain at least one column.');
    expect(() => buildCsv(['A', 'B'], [['only-one']])).toThrow('expected 2');
    expect(buildCsv(['A', 'B'], [['1', '2']])).toBe(`${UTF8_BOM}A,B\r\n1,2\r\n`);
  });

  it('builds formula-safe, privacy-safe ledger CSV with UTF-8 BOM and optional deleted columns', () => {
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
    expect(csvDefault.startsWith(UTF8_BOM)).toBe(true);
    expect(csvDefault.slice(1).startsWith(UTF8_BOM)).toBe(false);
    const rowsDefault = parseCsvRows(csvDefault.slice(UTF8_BOM.length));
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
    expect(csvWithDeleted.startsWith(UTF8_BOM)).toBe(true);
    const rowsWithDeleted = parseCsvRows(csvWithDeleted.slice(UTF8_BOM.length));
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
    const { supabase, fromSpy, rpcSpy } = createMockSupabase();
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

    expect(fromSpy).not.toHaveBeenCalled();
    expect(rpcSpy).not.toHaveBeenCalled();
  });

  it('queries caller-RLS transactions ASC in 1,000-row chunks, forwards all filters, and prepends UTF-8 BOM', async () => {
    const earlierItem = makeRawTransactionRow({
      id: makeUuid(1),
      type: 'debit',
      category_id: CAT_REPAIR_ID,
      category: { slug: 'repairs', name: 'Repairs & Maintenance', kind: 'debit' },
      payment_mode: 'cash',
      amount_paise: 42_550,
      description: 'Lift service, "urgent"',
      transaction_date: '2026-10-12',
      created_at: '2026-10-12T08:00:00.000Z',
      maintenance_allocations: [],
      deleted_at: '2026-10-21T08:00:00.000Z',
      deleted_by: ADMIN_ID,
      delete_reason: '-duplicate',
    });
    const laterItem = makeRawTransactionRow({
      id: makeUuid(2),
      type: 'debit',
      category_id: CAT_REPAIR_ID,
      category: { slug: 'repairs', name: 'Repairs & Maintenance', kind: 'debit' },
      payment_mode: 'cash',
      description: '=cmd|"/C calc"!A0',
      transaction_date: '2026-10-20',
      created_at: '2026-10-20T09:00:00.000Z',
      maintenance_allocations: [],
    });

    const { supabase, rpcSpy, recordedQueries } = createMockSupabase({
      rows: [earlierItem, laterItem],
    });
    mockAdminAuth(supabase);

    const url =
      `http://127.0.0.1:3000/api/exports/ledger-csv` +
      `?month=2026-10&type=debit&payment_mode=cash&category_id=${CAT_REPAIR_ID}` +
      `&flat_id=${FLAT_101_ID}&search=%20lift%25_100%20&is_flagged=false&include_deleted=true`;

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

    expect(recordedQueries).toHaveLength(1);
    const q = recordedQueries[0]!;
    expect(q.selectClause).toContain('flat_filter:maintenance_allocations!inner(flat_id)');
    expect(q.filters).not.toContainEqual({ op: 'is', args: ['deleted_at', null] });
    expect(q.filters).toContainEqual({ op: 'gte', args: ['transaction_date', '2026-10-01'] });
    expect(q.filters).toContainEqual({ op: 'lte', args: ['transaction_date', '2026-10-31'] });
    expect(q.filters).toContainEqual({ op: 'eq', args: ['type', 'debit'] });
    expect(q.filters).toContainEqual({ op: 'eq', args: ['payment_mode', 'cash'] });
    expect(q.filters).toContainEqual({ op: 'eq', args: ['category_id', CAT_REPAIR_ID] });
    expect(q.filters).toContainEqual({ op: 'eq', args: ['flat_filter.flat_id', FLAT_101_ID] });
    expect(q.filters).toContainEqual({ op: 'ilike', args: ['description', '%lift\\%\\_100%'] });
    expect(q.filters).toContainEqual({ op: 'eq', args: ['is_flagged', false] });
    expect(q.orders).toEqual([
      { column: 'transaction_date', ascending: true },
      { column: 'created_at', ascending: true },
      { column: 'id', ascending: true },
    ]);
    expect(q.range).toEqual({ from: 0, to: 999 });
    expect(rpcSpy).toHaveBeenCalledWith('get_active_user_display_names');

    const csvWithoutBom = await readCsvResponseCheckingBom(res);
    const rows = parseCsvRows(csvWithoutBom);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain('Deleted At (IST)');
    // Verify chronological ASC ordering: 2026-10-12 comes before 2026-10-20
    expect(rows[1]?.[1]).toBe('2026-10-12');
    expect(rows[1]?.[6]).toBe('425.50');
    expect(rows[1]?.[7]).toBe('Lift service, "urgent"');
    expect(rows[1]?.[15]).toBe("'-duplicate");
    expect(rows[2]?.[1]).toBe('2026-10-20');
    expect(rows[2]?.[7]).toBe('\'=cmd|"/C calc"!A0');
  });

  it('paginates >1,000 rows in 1,000-row ASC chunks across multiple pages with UTF-8 BOM', async () => {
    const totalRows = 2001;
    const allRows: RawMockTransactionRow[] = Array.from({ length: totalRows }, (_, index) => {
      const month = Math.floor(index / 200) + 1;
      const day = (index % 28) + 1;
      const dateStr = `2026-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      return makeRawTransactionRow({
        id: makeUuid(index + 1),
        client_request_id: makeUuid(10_000 + index + 1),
        description: `Row ${index + 1}`,
        transaction_date: dateStr,
        created_at: `2026-01-01T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
        amount_paise: (index + 1) * 100,
        maintenance_allocations: [],
      });
    });

    const { supabase, recordedQueries } = createMockSupabase({ rows: allRows });
    mockAdminAuth(supabase);

    const res = await GET(new Request('http://127.0.0.1:3000/api/exports/ledger-csv'));
    expect(res.status).toBe(200);

    expect(recordedQueries.map((q) => q.range)).toEqual([
      { from: 0, to: 999 },
      { from: 1000, to: 1999 },
      { from: 2000, to: 2999 },
    ]);
    for (const q of recordedQueries) {
      expect(q.filters).toContainEqual({ op: 'is', args: ['deleted_at', null] });
      expect(q.orders).toEqual([
        { column: 'transaction_date', ascending: true },
        { column: 'created_at', ascending: true },
        { column: 'id', ascending: true },
      ]);
    }

    const csvWithoutBom = await readCsvResponseCheckingBom(res);
    const rows = parseCsvRows(csvWithoutBom);
    expect(rows).toHaveLength(1 + totalRows);
    expect(rows[1]?.[0]).toBe(makeUuid(1));
    expect(rows[1]?.[7]).toBe('Row 1');
    expect(rows[1001]?.[0]).toBe(makeUuid(1001));
    expect(rows[1001]?.[7]).toBe('Row 1001');
    expect(rows[2001]?.[0]).toBe(makeUuid(2001));
    expect(rows[2001]?.[7]).toBe('Row 2001');
  });

  it('handles exact 1,000-row boundary cleanly without duplicate rows', async () => {
    const exactRows: RawMockTransactionRow[] = Array.from({ length: 1000 }, (_, index) =>
      makeRawTransactionRow({
        id: makeUuid(index + 1),
        client_request_id: makeUuid(20_000 + index + 1),
        description: `Boundary ${index + 1}`,
        transaction_date: '2026-10-01',
        maintenance_allocations: [],
      }),
    );

    const { supabase, recordedQueries } = createMockSupabase({ rows: exactRows });
    mockAdminAuth(supabase);

    const res = await GET(new Request('http://127.0.0.1:3000/api/exports/ledger-csv'));
    expect(res.status).toBe(200);
    expect(recordedQueries.map((q) => q.range)).toEqual([
      { from: 0, to: 999 },
      { from: 1000, to: 1999 },
    ]);

    const csvWithoutBom = await readCsvResponseCheckingBom(res);
    const rows = parseCsvRows(csvWithoutBom);
    expect(rows).toHaveLength(1001);
  });

  it('uses date-range filename when date_from/date_to are supplied and returns header-only BOM CSV when empty', async () => {
    const { supabase, recordedQueries } = createMockSupabase({ rows: [] });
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
    expect(recordedQueries[0]?.filters).toContainEqual({
      op: 'gte',
      args: ['transaction_date', '2026-10-01'],
    });
    expect(recordedQueries[0]?.filters).toContainEqual({
      op: 'lte',
      args: ['transaction_date', '2026-10-31'],
    });
    expect(recordedQueries[0]?.filters).toContainEqual({ op: 'is', args: ['deleted_at', null] });

    const csvWithoutBom = await readCsvResponseCheckingBom(res);
    const rows = parseCsvRows(csvWithoutBom);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.[0]).toBe('Transaction ID');
  });

  it('maps query errors cleanly and fails closed on duplicate pagination chunks', async () => {
    const forbiddenDb = createMockSupabase({
      queryError: { code: '42501', message: 'Forbidden' },
    });
    mockAdminAuth(forbiddenDb.supabase);
    const res403 = await GET(new Request('http://127.0.0.1:3000/api/exports/ledger-csv'));
    expect(res403.status).toBe(403);
    expect(res403.headers.get('cache-control')).toBe('no-store, private');

    const badFilterDb = createMockSupabase({
      queryError: { code: '22023', message: 'Invalid filter' },
    });
    mockAdminAuth(badFilterDb.supabase);
    const res400 = await GET(new Request('http://127.0.0.1:3000/api/exports/ledger-csv'));
    expect(res400.status).toBe(400);

    const duplicateChunk = Array.from({ length: 1000 }, (_, index) =>
      makeRawTransactionRow({
        id: makeUuid(index + 1),
        client_request_id: makeUuid(30_000 + index + 1),
        maintenance_allocations: [],
      }),
    );
    const loopDb = createMockSupabase({
      pagesByCallIndex: [duplicateChunk, duplicateChunk],
    });
    mockAdminAuth(loopDb.supabase);
    const resLoop = await GET(new Request('http://127.0.0.1:3000/api/exports/ledger-csv'));
    expect(resLoop.status).toBe(500);
    expect(resLoop.headers.get('cache-control')).toBe('no-store, private');
  });
});
