import {
  APK_RELEASES_URL_PREFIX,
  type AppReleaseConfigRow,
  type CategoryRow,
  type FlatRow,
} from '@repo/shared';
import { describe, expect, it } from 'vitest';
import {
  buildToggleCategoryActivePayload,
  canDeactivateCategory,
  canEditCategoryKind,
  canEditCategorySlug,
  categoryRowToFormValues,
  createEmptyCategoryFormValues,
  mapCategoryRpcError,
  slugifyCategoryName,
  validateAndBuildCategoryPayload,
} from '../src/lib/admin/categories';
import {
  buildFlatPropagationPreview,
  flatRowToFormValues,
  getEffectiveFlatFeePaise,
  mapFlatRpcError,
  validateAndBuildFlatPatch,
} from '../src/lib/admin/flats';
import {
  hasReleaseBinaryOrNameChanged,
  isPlaceholderSha256,
  mapReleaseRpcError,
  releaseRowToFormValues,
  validateAndBuildReleaseUpdate,
} from '../src/lib/admin/release';

const BASE_FLAT_DEFAULT: FlatRow = {
  id: '11111111-1111-4111-8111-111111111111',
  flat_number: '101',
  resident_name: 'A. Sharma',
  is_vacant: false,
  fee_override_paise: null,
  sort_order: 1,
  updated_at: '2026-12-01T10:00:00.000Z',
};

const BASE_FLAT_OVERRIDE: FlatRow = {
  ...BASE_FLAT_DEFAULT,
  id: '22222222-2222-4222-8222-222222222222',
  flat_number: '102',
  fee_override_paise: 150_000, // ₹1,500
  sort_order: 2,
};

const SYSTEM_CATEGORY: CategoryRow = {
  id: '33333333-3333-4333-8333-333333333333',
  slug: 'monthly_maintenance',
  name: 'Monthly Maintenance',
  kind: 'credit',
  is_system: true,
  is_active: true,
  sort_order: 1,
};

const CUSTOM_CATEGORY: CategoryRow = {
  id: '44444444-4444-4444-8444-444444444444',
  slug: 'water_tanker',
  name: 'Water Tanker',
  kind: 'debit',
  is_system: false,
  is_active: true,
  sort_order: 12,
};

const BASE_RELEASE_CONFIG: AppReleaseConfigRow = {
  id: 1,
  latest_apk_version_code: 3,
  latest_apk_version_name: '1.2.0',
  latest_apk_url: `${APK_RELEASES_URL_PREFIX}v1.2.0/app-release.apk`,
  latest_apk_sha256: 'a'.repeat(64),
  release_notes: 'Initial notes',
  updated_by: null,
  updated_at: '2026-12-01T10:00:00.000Z',
};

describe('Flats config helpers (WEB-07)', () => {
  it('distinguishes default vs override effective fee', () => {
    expect(getEffectiveFlatFeePaise(BASE_FLAT_DEFAULT, 250_000)).toBe(250_000);
    expect(getEffectiveFlatFeePaise(BASE_FLAT_OVERRIDE, 250_000)).toBe(150_000);
  });

  it('omits fee_override_paise when flat already uses default and stays on default', () => {
    const form = flatRowToFormValues(BASE_FLAT_DEFAULT);
    form.residentName = '  B. Verma  ';
    form.reason = '  Updated owner name  ';

    const result = validateAndBuildFlatPatch(form, BASE_FLAT_DEFAULT);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.patch).toEqual({ resident_name: 'B. Verma' });
      expect(Object.prototype.hasOwnProperty.call(result.patch, 'fee_override_paise')).toBe(false);
      expect(result.reason).toBe('Updated owner name');
      expect(result.dueFieldsChanged).toBe(true);
    }
  });

  it('sets custom fee_override_paise using zero-float decimal parsing (including 0 for exempt)', () => {
    const form = flatRowToFormValues(BASE_FLAT_DEFAULT);
    form.feeMode = 'override';
    form.feeOverrideInr = '3250.50';
    form.applyToCurrentMonth = true;
    form.reason = 'Custom fee approved';

    const result = validateAndBuildFlatPatch(form, BASE_FLAT_DEFAULT);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.patch).toEqual({ fee_override_paise: 325_050 });
      expect(result.applyToCurrentMonth).toBe(true);
    }

    const exemptForm = flatRowToFormValues(BASE_FLAT_DEFAULT);
    exemptForm.feeMode = 'override';
    exemptForm.feeOverrideInr = '0';
    exemptForm.reason = 'Caretaker exempt flat';
    const exemptResult = validateAndBuildFlatPatch(exemptForm, BASE_FLAT_DEFAULT);
    expect(exemptResult.ok).toBe(true);
    if (exemptResult.ok) {
      expect(exemptResult.patch).toEqual({ fee_override_paise: 0 });
    }
  });

  it('explicitly emits fee_override_paise: null when clearing an existing override back to default', () => {
    const form = flatRowToFormValues(BASE_FLAT_OVERRIDE);
    expect(form.feeMode).toBe('override');
    expect(form.feeOverrideInr).toBe('1500');

    form.feeMode = 'default';
    form.reason = 'Returning flat to standard building fee';

    const result = validateAndBuildFlatPatch(form, BASE_FLAT_OVERRIDE);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(Object.prototype.hasOwnProperty.call(result.patch, 'fee_override_paise')).toBe(true);
      expect(result.patch.fee_override_paise).toBeNull();
      expect(result.patch).toEqual({ fee_override_paise: null });
      expect(result.dueFieldsChanged).toBe(true);
    }
  });

  it('rejects empty reason, invalid override INR, out-of-bounds sort_order, and no-op saves', () => {
    const invalidForm = flatRowToFormValues(BASE_FLAT_DEFAULT);
    invalidForm.feeMode = 'override';
    invalidForm.feeOverrideInr = '-50';
    invalidForm.sortOrder = '101';
    invalidForm.reason = '   ';

    const invalidResult = validateAndBuildFlatPatch(invalidForm, BASE_FLAT_DEFAULT);
    expect(invalidResult.ok).toBe(false);
    if (!invalidResult.ok) {
      expect(invalidResult.firstInvalidField).toBe('feeOverrideInr');
      expect(invalidResult.fieldErrors.sortOrder).toContain('1 and 100');
      expect(invalidResult.fieldErrors.reason).toContain('required');
    }

    const noopForm = flatRowToFormValues(BASE_FLAT_DEFAULT);
    noopForm.reason = 'No changes';
    const noopResult = validateAndBuildFlatPatch(noopForm, BASE_FLAT_DEFAULT);
    expect(noopResult.ok).toBe(false);
    if (!noopResult.ok) {
      expect(noopResult.summaryError).toContain('No flat fields have changed');
    }
  });

  it('builds flat propagation preview and maps rollback RPC errors', () => {
    const preview = buildFlatPropagationPreview({
      flatNumber: '101',
      currentIstMonth: '2026-12',
      applyToCurrentMonth: false,
      defaultMonthlyFeePaise: 250_000,
      currentFeeOverridePaise: null,
      draftFeeMode: 'override',
      draftFeeOverridePaise: 150_000,
    });
    expect(preview.effectiveStartMonth).toBe('2027-01');
    expect(preview.frozenThroughMonth).toBe('2026-12');
    expect(preview.headline).toContain('Flat 101');
    expect(preview.headline).toContain('₹2,500 → ₹1,500');
    expect(preview.bullets.join(' ')).toContain('override_reason');
    expect(preview.bullets.join(' ')).toContain('rolls back safely');

    expect(
      mapFlatRpcError({ message: 'Cannot reduce due for flat 101 month 2026-12 to 0 paise' }),
    ).toContain('Update rolled back safely');
  });
});

describe('Categories config helpers & system-lock guards (WEB-07)', () => {
  it('enforces strict system-category locks on deactivation, slug, and kind', () => {
    expect(canDeactivateCategory(SYSTEM_CATEGORY)).toBe(false);
    expect(canDeactivateCategory(CUSTOM_CATEGORY)).toBe(true);
    expect(canEditCategorySlug(SYSTEM_CATEGORY)).toBe(false);
    expect(canEditCategorySlug(CUSTOM_CATEGORY)).toBe(true);
    expect(canEditCategorySlug(null)).toBe(true);
    expect(canEditCategoryKind(null)).toBe(true);
    expect(canEditCategoryKind(SYSTEM_CATEGORY)).toBe(false);
    expect(canEditCategoryKind(CUSTOM_CATEGORY)).toBe(false);

    const blockedToggle = buildToggleCategoryActivePayload(
      SYSTEM_CATEGORY,
      false,
      'Attempting to deactivate system category',
    );
    expect(blockedToggle.ok).toBe(false);
    if (!blockedToggle.ok) {
      expect(blockedToggle.error).toContain('protected and cannot be deactivated');
    }
  });

  it('omits slug and kind when updating a system category display name or sort_order', () => {
    const form = categoryRowToFormValues(SYSTEM_CATEGORY);
    form.name = 'Monthly Maintenance Dues';
    form.slug = 'hacked_slug';
    form.kind = 'debit';
    form.reason = 'Clarified display label';

    const result = validateAndBuildCategoryPayload(form, SYSTEM_CATEGORY);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.payload).toEqual({
        id: SYSTEM_CATEGORY.id,
        name: 'Monthly Maintenance Dues',
      });
      expect(result.payload.slug).toBeUndefined();
      expect(result.payload.kind).toBeUndefined();
    }
  });

  it('validates custom category creation, deactivation, reactivation, and duplicate slug errors', () => {
    expect(slugifyCategoryName('Solar Panel Maintenance!')).toBe('solar_panel_maintenance');

    const form = createEmptyCategoryFormValues(15);
    form.name = 'Generator Diesel';
    form.slug = 'generator_diesel';
    form.kind = 'debit';
    form.reason = 'Track backup power fuel separately';

    const createResult = validateAndBuildCategoryPayload(form, null);
    expect(createResult.ok).toBe(true);
    if (createResult.ok) {
      expect(createResult.payload).toEqual({
        name: 'Generator Diesel',
        slug: 'generator_diesel',
        kind: 'debit',
        is_active: true,
        sort_order: 15,
      });
    }

    const deactivateResult = buildToggleCategoryActivePayload(
      CUSTOM_CATEGORY,
      false,
      'No longer needed',
    );
    expect(deactivateResult).toEqual({
      ok: true,
      payload: { id: CUSTOM_CATEGORY.id, is_active: false },
      reason: 'No longer needed',
    });

    const reactivateResult = buildToggleCategoryActivePayload(
      { ...CUSTOM_CATEGORY, is_active: false },
      true,
      'Summer season resumed',
    );
    expect(reactivateResult).toEqual({
      ok: true,
      payload: { id: CUSTOM_CATEGORY.id, is_active: true },
      reason: 'Summer season resumed',
    });

    expect(mapCategoryRpcError({ code: '23505', message: 'duplicate key value' })).toContain(
      'already exists',
    );
  });
});

describe('Release config helpers & monotonicity rules (WEB-07)', () => {
  it('detects placeholder SHA-256 and rejects invalid URL prefix, traversal, and non-64-hex SHA-256', () => {
    expect(isPlaceholderSha256('0'.repeat(64))).toBe(true);
    expect(isPlaceholderSha256('a'.repeat(64))).toBe(false);

    const form = releaseRowToFormValues(BASE_RELEASE_CONFIG);
    form.versionCode = '4';
    form.apkUrl = 'https://evil.example.com/app-release.apk';
    form.sha256 = 'not-a-valid-sha256';
    form.reason = 'Attempted bad release';

    const result = validateAndBuildReleaseUpdate(form, BASE_RELEASE_CONFIG);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.fieldErrors.apkUrl).toContain(APK_RELEASES_URL_PREFIX);
      expect(result.fieldErrors.sha256).toContain('64 hexadecimal');
    }

    const traversalForm = releaseRowToFormValues(BASE_RELEASE_CONFIG);
    traversalForm.versionCode = '4';
    traversalForm.apkUrl = `${APK_RELEASES_URL_PREFIX}v1.3.0/../app-release.apk`;
    traversalForm.reason = 'Traversal check';
    const traversalResult = validateAndBuildReleaseUpdate(traversalForm, BASE_RELEASE_CONFIG);
    expect(traversalResult.ok).toBe(false);
    if (!traversalResult.ok) {
      expect(traversalResult.fieldErrors.apkUrl).toContain('..');
    }
  });

  it('requires strictly greater version_code when URL, SHA-256, or version_name changes', () => {
    const form = releaseRowToFormValues(BASE_RELEASE_CONFIG);
    form.apkUrl = `${APK_RELEASES_URL_PREFIX}v1.3.0/app-release.apk`;
    form.sha256 = 'B'.repeat(64);
    form.versionName = '1.3.0';
    form.reason = 'Same version code should fail';

    expect(hasReleaseBinaryOrNameChanged(form, BASE_RELEASE_CONFIG)).toBe(true);

    const blocked = validateAndBuildReleaseUpdate(form, BASE_RELEASE_CONFIG);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.firstInvalidField).toBe('versionCode');
      expect(blocked.fieldErrors.versionCode).toContain('greater than current (3)');
    }

    form.versionCode = '4';
    const allowed = validateAndBuildReleaseUpdate(form, BASE_RELEASE_CONFIG);
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.binaryOrNameChanged).toBe(true);
      expect(allowed.params).toEqual({
        p_version_code: 4,
        p_version_name: '1.3.0',
        p_apk_url: `${APK_RELEASES_URL_PREFIX}v1.3.0/app-release.apk`,
        p_sha256: 'b'.repeat(64),
        p_release_notes: 'Initial notes',
        p_reason: 'Same version code should fail',
      });
    }
  });

  it('allows keeping the same version_code for release_notes-only edits, but blocks decreasing it', () => {
    const form = releaseRowToFormValues(BASE_RELEASE_CONFIG);
    form.releaseNotes = 'Clarified changelog for v1.2.0';
    form.reason = 'Typo fix in release notes';

    expect(hasReleaseBinaryOrNameChanged(form, BASE_RELEASE_CONFIG)).toBe(false);

    const allowed = validateAndBuildReleaseUpdate(form, BASE_RELEASE_CONFIG);
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.binaryOrNameChanged).toBe(false);
      expect(allowed.params.p_version_code).toBe(3);
      expect(allowed.params.p_release_notes).toBe('Clarified changelog for v1.2.0');
    }

    form.versionCode = '2';
    const decreased = validateAndBuildReleaseUpdate(form, BASE_RELEASE_CONFIG);
    expect(decreased.ok).toBe(false);
    if (!decreased.ok) {
      expect(decreased.fieldErrors.versionCode).toContain('cannot be less than current (3)');
    }

    expect(
      mapReleaseRpcError({ message: 'Forbidden: only admins may update release config' }),
    ).toBe('Only active administrators may update APK release configuration.');
  });
});
