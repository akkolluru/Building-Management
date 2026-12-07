import type { LiveBalancesDto } from '@repo/shared';
import { describe, expect, it } from 'vitest';
import {
  buildNegativeBucketWarnings,
  formatAsOfDateIst,
  formatUpdatedTimeIst,
  parseLiveBalances,
} from '@/lib/member/balances';

function makeBalances(overrides: Partial<LiveBalancesDto> = {}): LiveBalancesDto {
  return {
    cash_paise: 740_000,
    bank_paise: 1_650_000,
    total_paise: 2_390_000,
    has_negative_cash: false,
    has_negative_bank: false,
    as_of_date: '2026-12-07',
    ...overrides,
  };
}

describe('member live balances helpers', () => {
  it('validates well-formed get_live_balances() payloads including negative buckets', () => {
    const valid = makeBalances({
      cash_paise: -250_050,
      bank_paise: 500_000,
      total_paise: 249_950,
      has_negative_cash: true,
      has_negative_bank: false,
    });

    expect(parseLiveBalances(valid)).toEqual(valid);
  });

  it('rejects malformed, floating-point, or invalid-date get_live_balances() payloads', () => {
    expect(() => parseLiveBalances(null)).toThrow(/Invalid get_live_balances/);
    expect(() => parseLiveBalances({ ...makeBalances(), cash_paise: 12.5 })).toThrow(
      /Invalid get_live_balances/,
    );
    expect(() => parseLiveBalances({ ...makeBalances(), as_of_date: '2026-02-30' })).toThrow(
      /YYYY-MM-DD/,
    );
    expect(() => parseLiveBalances({ ...makeBalances(), as_of_date: '07-12-2026' })).toThrow(
      /Invalid get_live_balances/,
    );
  });

  it('formats IST as-of dates and updated timestamps deterministically', () => {
    expect(formatAsOfDateIst('2026-12-07')).toBe('07 Dec 2026');
    expect(formatAsOfDateIst('2026-01-01')).toBe('01 Jan 2026');
    expect(formatUpdatedTimeIst(new Date('2026-12-07T11:47:15Z'))).toBe('17:17 IST');
    expect(formatUpdatedTimeIst(new Date('2026-12-07T00:05:00Z'))).toBe('05:35 IST');
    expect(() => formatUpdatedTimeIst(new Date('not-a-date'))).toThrow(/Invalid Date/);
  });

  it('builds negative-bucket amber warning messages with exact Indian Rupee formatting', () => {
    expect(buildNegativeBucketWarnings(makeBalances())).toEqual([]);

    const cashOnly = buildNegativeBucketWarnings(
      makeBalances({
        cash_paise: -12_500_050,
        has_negative_cash: true,
      }),
    );
    expect(cashOnly).toEqual([
      {
        bucket: 'cash',
        message:
          'Cash in Hand is negative (-₹1,25,000.50) — check if a withdrawal or receipt is unlogged',
      },
    ]);

    const bankOnly = buildNegativeBucketWarnings(
      makeBalances({
        bank_paise: -500_000,
        has_negative_bank: true,
      }),
    );
    expect(bankOnly).toEqual([
      {
        bucket: 'bank',
        message:
          'Bank / UPI balance is negative (-₹5,000) — check if a deposit or receipt is unlogged',
      },
    ]);

    const bothNegative = buildNegativeBucketWarnings(
      makeBalances({
        cash_paise: -100_000,
        bank_paise: -200_000,
        total_paise: -300_000,
        has_negative_cash: true,
        has_negative_bank: true,
      }),
    );
    expect(bothNegative).toHaveLength(2);
    expect(bothNegative[0]?.bucket).toBe('cash');
    expect(bothNegative[1]?.bucket).toBe('bank');
  });
});
