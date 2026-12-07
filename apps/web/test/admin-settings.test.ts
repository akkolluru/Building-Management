import type { AppSettingsRow } from '@repo/shared';
import { describe, expect, it } from 'vitest';
import { buildAdminOnboardingChecklist } from '../src/lib/admin/onboarding';
import {
  buildFeePropagationPreview,
  mapSettingsRpcError,
  parseNonNegativeInrStringToPaise,
  settingsRowToFormValues,
  validateAndBuildSettingsPatch,
} from '../src/lib/admin/settings';

const BASE_SETTINGS: AppSettingsRow = {
  id: 1,
  opening_cash_paise: 1_500_000, // ₹15,000
  opening_bank_paise: 8_500_050, // ₹85,000.50
  opening_balance_date: '2026-04-01',
  default_monthly_fee_paise: 250_000, // ₹2,500
  billing_start_month: '2026-04',
  high_amount_warning_paise: 2_500_000, // ₹25,000
  updated_at: '2026-12-01T10:00:00.000Z',
};

describe('parseNonNegativeInrStringToPaise', () => {
  it('parses exact zero and positive decimal INR strings without float drift', () => {
    expect(parseNonNegativeInrStringToPaise('0')).toEqual({ ok: true, paise: 0 });
    expect(parseNonNegativeInrStringToPaise('0.0')).toEqual({ ok: true, paise: 0 });
    expect(parseNonNegativeInrStringToPaise('0.00')).toEqual({ ok: true, paise: 0 });
    expect(parseNonNegativeInrStringToPaise('2500')).toEqual({ ok: true, paise: 250_000 });
    expect(parseNonNegativeInrStringToPaise('2500.5')).toEqual({ ok: true, paise: 250_050 });
    expect(parseNonNegativeInrStringToPaise('19.99')).toEqual({ ok: true, paise: 1999 });
    expect(parseNonNegativeInrStringToPaise('10000000')).toEqual({
      ok: true,
      paise: 1_000_000_000,
    });
  });

  it('rejects empty, negative, >2 decimal, scientific, or out-of-range inputs', () => {
    expect(parseNonNegativeInrStringToPaise('').ok).toBe(false);
    expect(parseNonNegativeInrStringToPaise('   ').ok).toBe(false);
    expect(parseNonNegativeInrStringToPaise('-100').ok).toBe(false);
    expect(parseNonNegativeInrStringToPaise('10.123').ok).toBe(false);
    expect(parseNonNegativeInrStringToPaise('1e5').ok).toBe(false);
    expect(parseNonNegativeInrStringToPaise('10000000.01').ok).toBe(false);
  });
});

describe('settingsRowToFormValues & validateAndBuildSettingsPatch', () => {
  it('round-trips AppSettingsRow into decimal form strings', () => {
    const form = settingsRowToFormValues(BASE_SETTINGS);
    expect(form).toEqual({
      openingCashInr: '15000',
      openingBankInr: '85000.50',
      openingBalanceDate: '2026-04-01',
      defaultMonthlyFeeInr: '2500',
      billingStartMonth: '2026-04',
      highAmountWarningInr: '25000',
      applyToCurrentMonth: false,
      reason: '',
    });
  });

  it('requires a non-empty trimmed reason and rejects future opening_balance_date', () => {
    const form = settingsRowToFormValues(BASE_SETTINGS);
    form.openingBalanceDate = '2026-12-08';
    form.reason = '   ';

    const result = validateAndBuildSettingsPatch(form, BASE_SETTINGS, '2026-12-07');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.firstInvalidField).toBe('openingBalanceDate');
      expect(result.fieldErrors.openingBalanceDate).toContain('cannot be in the future');
      expect(result.fieldErrors.reason).toContain('required');
    }
  });

  it('rejects saving when no settings values were modified', () => {
    const form = settingsRowToFormValues(BASE_SETTINGS);
    form.reason = 'No-op check';

    const result = validateAndBuildSettingsPatch(form, BASE_SETTINGS, '2026-12-07');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.summaryError).toContain('No settings have changed');
    }
  });

  it('builds a minimal patch with only changed fields and exact paise', () => {
    const form = settingsRowToFormValues(BASE_SETTINGS);
    form.openingCashInr = '16250.25';
    form.defaultMonthlyFeeInr = '3000';
    form.applyToCurrentMonth = true;
    form.reason = '  AGM approved fee revision  ';

    const result = validateAndBuildSettingsPatch(form, BASE_SETTINGS, '2026-12-07');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.patch).toEqual({
        opening_cash_paise: 1_625_025,
        default_monthly_fee_paise: 300_000,
      });
      expect(result.applyToCurrentMonth).toBe(true);
      expect(result.reason).toBe('AGM approved fee revision');
      expect(result.defaultFeeChanged).toBe(true);
    }
  });
});

describe('buildFeePropagationPreview', () => {
  it('previews next-month propagation when applyToCurrentMonth is false', () => {
    const preview = buildFeePropagationPreview({
      currentIstMonth: '2026-12',
      applyToCurrentMonth: false,
      currentDefaultFeePaise: 250_000,
      draftDefaultFeePaise: 300_000,
    });

    expect(preview.effectiveStartMonth).toBe('2027-01');
    expect(preview.frozenThroughMonth).toBe('2026-12');
    expect(preview.headline).toContain('2027-01');
    expect(preview.headline).toContain('₹2,500 → ₹3,000');
    expect(preview.bullets.join(' ')).toContain('fee_override_paise');
    expect(preview.bullets.join(' ')).toContain('override_reason');
    expect(preview.bullets.join(' ')).toContain('rolls back safely');
  });

  it('previews current-month propagation when applyToCurrentMonth is true', () => {
    const preview = buildFeePropagationPreview({
      currentIstMonth: '2026-12',
      applyToCurrentMonth: true,
      currentDefaultFeePaise: 250_000,
      draftDefaultFeePaise: 275_000,
    });

    expect(preview.effectiveStartMonth).toBe('2026-12');
    expect(preview.frozenThroughMonth).toBe('2026-11');
    expect(preview.headline).toContain('current month');
    expect(preview.headline).toContain('2026-12');
    expect(preview.bullets.join(' ')).toContain('2026-11');
  });
});

describe('mapSettingsRpcError', () => {
  it('formats rollback and guard errors clearly', () => {
    expect(
      mapSettingsRpcError({
        message: 'Cannot reduce due for flat 101 month 2026-12 to 100000 paise',
      }),
    ).toContain('Update rolled back safely');

    expect(mapSettingsRpcError({ message: 'Forbidden: only admins may update settings' })).toBe(
      'Only active administrators may update apartment settings.',
    );

    expect(mapSettingsRpcError(null)).toContain('Unable to save settings');
  });
});

describe('buildAdminOnboardingChecklist', () => {
  it('computes live status across all 5 onboarding modules', () => {
    const items = buildAdminOnboardingChecklist({
      settings: BASE_SETTINGS,
      flats: [
        { id: 'f1', resident_name: 'Rao', is_vacant: false, fee_override_paise: null },
        { id: 'f2', resident_name: 'Vacant', is_vacant: true, fee_override_paise: 150_000 },
      ],
      categories: [
        { id: 'c1', is_system: true, is_active: true },
        { id: 'c2', is_system: false, is_active: true },
      ],
      releaseConfig: {
        latest_apk_version_name: '1.0.0',
        latest_apk_version_code: 1,
        latest_apk_sha256: '0'.repeat(64),
      },
      pendingUsersCount: 2,
      activeUsersCount: 5,
    });

    expect(items).toHaveLength(5);
    expect(items.find((i) => i.id === 'settings')?.status).toBe('configured');
    expect(items.find((i) => i.id === 'flats')?.detail).toContain('1 vacant');
    expect(items.find((i) => i.id === 'flats')?.detail).toContain('1 custom fee override');
    expect(items.find((i) => i.id === 'categories')?.status).toBe('configured');
    expect(items.find((i) => i.id === 'release')?.status).toBe('review');
    expect(items.find((i) => i.id === 'release')?.detail).toContain('placeholder SHA-256');
    expect(items.find((i) => i.id === 'users')?.status).toBe('review');
    expect(items.find((i) => i.id === 'users')?.statusLabel).toBe('2 Pending');
  });
});
