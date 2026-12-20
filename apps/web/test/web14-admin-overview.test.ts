import type { MonthlySummaryDto } from '@repo/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  buildCategoryBreakdown,
  buildSelectableOverviewMonths,
  buildSixMonthWindow,
  downloadAuthenticatedExport,
  isPreInceptionMonth,
  parseContentDispositionFilename,
  parseMonthlySummary,
  resolveOverviewMonthParam,
} from '@/lib/admin/overview';

function makeValidMonthlySummary(overrides: Partial<MonthlySummaryDto> = {}): MonthlySummaryDto {
  return {
    month: '2026-06',
    is_partial_inception: false,
    period_start_date: '2026-06-01',
    period_end_date: '2026-06-30',
    opening_cash_paise: 100_000,
    opening_bank_paise: 500_000,
    opening_total_paise: 600_000,
    credits_cash_paise: 50_000,
    credits_bank_paise: 200_000,
    total_credits_paise: 250_000,
    debits_cash_paise: 20_000,
    debits_bank_paise: 80_000,
    total_debits_paise: 100_000,
    transfers_cash_to_bank_paise: 10_000,
    transfers_bank_to_cash_paise: 0,
    closing_cash_paise: 120_000,
    closing_bank_paise: 630_000,
    closing_total_paise: 750_000,
    category_totals: [
      {
        category_id: '11111111-1111-4111-8111-111111111111',
        slug: 'electricity',
        name: 'Electricity',
        kind: 'debit',
        total_paise: 75_000,
      },
      {
        category_id: '22222222-2222-4222-8222-222222222222',
        slug: 'water',
        name: 'Water Supply',
        kind: 'debit',
        total_paise: 25_000,
      },
      {
        category_id: '33333333-3333-4333-8333-333333333333',
        slug: 'maintenance',
        name: 'Monthly Maintenance',
        kind: 'credit',
        total_paise: 250_000,
      },
    ],
    reconciliation: {
      cash_maintenance_credits_paise: 250_000,
      cash_maintenance_refunds_paise: 0,
      net_cash_maintenance_paise: 250_000,
      in_month_for_month_net_paise: 250_000,
      in_month_for_other_months_net_paise: 0,
      in_month_for_prior_months_net_paise: 0,
      in_month_for_future_months_net_paise: 0,
      other_months_for_month_net_paise: 0,
      prior_months_for_month_net_paise: 0,
      future_months_for_month_net_paise: 0,
      table_net_collected_paise: 250_000,
    },
    post_month_adjustments_detected: false,
    ...overrides,
  };
}

describe('WEB-14 Admin Overview helpers', () => {
  describe('isPreInceptionMonth', () => {
    it('classifies months strictly before opening_balance_date as pre-inception and partial inception month as NOT pre-inception', () => {
      const openingDate = '2026-04-15';

      expect(isPreInceptionMonth('2026-02', openingDate)).toBe(true);
      expect(isPreInceptionMonth('2026-03', openingDate)).toBe(true);
      expect(isPreInceptionMonth('2026-04', openingDate)).toBe(false);
      expect(isPreInceptionMonth('2026-05', openingDate)).toBe(false);
    });

    it('handles month-boundary opening_balance_date on the 1st of a month', () => {
      expect(isPreInceptionMonth('2026-03', '2026-04-01')).toBe(true);
      expect(isPreInceptionMonth('2026-04', '2026-04-01')).toBe(false);
    });

    it('handles leap-year February boundary correctly', () => {
      expect(isPreInceptionMonth('2024-02', '2024-02-29')).toBe(false);
      expect(isPreInceptionMonth('2024-02', '2024-03-01')).toBe(true);
    });
  });

  describe('buildSelectableOverviewMonths', () => {
    it('marks pre-inception months with isPreInception: true and enabled months with false', () => {
      const options = buildSelectableOverviewMonths('2026-04-15', '2026-06');

      // min(2026-03, 2025-07) = 2025-07 up to 2026-06 -> 12 months
      expect(options).toHaveLength(12);
      expect(options[0]?.value).toBe('2025-07');
      expect(options[options.length - 1]?.value).toBe('2026-06');

      const mar = options.find((opt) => opt.value === '2026-03');
      const apr = options.find((opt) => opt.value === '2026-04');
      const jun = options.find((opt) => opt.value === '2026-06');

      expect(mar?.isPreInception).toBe(true);
      expect(apr?.isPreInception).toBe(false);
      expect(jun?.isPreInception).toBe(false);

      // Every month before 2026-04 must be pre-inception; 2026-04..2026-06 must not be.
      for (const opt of options) {
        expect(opt.isPreInception).toBe(opt.value < '2026-04');
      }
    });

    it('extends start back to openingMonth - 1 when opening date is older than 12 months', () => {
      const options = buildSelectableOverviewMonths('2025-01-10', '2026-06');
      expect(options[0]?.value).toBe('2024-12');
      expect(options[0]?.isPreInception).toBe(true);
      expect(options[1]?.value).toBe('2025-01');
      expect(options[1]?.isPreInception).toBe(false);
      expect(options[options.length - 1]?.value).toBe('2026-06');
    });
  });

  describe('buildSixMonthWindow', () => {
    it('handles year rollovers cleanly for 6 consecutive months ending at selectedMonth', () => {
      expect(buildSixMonthWindow('2026-02')).toEqual([
        '2025-09',
        '2025-10',
        '2025-11',
        '2025-12',
        '2026-01',
        '2026-02',
      ]);
    });

    it('returns 6 consecutive months within a single calendar year', () => {
      expect(buildSixMonthWindow('2026-12')).toEqual([
        '2026-07',
        '2026-08',
        '2026-09',
        '2026-10',
        '2026-11',
        '2026-12',
      ]);
    });
  });

  describe('resolveOverviewMonthParam', () => {
    it('returns valid YYYY-MM query param and falls back to currentIstMonth otherwise', () => {
      expect(resolveOverviewMonthParam('2026-05', '2026-12')).toBe('2026-05');
      expect(resolveOverviewMonthParam(['2026-04', '2026-05'], '2026-12')).toBe('2026-04');
      expect(resolveOverviewMonthParam('invalid', '2026-12')).toBe('2026-12');
      expect(resolveOverviewMonthParam(undefined, '2026-12')).toBe('2026-12');
    });
  });

  describe('parseMonthlySummary & buildCategoryBreakdown', () => {
    it('validates a well-formed get_monthly_summary() payload', () => {
      const valid = makeValidMonthlySummary({ post_month_adjustments_detected: true });
      expect(parseMonthlySummary(valid)).toEqual(valid);
    });

    it('rejects malformed get_monthly_summary() payloads', () => {
      expect(() => parseMonthlySummary(null)).toThrow(/Invalid get_monthly_summary/);
      expect(() =>
        parseMonthlySummary({ ...makeValidMonthlySummary(), total_credits_paise: 12.5 }),
      ).toThrow(/Invalid get_monthly_summary/);
    });

    it('builds sorted category breakdown with exact percentage shares', () => {
      const summary = makeValidMonthlySummary();
      const expenses = buildCategoryBreakdown(summary.category_totals, 'debit');
      expect(expenses).toEqual([
        {
          categoryId: '11111111-1111-4111-8111-111111111111',
          slug: 'electricity',
          name: 'Electricity',
          totalPaise: 75_000,
          sharePercent: 75,
        },
        {
          categoryId: '22222222-2222-4222-8222-222222222222',
          slug: 'water',
          name: 'Water Supply',
          totalPaise: 25_000,
          sharePercent: 25,
        },
      ]);
    });
  });

  describe('parseContentDispositionFilename', () => {
    it('parses quoted, unquoted, and RFC 5987 filename headers with fallback', () => {
      expect(
        parseContentDispositionFilename(
          'attachment; filename="apartment-statement-2026-06.pdf"',
          'fallback.pdf',
        ),
      ).toBe('apartment-statement-2026-06.pdf');

      expect(
        parseContentDispositionFilename(
          "attachment; filename*=UTF-8''ledger%202026-06.csv",
          'fallback.csv',
        ),
      ).toBe('ledger 2026-06.csv');

      expect(parseContentDispositionFilename(null, 'fallback.csv')).toBe('fallback.csv');
    });
  });

  describe('downloadAuthenticatedExport', () => {
    it('sends Authorization: Bearer <token>, parses Content-Disposition filename, and triggers download', async () => {
      const capturedDownload = vi.fn();
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
        new Response('PDF-BYTES', {
          status: 200,
          headers: {
            'Content-Type': 'application/pdf',
            'Content-Disposition': 'attachment; filename="monthly-statement-2026-06.pdf"',
          },
        }),
      );

      const result = await downloadAuthenticatedExport({
        url: '/api/exports/monthly-pdf?month=2026-06',
        fallbackFilename: 'fallback.pdf',
        getAccessToken: async () => 'jwt-token-abc',
        fetchImpl: fetchMock,
        triggerDownload: capturedDownload,
      });

      expect(result).toEqual({
        ok: true,
        filename: 'monthly-statement-2026-06.pdf',
      });
      expect(fetchMock).toHaveBeenCalledWith('/api/exports/monthly-pdf?month=2026-06', {
        method: 'GET',
        headers: {
          Authorization: 'Bearer jwt-token-abc',
        },
        cache: 'no-store',
      });
      expect(capturedDownload).toHaveBeenCalledTimes(1);
      expect(capturedDownload.mock.calls[0]?.[1]).toBe('monthly-statement-2026-06.pdf');
    });

    it('falls back to fallbackFilename when Content-Disposition is omitted', async () => {
      const capturedDownload = vi.fn();
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
        new Response('col1,col2\n1,2\n', {
          status: 200,
          headers: { 'Content-Type': 'text/csv' },
        }),
      );

      const result = await downloadAuthenticatedExport({
        url: '/api/exports/ledger-csv?month=2026-06',
        fallbackFilename: 'ledger-2026-06.csv',
        getAccessToken: async () => 'jwt-token-xyz',
        fetchImpl: fetchMock,
        triggerDownload: capturedDownload,
      });

      expect(result).toEqual({
        ok: true,
        filename: 'ledger-2026-06.csv',
      });
    });

    it('parses JSON error messages for 400, 403, and 500 responses', async () => {
      for (const [status, expectedError] of [
        [400, 'Month 2026-03 is before opening balance date.'],
        [403, 'Admin or active role required to export statements.'],
        [500, 'Unexpected PDF generation failure.'],
      ] as const) {
        const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
          new Response(JSON.stringify({ error: expectedError }), {
            status,
            headers: { 'Content-Type': 'application/json' },
          }),
        );

        const result = await downloadAuthenticatedExport({
          url: '/api/exports/monthly-pdf?month=2026-03',
          fallbackFilename: 'statement.pdf',
          getAccessToken: async () => 'jwt-token-abc',
          fetchImpl: fetchMock,
          triggerDownload: vi.fn(),
        });

        expect(result).toEqual({
          ok: false,
          error: expectedError,
        });
      }
    });

    it('fails cleanly without calling fetch when session token is missing', async () => {
      const fetchMock = vi.fn<typeof fetch>();

      const result = await downloadAuthenticatedExport({
        url: '/api/exports/ledger-csv?month=2026-06',
        fallbackFilename: 'ledger-2026-06.csv',
        getAccessToken: async () => null,
        fetchImpl: fetchMock,
        triggerDownload: vi.fn(),
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toMatch(/session expired/i);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('handles network errors cleanly', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockRejectedValue(new Error('Failed to fetch export'));

      const result = await downloadAuthenticatedExport({
        url: '/api/exports/ledger-csv?month=2026-06',
        fallbackFilename: 'ledger-2026-06.csv',
        getAccessToken: async () => 'jwt-token-abc',
        fetchImpl: fetchMock,
        triggerDownload: vi.fn(),
      });

      expect(result).toEqual({
        ok: false,
        error: 'Failed to fetch export',
      });
    });
  });
});
