import type { FlatMaintenanceGridDto } from '@repo/shared';
import { describe, expect, it } from 'vitest';
import {
  buildMaintenanceMonthOptions,
  clampBillingMonth,
  formatCollectionRate,
  formatYearMonthLabel,
  getMaintenanceMonthBounds,
  getPaymentStatusMeta,
  isOwnFlatRow,
  parseFlatMaintenanceGrid,
  stepMonth,
} from '@/lib/member/maintenance';

const FLAT_101_ID = '11111111-1111-4111-8111-111111111101';
const FLAT_102_ID = '11111111-1111-4111-8111-111111111102';

function makeGrid(overrides: Partial<FlatMaintenanceGridDto> = {}): FlatMaintenanceGridDto {
  return {
    billing_month: '2026-12',
    rows: [
      {
        flat_id: FLAT_101_ID,
        flat_number: '101',
        sort_order: 1,
        resident_name_snapshot: 'A. Sharma',
        is_vacant: false,
        due_paise: 250_000,
        net_paid_paise: 250_000,
        flat_collected_paise: 250_000,
        flat_pending_paise: 0,
        is_exempt: false,
        status: 'Paid',
        cumulative_arrears_paise: 0,
      },
      {
        flat_id: FLAT_102_ID,
        flat_number: '102',
        sort_order: 2,
        resident_name_snapshot: 'Vacant Owner',
        is_vacant: true,
        due_paise: 250_000,
        net_paid_paise: 250_000,
        flat_collected_paise: 250_000,
        flat_pending_paise: 0,
        is_exempt: false,
        status: 'Paid',
        cumulative_arrears_paise: 500_000,
      },
    ],
    total_due_paise: 500_000,
    total_collected_paise: 500_000,
    total_pending_dues_paise: 0,
    collection_rate_percent: 100,
    total_cumulative_arrears_paise: 500_000,
    ...overrides,
  };
}

describe('member maintenance grid helpers', () => {
  it('parses valid get_flat_maintenance_grid() payloads including null collection_rate_percent', () => {
    const grid = makeGrid();
    expect(parseFlatMaintenanceGrid(grid)).toEqual(grid);

    const allExempt = makeGrid({
      total_due_paise: 0,
      total_collected_paise: 0,
      total_pending_dues_paise: 0,
      collection_rate_percent: null,
    });
    expect(parseFlatMaintenanceGrid(allExempt).collection_rate_percent).toBeNull();

    expect(() => parseFlatMaintenanceGrid(null)).toThrow(/Invalid get_flat_maintenance_grid/);
    expect(() => parseFlatMaintenanceGrid({ ...grid, billing_month: '2026-13' })).toThrow(
      /Invalid get_flat_maintenance_grid/,
    );
  });

  it('computes [billing_start_month .. current_ist_month + 12] bounds and clamps months', () => {
    const bounds = getMaintenanceMonthBounds('2026-04', '2026-12');
    expect(bounds).toEqual({ minMonth: '2026-04', maxMonth: '2027-12' });

    expect(clampBillingMonth('2025-01', bounds.minMonth, bounds.maxMonth)).toBe('2026-04');
    expect(clampBillingMonth('2026-12', bounds.minMonth, bounds.maxMonth)).toBe('2026-12');
    expect(clampBillingMonth('2028-06', bounds.minMonth, bounds.maxMonth)).toBe('2027-12');

    expect(stepMonth('2026-04', -1, bounds.minMonth, bounds.maxMonth)).toBe('2026-04');
    expect(stepMonth('2026-04', 1, bounds.minMonth, bounds.maxMonth)).toBe('2026-05');
    expect(stepMonth('2027-12', 1, bounds.minMonth, bounds.maxMonth)).toBe('2027-12');
    expect(stepMonth('2027-12', -1, bounds.minMonth, bounds.maxMonth)).toBe('2027-11');

    const options = buildMaintenanceMonthOptions('2026-11', '2027-01');
    expect(options).toEqual([
      { value: '2026-11', label: 'Nov 2026' },
      { value: '2026-12', label: 'Dec 2026' },
      { value: '2027-01', label: 'Jan 2027' },
    ]);
  });

  it('formats labels, collection rates, own-flat checks, and orthogonal status metadata', () => {
    expect(formatYearMonthLabel('2026-12')).toBe('Dec 2026');
    expect(formatYearMonthLabel('2027-01')).toBe('Jan 2027');

    expect(formatCollectionRate(null)).toBe('N/A');
    expect(formatCollectionRate(85)).toBe('85.0%');
    expect(formatCollectionRate(92.5)).toBe('92.5%');

    expect(getPaymentStatusMeta('Paid')).toEqual({
      label: 'Paid',
      symbol: '✓',
      toneClass: 'status-badge--paid',
    });
    expect(getPaymentStatusMeta('Partial').symbol).toBe('◐');
    expect(getPaymentStatusMeta('Pending').symbol).toBe('!');
    expect(getPaymentStatusMeta('Exempt').symbol).toBe('—');

    expect(isOwnFlatRow({ flat_id: FLAT_101_ID }, FLAT_101_ID)).toBe(true);
    expect(isOwnFlatRow({ flat_id: FLAT_102_ID }, FLAT_101_ID)).toBe(false);
    expect(isOwnFlatRow({ flat_id: FLAT_101_ID }, null)).toBe(false);
  });
});
