import type { MonthlySummaryDto } from '@repo/shared';
import type { SupabaseClient } from '@supabase/supabase-js';
import { PDFDocument } from 'pdf-lib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiAuthModule from '@/lib/api-auth';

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

import {
  GET as getLedgerCsv,
  maxDuration as ledgerCsvMaxDuration,
} from '@/app/api/exports/ledger-csv/route';
import {
  GET as getMonthlyPdf,
  maxDuration as monthlyPdfMaxDuration,
} from '@/app/api/exports/monthly-pdf/route';
import {
  type AiParseLogsQueryClient,
  fetchAiParseLogsPage,
  formatConfirmedDiffEntries,
  formatDiffValue,
  MAX_AI_INSPECTOR_PAGE,
  parseAiInspectorSearchParams,
  sanitizePostgrestIlikeTerm,
} from '@/lib/admin/ai-inspector';
import {
  type AuditLogsQueryClient,
  fetchAuditLogsPage,
  MAX_AUDIT_ENTITY_ID_LENGTH,
  MAX_AUDIT_PAGE,
  parseAuditSearchParams,
} from '@/lib/admin/audit';
import { buildSixMonthWindow, resolveOverviewMonthParam } from '@/lib/admin/overview';
import { renderMonthlyStatementPdf } from '@/lib/exports/monthly-pdf-renderer';
import {
  fetchActiveTransactionsInPeriod,
  MAX_STATEMENT_PAGES,
  TRANSACTIONS_PAGE_SIZE,
} from '@/lib/exports/monthly-statement';
import type { MonthlyStatementData } from '@/lib/exports/monthly-statement-types';

function makeUuid(index: number): string {
  return `aaaaaaaa-aaaa-4aaa-8aaa-${index.toString(16).padStart(12, '0')}`;
}

function mockAuthUser(userId: string, supabase: SupabaseClient) {
  mockRequireApiRole.mockResolvedValue({
    ok: true,
    authMethod: 'bearer',
    authUser: { id: userId },
    user: {
      id: userId,
      email: 'admin@example.com',
      full_name: 'Admin User',
      role: 'admin',
      flat_id: null,
      revoked_at: null,
    },
    supabase,
  });
}

function buildMinimalSummary(month = '2026-10'): MonthlySummaryDto {
  return {
    month,
    is_partial_inception: false,
    period_start_date: `${month}-01`,
    period_end_date: `${month}-31`,
    opening_cash_paise: 100_000,
    opening_bank_paise: 200_000,
    opening_total_paise: 300_000,
    credits_cash_paise: 0,
    credits_bank_paise: 0,
    total_credits_paise: 0,
    debits_cash_paise: 0,
    debits_bank_paise: 0,
    total_debits_paise: 0,
    transfers_cash_to_bank_paise: 0,
    transfers_bank_to_cash_paise: 0,
    closing_cash_paise: 100_000,
    closing_bank_paise: 200_000,
    closing_total_paise: 300_000,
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
    post_month_adjustments_detected: false,
  };
}

describe('web-hardening-iter1: SSR query bounds & error sanitization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('resolveOverviewMonthParam bounds', () => {
    it('falls back safely to currentIstMonth for out-of-bounds months like 0000-01 and 9999-12 without throwing', () => {
      expect(resolveOverviewMonthParam('0000-01', '2026-12')).toBe('2026-12');
      expect(resolveOverviewMonthParam('9999-12', '2026-12')).toBe('2026-12');
      expect(resolveOverviewMonthParam('1969-12', '2026-12')).toBe('2026-12');
      expect(resolveOverviewMonthParam('2101-01', '2026-12')).toBe('2026-12');

      expect(resolveOverviewMonthParam('1970-01', '2026-12')).toBe('1970-01');
      expect(resolveOverviewMonthParam('2100-12', '2026-12')).toBe('2100-12');

      expect(() =>
        buildSixMonthWindow(resolveOverviewMonthParam('0000-01', '2026-12')),
      ).not.toThrow();
      expect(() =>
        buildSixMonthWindow(resolveOverviewMonthParam('9999-12', '2026-12')),
      ).not.toThrow();
    });
  });

  describe('parseAuditSearchParams & parseAiInspectorSearchParams bounds', () => {
    it('clamps huge page=99999999999999, rejects non-integer page values, and bounds entity_id <= 64 chars', () => {
      const oversizedEntityId = 'e'.repeat(200);
      const parsedHuge = parseAuditSearchParams({
        page: '99999999999999',
        entity_id: oversizedEntityId,
      });

      expect(parsedHuge.page).toBe(MAX_AUDIT_PAGE);
      expect(parsedHuge.page).toBe(10_000);
      expect(parsedHuge.filters.entity_id).toHaveLength(MAX_AUDIT_ENTITY_ID_LENGTH);
      expect(parsedHuge.filters.entity_id).toBe('e'.repeat(64));

      expect(parseAuditSearchParams({ page: '3abc' }).page).toBe(1);
      expect(parseAuditSearchParams({ page: '1.5' }).page).toBe(1);
      expect(parseAuditSearchParams({ page: '1e5' }).page).toBe(1);
      expect(parseAuditSearchParams({ page: '0' }).page).toBe(1);
      expect(parseAuditSearchParams({ page: '-50' }).page).toBe(1);

      const aiParsedHuge = parseAiInspectorSearchParams({
        page: '99999999999999',
      });
      expect(aiParsedHuge.page).toBe(MAX_AI_INSPECTOR_PAGE);
      expect(aiParsedHuge.page).toBe(10_000);
      expect(parseAiInspectorSearchParams({ page: '3abc' }).page).toBe(1);
      expect(parseAiInspectorSearchParams({ page: '2.5' }).page).toBe(1);
    });

    it('strips null bytes from query params in parseAuditSearchParams and parseAiInspectorSearchParams', () => {
      const auditParsed = parseAuditSearchParams({
        entity_id: 'tx-123\0abc',
        actor_id: `${makeUuid(1)}\0`,
        entity_type: 'transaction\0',
        action: 'edit\0',
      });
      expect(auditParsed.filters.entity_id).toBe('tx-123abc');
      expect(auditParsed.filters.entity_id).not.toContain('\0');
      expect(auditParsed.filters.actor_id).toBe(makeUuid(1));
      expect(auditParsed.filters.entity_type).toBe('transaction');
      expect(auditParsed.filters.action).toBe('edit');

      const auditOnlyNull = parseAuditSearchParams({ entity_id: '\0\0\0' });
      expect(auditOnlyNull.filters.entity_id).toBeUndefined();

      const aiParsed = parseAiInspectorSearchParams({
        search: 'plumber\0bill',
        status: 'failed\0',
        input_mode: 'text\0',
      });
      expect(aiParsed.search).toBe('plumberbill');
      expect(aiParsed.search).not.toContain('\0');
      expect(aiParsed.status).toBe('failed');
      expect(aiParsed.input_mode).toBe('text');

      expect(sanitizePostgrestIlikeTerm('watchman\0fee')).toBe('watchmanfee');
      expect(sanitizePostgrestIlikeTerm('\0\0')).toBe('');
    });

    it('handles non-integer and unsafe-integer *_paise values in formatDiffValue without throwing MoneyValidationError', () => {
      expect(() => formatDiffValue('amount_paise', 12.5)).not.toThrow();
      expect(formatDiffValue('amount_paise', 12.5)).toBe('12.5');
      expect(formatDiffValue('amount_paise', -99.95)).toBe('-99.95');

      const unsafePositive = Number.MAX_SAFE_INTEGER + 1;
      const unsafeLarge = 1e20;
      expect(() => formatDiffValue('amount_paise', unsafePositive)).not.toThrow();
      expect(formatDiffValue('amount_paise', unsafePositive)).toBe(String(unsafePositive));
      expect(() => formatDiffValue('amount_paise', unsafeLarge)).not.toThrow();
      expect(formatDiffValue('amount_paise', unsafeLarge)).toBe(String(unsafeLarge));
      expect(() => formatDiffValue('amount_paise', -1e20)).not.toThrow();

      // Safe integer paise still formats as INR
      expect(formatDiffValue('amount_paise', 50_000)).toBe('₹500 (50000 paise)');

      const entries = formatConfirmedDiffEntries({
        '0': {
          amount_paise: { before: 12.5, after: unsafeLarge },
        },
      });
      expect(entries).toHaveLength(1);
      expect(entries[0]?.fields[0]).toMatchObject({
        field: 'amount_paise',
        beforeDisplay: '12.5',
        afterDisplay: String(unsafeLarge),
      });
    });

    it('handles PostgREST PGRST103 / HTTP 416 gracefully with an empty page in audit and ai-inspector', async () => {
      const makeErrorAuditClient = (error: {
        code?: string;
        status?: number;
        message?: string;
      }): AuditLogsQueryClient => {
        const builder = {
          eq: () => builder,
          order: () => builder,
          range: () => builder,
          then: (onFulfilled: (val: { data: null; error: typeof error; count: null }) => unknown) =>
            Promise.resolve({ data: null, error, count: null }).then(onFulfilled),
        };
        return {
          from: () => ({ select: () => builder as never }),
        };
      };

      const pgrstAudit = await fetchAuditLogsPage(
        makeErrorAuditClient({ code: 'PGRST103', message: 'Requested range not satisfiable' }),
        {},
        500,
      );
      expect(pgrstAudit).toEqual({
        rows: [],
        hasMore: false,
        totalCount: 0,
        page: 500,
        pageSize: 25,
      });

      const status416Audit = await fetchAuditLogsPage(
        makeErrorAuditClient({ status: 416, message: 'Range Not Satisfiable' }),
        {},
        500,
      );
      expect(status416Audit.rows).toEqual([]);
      expect(status416Audit.hasMore).toBe(false);

      const makeErrorAiClient = (error: {
        code?: string;
        status?: number;
        message?: string;
      }): AiParseLogsQueryClient => {
        const builder = {
          eq: () => builder,
          or: () => builder,
          order: () => builder,
          range: () => builder,
          then: (onFulfilled: (val: { data: null; error: typeof error; count: null }) => unknown) =>
            Promise.resolve({ data: null, error, count: null }).then(onFulfilled),
        };
        return {
          from: () => ({ select: () => builder as never }),
        };
      };

      const pgrstAi = await fetchAiParseLogsPage(
        makeErrorAiClient({ code: 'PGRST103', message: 'Requested range not satisfiable' }),
        { status: 'all', input_mode: 'all', search: '', page: 500 },
      );
      expect(pgrstAi).toEqual({
        rows: [],
        totalCount: 0,
        page: 500,
        pageSize: 25,
        hasMore: false,
      });
    });
  });

  describe('fetchActiveTransactionsInPeriod pagination & stall guards', () => {
    it('enforces MAX_STATEMENT_PAGES = 100 and stops runaway pagination', async () => {
      expect(MAX_STATEMENT_PAGES).toBe(100);

      let callIndex = 0;
      const supabase = {
        from: () => {
          const builder = {
            select: () => builder,
            is: () => builder,
            gte: () => builder,
            lte: () => builder,
            order: () => builder,
            range: async () => {
              const pageOffset = callIndex * TRANSACTIONS_PAGE_SIZE;
              callIndex += 1;
              const rows = Array.from({ length: TRANSACTIONS_PAGE_SIZE }, (_, idx) => ({
                id: makeUuid(pageOffset + idx + 1),
                transaction_date: '2026-10-01',
                created_at: '2026-10-01T00:00:00.000Z',
                type: 'credit' as const,
                transfer_direction: null,
                payment_mode: 'cash' as const,
                amount_paise: 100,
                description: 'Item',
                is_flagged: false,
                created_by: makeUuid(999_999),
                category: { slug: 'maint', name: 'Maintenance', kind: 'credit' as const },
                maintenance_allocations: [],
              }));
              return { data: rows, error: null };
            },
          };
          return builder;
        },
      } as unknown as SupabaseClient;

      await expect(
        fetchActiveTransactionsInPeriod(supabase, '2026-10-01', '2026-10-31', new Map()),
      ).rejects.toThrow(/maximum page limit/i);
      expect(callIndex).toBe(MAX_STATEMENT_PAGES);
    });

    it('detects pagination stalls when duplicate rows are returned across pages', async () => {
      const duplicateChunk = Array.from({ length: TRANSACTIONS_PAGE_SIZE }, (_, idx) => ({
        id: makeUuid(idx + 1),
        transaction_date: '2026-10-01',
        created_at: '2026-10-01T00:00:00.000Z',
        type: 'debit' as const,
        transfer_direction: null,
        payment_mode: 'cash' as const,
        amount_paise: 100,
        description: 'Duplicate row',
        is_flagged: false,
        created_by: makeUuid(999_999),
        category: { slug: 'misc', name: 'Misc', kind: 'debit' as const },
        maintenance_allocations: [],
      }));

      const supabase = {
        from: () => {
          const builder = {
            select: () => builder,
            is: () => builder,
            gte: () => builder,
            lte: () => builder,
            order: () => builder,
            range: async () => ({ data: duplicateChunk, error: null }),
          };
          return builder;
        },
      } as unknown as SupabaseClient;

      await expect(
        fetchActiveTransactionsInPeriod(supabase, '2026-10-01', '2026-10-31', new Map()),
      ).rejects.toThrow(/stalled on duplicate page/i);
    });
  });

  describe('monthly-pdf-renderer long category & flat_number wrapping', () => {
    it('renders extremely long category names and flat numbers cleanly without throwing', async () => {
      const longCategoryName =
        'Extremely Long Building Society Maintenance & Capital Infrastructure Reserve Fund Category Name Without_Breaks_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ';
      const longFlatNumber = 'TOWER-NORTH-PENTHOUSE-1001A';

      const summary = buildMinimalSummary('2026-10');
      summary.credits_bank_paise = 250_000;
      summary.total_credits_paise = 250_000;
      summary.closing_bank_paise = 450_000;
      summary.closing_total_paise = 550_000;
      summary.category_totals = [
        {
          category_id: makeUuid(1),
          slug: 'long-category',
          name: longCategoryName,
          kind: 'credit',
          total_paise: 250_000,
        },
      ];

      const statementData: MonthlyStatementData = {
        month: '2026-10',
        generated_at_iso: '2026-10-31T10:00:00.000Z',
        opening_balance_date: '2026-04-01',
        billing_start_month: '2026-04',
        summary,
        maintenance_grid: {
          billing_month: '2026-10',
          rows: [
            {
              flat_id: makeUuid(2),
              flat_number: longFlatNumber,
              sort_order: 1,
              resident_name_snapshot: 'A very long resident name that wraps cleanly across lines',
              is_vacant: false,
              due_paise: 250_000,
              net_paid_paise: 250_000,
              flat_collected_paise: 250_000,
              flat_pending_paise: 0,
              is_exempt: false,
              status: 'Paid',
              cumulative_arrears_paise: 0,
            },
          ],
          total_due_paise: 250_000,
          total_collected_paise: 250_000,
          total_pending_dues_paise: 0,
          collection_rate_percent: 100,
          total_cumulative_arrears_paise: 0,
        },
        transactions: [],
      };

      const pdfBytes = await renderMonthlyStatementPdf(statementData);
      expect(Buffer.from(pdfBytes.slice(0, 5)).toString('ascii')).toBe('%PDF-');
      const doc = await PDFDocument.load(pdfBytes);
      expect(doc.getPageCount()).toBeGreaterThanOrEqual(1);
    });
  });

  describe('ledger-csv & monthly-pdf route hardening', () => {
    it('exports maxDuration = 30 on both export route handlers', () => {
      expect(ledgerCsvMaxDuration).toBe(30);
      expect(monthlyPdfMaxDuration).toBe(30);
    });

    it('returns static client-safe message on 22P02 / 22023 Postgres errors without leaking raw DB error', async () => {
      const leakedSecret = 'invalid input syntax for type uuid: "SECRET_INTERNAL_DETAIL"';
      const supabase = {
        from: () => {
          const builder = {
            select: () => builder,
            is: () => builder,
            gte: () => builder,
            lte: () => builder,
            eq: () => builder,
            ilike: () => builder,
            order: () => builder,
            range: async () => ({
              data: null,
              error: { code: '22P02', message: leakedSecret },
            }),
          };
          return builder;
        },
        rpc: async () => ({
          data: [],
          error: null,
        }),
      } as unknown as SupabaseClient;

      mockAuthUser(makeUuid(10), supabase);

      const res = await getLedgerCsv(new Request('http://127.0.0.1:3000/api/exports/ledger-csv'));
      expect(res.status).toBe(400);
      expect(res.headers.get('cache-control')).toContain('no-store');
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe('Invalid ledger filter parameters.');
      expect(body.error).not.toContain('SECRET_INTERNAL_DETAIL');
      expect(body.error).not.toContain('invalid input syntax');
    });

    it('enforces per-user sliding-window rate limit (10 req / 60s) on ledger-csv and monthly-pdf', async () => {
      const csvUserId = makeUuid(11);
      const csvSupabase = {
        from: () => {
          const builder = {
            select: () => builder,
            is: () => builder,
            gte: () => builder,
            lte: () => builder,
            eq: () => builder,
            ilike: () => builder,
            order: () => builder,
            range: async () => ({ data: [], error: null }),
          };
          return builder;
        },
        rpc: async () => ({ data: [], error: null }),
      } as unknown as SupabaseClient;

      mockAuthUser(csvUserId, csvSupabase);
      for (let i = 0; i < 10; i += 1) {
        const res = await getLedgerCsv(new Request('http://127.0.0.1:3000/api/exports/ledger-csv'));
        expect(res.status).toBe(200);
      }

      const csv429 = await getLedgerCsv(
        new Request('http://127.0.0.1:3000/api/exports/ledger-csv'),
      );
      expect(csv429.status).toBe(429);
      expect(Number(csv429.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(csv429.headers.get('cache-control')).toContain('no-store');

      const pdfUserId = makeUuid(12);
      const pdfSupabase = {
        from: () => ({
          select: () => ({
            eq: () => ({
              single: async () => ({
                data: { opening_balance_date: '2026-10-01', billing_start_month: '2026-10' },
                error: null,
              }),
            }),
          }),
        }),
      } as unknown as SupabaseClient;

      mockAuthUser(pdfUserId, pdfSupabase);
      for (let i = 0; i < 10; i += 1) {
        // 2026-09 is pre-inception -> fast 400 after slot acquisition without heavy PDF rendering
        const res = await getMonthlyPdf(
          new Request('http://127.0.0.1:3000/api/exports/monthly-pdf?month=2026-09'),
        );
        expect(res.status).toBe(400);
      }

      const pdf429 = await getMonthlyPdf(
        new Request('http://127.0.0.1:3000/api/exports/monthly-pdf?month=2026-09'),
      );
      expect(pdf429.status).toBe(429);
      expect(Number(pdf429.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(pdf429.headers.get('cache-control')).toContain('no-store');
    });

    it('enforces per-user concurrency cap (max 2 concurrent) on ledger-csv and monthly-pdf', async () => {
      const csvConcUserId = makeUuid(13);
      let releaseCsv!: () => void;
      const csvGate = new Promise<void>((resolve) => {
        releaseCsv = resolve;
      });

      const slowCsvSupabase = {
        from: () => {
          const builder = {
            select: () => builder,
            is: () => builder,
            gte: () => builder,
            lte: () => builder,
            eq: () => builder,
            ilike: () => builder,
            order: () => builder,
            range: async () => {
              await csvGate;
              return { data: [], error: null };
            },
          };
          return builder;
        },
        rpc: async () => ({ data: [], error: null }),
      } as unknown as SupabaseClient;

      mockAuthUser(csvConcUserId, slowCsvSupabase);
      const p1 = getLedgerCsv(new Request('http://127.0.0.1:3000/api/exports/ledger-csv'));
      const p2 = getLedgerCsv(new Request('http://127.0.0.1:3000/api/exports/ledger-csv'));
      await Promise.resolve();

      const thirdCsv = await getLedgerCsv(
        new Request('http://127.0.0.1:3000/api/exports/ledger-csv'),
      );
      expect(thirdCsv.status).toBe(429);
      expect(Number(thirdCsv.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(thirdCsv.headers.get('cache-control')).toContain('no-store');

      releaseCsv();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);

      // Concurrency slot released cleanly after completion
      const afterCsv = await getLedgerCsv(
        new Request('http://127.0.0.1:3000/api/exports/ledger-csv'),
      );
      expect(afterCsv.status).toBe(200);

      const pdfConcUserId = makeUuid(14);
      let releasePdf!: () => void;
      const pdfGate = new Promise<void>((resolve) => {
        releasePdf = resolve;
      });

      const slowPdfSupabase = {
        from: () => ({
          select: () => ({
            eq: () => ({
              single: async () => {
                await pdfGate;
                return {
                  data: { opening_balance_date: '2026-10-01', billing_start_month: '2026-10' },
                  error: null,
                };
              },
            }),
          }),
        }),
      } as unknown as SupabaseClient;

      mockAuthUser(pdfConcUserId, slowPdfSupabase);
      const pp1 = getMonthlyPdf(
        new Request('http://127.0.0.1:3000/api/exports/monthly-pdf?month=2026-09'),
      );
      const pp2 = getMonthlyPdf(
        new Request('http://127.0.0.1:3000/api/exports/monthly-pdf?month=2026-09'),
      );
      await Promise.resolve();

      const thirdPdf = await getMonthlyPdf(
        new Request('http://127.0.0.1:3000/api/exports/monthly-pdf?month=2026-09'),
      );
      expect(thirdPdf.status).toBe(429);
      expect(Number(thirdPdf.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(thirdPdf.headers.get('cache-control')).toContain('no-store');

      releasePdf();
      const [pr1, pr2] = await Promise.all([pp1, pp2]);
      expect(pr1.status).toBe(400);
      expect(pr2.status).toBe(400);
    });
  });
});
