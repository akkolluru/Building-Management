import type { FlatMaintenanceGridRowDto } from '@repo/shared';
import { describe, expect, it } from 'vitest';
import {
  applyZeroExemptionToggle,
  canToggleZeroExemption,
  clampBillingMonth,
  computeAdminMaintenanceSummary,
  createDueOverrideFormValues,
  filterMaintenanceRows,
  getMaintenanceMonthBounds,
  getNetActiveAllocatedFloorPaise,
  isClosedBillingMonth,
  MAX_DUE_OVERRIDE_REASON_LENGTH,
  mapMonthlyDueRpcError,
  parseOverrideReasonMap,
  stepMonth,
  validateAndBuildDueOverridePayload,
  validateDueOverrideField,
} from '@/lib/admin/maintenance';

const SAMPLE_ROWS: FlatMaintenanceGridRowDto[] = [
  {
    flat_id: '00000000-0000-4000-8000-000000000101',
    flat_number: '101',
    sort_order: 1,
    resident_name_snapshot: 'Asha Rao',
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
    flat_id: '00000000-0000-4000-8000-000000000102',
    flat_number: '102',
    sort_order: 2,
    resident_name_snapshot: 'Vikram Sharma',
    is_vacant: false,
    due_paise: 250_000,
    net_paid_paise: 100_000,
    flat_collected_paise: 100_000,
    flat_pending_paise: 150_000,
    is_exempt: false,
    status: 'Partial',
    cumulative_arrears_paise: 400_000,
  },
  {
    flat_id: '00000000-0000-4000-8000-000000000201',
    flat_number: '201',
    sort_order: 3,
    resident_name_snapshot: 'Meera Nair',
    is_vacant: true,
    due_paise: 250_000,
    net_paid_paise: 0,
    flat_collected_paise: 0,
    flat_pending_paise: 250_000,
    is_exempt: false,
    status: 'Pending',
    cumulative_arrears_paise: 500_000,
  },
  {
    flat_id: '00000000-0000-4000-8000-000000000202',
    flat_number: '202',
    sort_order: 4,
    resident_name_snapshot: 'Vacant Owner',
    is_vacant: true,
    due_paise: 0,
    net_paid_paise: 0,
    flat_collected_paise: 0,
    flat_pending_paise: 0,
    is_exempt: true,
    status: 'Exempt',
    cumulative_arrears_paise: 0,
  },
];

describe('WEB-12 Admin Maintenance Grid & Due Override Logic', () => {
  describe('Month bounds & clamping [billing_start_month .. current_ist_month + 12]', () => {
    it('computes strict +12m advance horizon bounds and clamps out-of-range months', () => {
      const bounds = getMaintenanceMonthBounds('2026-04', '2026-12');
      expect(bounds).toEqual({ minMonth: '2026-04', maxMonth: '2027-12' });

      expect(clampBillingMonth('2026-01', bounds.minMonth, bounds.maxMonth)).toBe('2026-04');
      expect(clampBillingMonth('2028-02', bounds.minMonth, bounds.maxMonth)).toBe('2027-12');
      expect(clampBillingMonth('2027-06', bounds.minMonth, bounds.maxMonth)).toBe('2027-06');

      expect(stepMonth('2026-04', -1, bounds.minMonth, bounds.maxMonth)).toBe('2026-04');
      expect(stepMonth('2027-12', 1, bounds.minMonth, bounds.maxMonth)).toBe('2027-12');
      expect(stepMonth('2026-12', 1, bounds.minMonth, bounds.maxMonth)).toBe('2027-01');
    });

    it('detects closed billing months strictly prior to currentIstMonth', () => {
      expect(isClosedBillingMonth('2026-11', '2026-12')).toBe(true);
      expect(isClosedBillingMonth('2025-12', '2026-12')).toBe(true);
      expect(isClosedBillingMonth('2026-12', '2026-12')).toBe(false);
      expect(isClosedBillingMonth('2027-01', '2026-12')).toBe(false);
    });
  });

  describe('Status, occupancy, and search filtering', () => {
    it('returns all rows when filters are default', () => {
      const filtered = filterMaintenanceRows(SAMPLE_ROWS, {
        status: 'all',
        occupancy: 'all',
        search: '',
      });
      expect(filtered).toHaveLength(4);
    });

    it('filters by payment status accurately', () => {
      expect(
        filterMaintenanceRows(SAMPLE_ROWS, { status: 'paid', occupancy: 'all', search: '' }).map(
          (r) => r.flat_number,
        ),
      ).toEqual(['101']);
      expect(
        filterMaintenanceRows(SAMPLE_ROWS, { status: 'partial', occupancy: 'all', search: '' }).map(
          (r) => r.flat_number,
        ),
      ).toEqual(['102']);
      expect(
        filterMaintenanceRows(SAMPLE_ROWS, { status: 'pending', occupancy: 'all', search: '' }).map(
          (r) => r.flat_number,
        ),
      ).toEqual(['201']);
      expect(
        filterMaintenanceRows(SAMPLE_ROWS, { status: 'exempt', occupancy: 'all', search: '' }).map(
          (r) => r.flat_number,
        ),
      ).toEqual(['202']);
    });

    it('filters orthogonally by occupancy (occupied vs vacant)', () => {
      expect(
        filterMaintenanceRows(SAMPLE_ROWS, {
          status: 'all',
          occupancy: 'occupied',
          search: '',
        }).map((r) => r.flat_number),
      ).toEqual(['101', '102']);
      expect(
        filterMaintenanceRows(SAMPLE_ROWS, { status: 'all', occupancy: 'vacant', search: '' }).map(
          (r) => r.flat_number,
        ),
      ).toEqual(['201', '202']);
    });

    it('filters case-insensitively by flat number or resident name combined with status/occupancy', () => {
      expect(
        filterMaintenanceRows(SAMPLE_ROWS, {
          status: 'all',
          occupancy: 'all',
          search: 'meera',
        }).map((r) => r.flat_number),
      ).toEqual(['201']);
      expect(
        filterMaintenanceRows(SAMPLE_ROWS, {
          status: 'all',
          occupancy: 'all',
          search: '  102 ',
        }).map((r) => r.flat_number),
      ).toEqual(['102']);
      expect(
        filterMaintenanceRows(SAMPLE_ROWS, {
          status: 'pending',
          occupancy: 'vacant',
          search: '201',
        }).map((r) => r.flat_number),
      ).toEqual(['201']);
      expect(
        filterMaintenanceRows(SAMPLE_ROWS, {
          status: 'paid',
          occupancy: 'vacant',
          search: '201',
        }),
      ).toEqual([]);
    });
  });

  describe('Clamped collection summary KPIs & override reason map', () => {
    it('computes clamped collection metrics, status counts, and override counts', () => {
      const overrideMap = parseOverrideReasonMap([
        {
          flat_id: SAMPLE_ROWS[3]!.flat_id,
          override_reason: 'Committee approved renovation waiver',
        },
        { flat_id: SAMPLE_ROWS[0]!.flat_id, override_reason: '   ' },
        { flat_id: SAMPLE_ROWS[1]!.flat_id, override_reason: null },
      ]);

      expect(overrideMap).toEqual({
        [SAMPLE_ROWS[3]!.flat_id]: 'Committee approved renovation waiver',
      });

      const summary = computeAdminMaintenanceSummary(SAMPLE_ROWS, overrideMap);
      expect(summary.totalDuePaise).toBe(750_000);
      expect(summary.totalCollectedPaise).toBe(350_000);
      expect(summary.totalPendingPaise).toBe(400_000);
      expect(summary.collectionRatePercent).toBe(46.7);
      expect(summary.totalCumulativeArrearsPaise).toBe(900_000);
      expect(summary.paidCount).toBe(1);
      expect(summary.partialCount).toBe(1);
      expect(summary.pendingCount).toBe(1);
      expect(summary.exemptCount).toBe(1);
      expect(summary.vacantCount).toBe(2);
      expect(summary.overriddenCount).toBe(1);
    });
  });

  describe('net_active_allocated floor & ₹0 exemption toggle rules', () => {
    it('computes non-negative floor and allows ₹0 exemption only when paid_paise === 0', () => {
      expect(getNetActiveAllocatedFloorPaise({ net_paid_paise: 100_000 })).toBe(100_000);
      expect(getNetActiveAllocatedFloorPaise({ net_paid_paise: 0 })).toBe(0);
      expect(getNetActiveAllocatedFloorPaise({ net_paid_paise: -500 })).toBe(0);

      expect(canToggleZeroExemption(0)).toBe(true);
      expect(canToggleZeroExemption(100_000)).toBe(false);
    });

    it('locks dueInr to 0 when ₹0 exemption is toggled on with paid_paise = 0, and blocks when paid_paise > 0', () => {
      const base = createDueOverrideFormValues(SAMPLE_ROWS[2]!);
      expect(base).toEqual({
        dueInr: '2500',
        isExempt: false,
        isVacant: true,
        reason: '',
      });

      const exempted = applyZeroExemptionToggle(base, true, 0, '2500');
      expect(exempted.isExempt).toBe(true);
      expect(exempted.dueInr).toBe('0');

      const unexempted = applyZeroExemptionToggle(exempted, false, 0, '2500');
      expect(unexempted.isExempt).toBe(false);
      expect(unexempted.dueInr).toBe('2500');

      // When paid_paise > 0, toggle on is refused
      const paidBase = createDueOverrideFormValues(SAMPLE_ROWS[1]!);
      const blocked = applyZeroExemptionToggle(paidBase, true, 100_000, '2500');
      expect(blocked.isExempt).toBe(false);
      expect(blocked.dueInr).toBe('2500');
    });

    it('rejects due amounts below net_active_allocated floor and accepts exact floor match', () => {
      const belowFloor = validateDueOverrideField(
        'dueInr',
        { dueInr: '999.99', isExempt: false, isVacant: false, reason: 'Reduced fee' },
        100_000,
      );
      expect(belowFloor).toContain('₹1,000');

      const exactFloor = validateDueOverrideField(
        'dueInr',
        { dueInr: '1000', isExempt: false, isVacant: false, reason: 'Reduced fee' },
        100_000,
      );
      expect(exactFloor).toBeNull();

      const exemptWithAllocation = validateDueOverrideField(
        'dueInr',
        { dueInr: '0', isExempt: true, isVacant: false, reason: 'Waiver' },
        100_000,
      );
      expect(exemptWithAllocation).toContain('Cannot apply ₹0 exemption');
    });
  });

  describe('admin_update_monthly_due payload building & error mapping', () => {
    it('builds exact zero-float payload for custom decimal due amount', () => {
      const res = validateAndBuildDueOverridePayload(
        {
          dueInr: '1850.75',
          isExempt: false,
          isVacant: true,
          reason: '  Partial vacancy discount approved  ',
        },
        {
          flatId: SAMPLE_ROWS[1]!.flat_id,
          billingMonth: '2026-12',
          netActiveAllocatedPaise: 100_000,
        },
      );

      expect(res).toEqual({
        ok: true,
        payload: {
          p_flat_id: SAMPLE_ROWS[1]!.flat_id,
          p_billing_month: '2026-12',
          p_due_paise: 185_075,
          p_is_vacant: true,
          p_is_exempt: false,
          p_reason: 'Partial vacancy discount approved',
        },
      });
    });

    it('enforces p_is_exempt = true when ₹0 exemption toggle is checked or 0 is entered', () => {
      const viaToggle = validateAndBuildDueOverridePayload(
        {
          dueInr: '0',
          isExempt: true,
          isVacant: true,
          reason: 'Exempt for major civil repair',
        },
        {
          flatId: SAMPLE_ROWS[2]!.flat_id,
          billingMonth: '2026-12',
          netActiveAllocatedPaise: 0,
        },
      );

      expect(viaToggle).toEqual({
        ok: true,
        payload: {
          p_flat_id: SAMPLE_ROWS[2]!.flat_id,
          p_billing_month: '2026-12',
          p_due_paise: 0,
          p_is_vacant: true,
          p_is_exempt: true,
          p_reason: 'Exempt for major civil repair',
        },
      });

      const viaTypedZero = validateAndBuildDueOverridePayload(
        {
          dueInr: '0.00',
          isExempt: false,
          isVacant: false,
          reason: 'Manual zero due',
        },
        {
          flatId: SAMPLE_ROWS[2]!.flat_id,
          billingMonth: '2026-12',
          netActiveAllocatedPaise: 0,
        },
      );

      expect(viaTypedZero.ok).toBe(true);
      if (viaTypedZero.ok) {
        expect(viaTypedZero.payload.p_due_paise).toBe(0);
        expect(viaTypedZero.payload.p_is_exempt).toBe(true);
      }
    });

    it('rejects empty or overly long reason', () => {
      const emptyReason = validateAndBuildDueOverridePayload(
        { dueInr: '2500', isExempt: false, isVacant: false, reason: '   ' },
        { flatId: SAMPLE_ROWS[0]!.flat_id, billingMonth: '2026-12', netActiveAllocatedPaise: 0 },
      );
      expect(emptyReason.ok).toBe(false);
      if (!emptyReason.ok) {
        expect(emptyReason.firstInvalidField).toBe('reason');
      }

      const longReason = validateDueOverrideField(
        'reason',
        {
          dueInr: '2500',
          isExempt: false,
          isVacant: false,
          reason: 'a'.repeat(MAX_DUE_OVERRIDE_REASON_LENGTH + 1),
        },
        0,
      );
      expect(longReason).toContain(String(MAX_DUE_OVERRIDE_REASON_LENGTH));
    });

    it('maps PostgreSQL RPC errors cleanly', () => {
      expect(
        mapMonthlyDueRpcError({
          message:
            'Cannot set monthly due for flat 101 month 2026-12 to 50000 paise: net active allocated is 100000 paise',
        }),
      ).toContain('Override rejected:');
      expect(
        mapMonthlyDueRpcError({
          message: 'p_billing_month (2025-01) precedes billing_start_month',
        }),
      ).toContain('precedes the apartment billing start month');
      expect(
        mapMonthlyDueRpcError({ message: 'p_billing_month (2029-01) exceeds max advance horizon' }),
      ).toContain('12-month advance horizon');
      expect(mapMonthlyDueRpcError({ message: 'Forbidden: only admins' })).toContain(
        'Only active administrators',
      );
      expect(mapMonthlyDueRpcError(null)).toContain('Unable to save monthly due override');
    });
  });
});
