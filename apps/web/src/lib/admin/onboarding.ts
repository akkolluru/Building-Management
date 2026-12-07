import {
  type AppReleaseConfigRow,
  type AppSettingsRow,
  type CategoryRow,
  type FlatRow,
  formatPaiseToInr,
} from '@repo/shared';

export type OnboardingItemStatus = 'configured' | 'review';

export interface OnboardingChecklistItem {
  id: 'settings' | 'flats' | 'categories' | 'release' | 'users';
  title: string;
  description: string;
  status: OnboardingItemStatus;
  statusLabel: string;
  detail: string;
  href: string;
  ctaLabel: string;
}

export interface OnboardingSnapshotInput {
  settings: AppSettingsRow | null;
  flats: ReadonlyArray<Pick<FlatRow, 'id' | 'resident_name' | 'is_vacant' | 'fee_override_paise'>>;
  categories: ReadonlyArray<Pick<CategoryRow, 'id' | 'is_system' | 'is_active'>>;
  releaseConfig: Pick<
    AppReleaseConfigRow,
    'latest_apk_version_name' | 'latest_apk_version_code' | 'latest_apk_sha256'
  > | null;
  pendingUsersCount: number;
  activeUsersCount: number;
}

const PLACEHOLDER_SHA256_PATTERN = /^0{64}$/;

/**
 * Computes the live First-Admin Onboarding Checklist items from database state.
 */
export function buildAdminOnboardingChecklist(
  input: OnboardingSnapshotInput,
): OnboardingChecklistItem[] {
  const { settings, flats, categories, releaseConfig, pendingUsersCount, activeUsersCount } = input;

  const settingsConfigured = settings !== null && settings.default_monthly_fee_paise > 0;
  const settingsDetail = settings
    ? `Default fee ${formatPaiseToInr(settings.default_monthly_fee_paise)}/mo · Opening Cash ${formatPaiseToInr(settings.opening_cash_paise)}, Bank ${formatPaiseToInr(settings.opening_bank_paise)} (as of ${settings.opening_balance_date}) · Billing start ${settings.billing_start_month}`
    : 'Singleton app_settings row is missing.';

  const vacantCount = flats.filter((f) => f.is_vacant).length;
  const overrideCount = flats.filter((f) => f.fee_override_paise !== null).length;
  const flatsConfigured = flats.length > 0;
  const flatsDetail = flatsConfigured
    ? `${flats.length} flats configured · ${vacantCount} vacant · ${overrideCount} custom fee ${overrideCount === 1 ? 'override' : 'overrides'}`
    : 'No apartment flats configured yet.';

  const activeCategories = categories.filter((c) => c.is_active).length;
  const systemCategories = categories.filter((c) => c.is_system).length;
  const categoriesConfigured = activeCategories > 0;
  const categoriesDetail = categoriesConfigured
    ? `${activeCategories} active ${activeCategories === 1 ? 'category' : 'categories'} (${systemCategories} system-protected)`
    : 'No active income/expense categories found.';

  const hasValidReleaseSha =
    releaseConfig !== null &&
    releaseConfig.latest_apk_sha256.length === 64 &&
    !PLACEHOLDER_SHA256_PATTERN.test(releaseConfig.latest_apk_sha256);
  const releaseConfigured = releaseConfig !== null && hasValidReleaseSha;
  const releaseDetail = releaseConfig
    ? hasValidReleaseSha
      ? `v${releaseConfig.latest_apk_version_name} (code ${releaseConfig.latest_apk_version_code}) published with verified SHA-256`
      : `v${releaseConfig.latest_apk_version_name} (code ${releaseConfig.latest_apk_version_code}) uses a placeholder SHA-256 — update before distributing the APK`
    : 'Android APK release metadata has not been configured yet.';

  const usersConfigured = pendingUsersCount === 0;
  const usersDetail =
    pendingUsersCount > 0
      ? `${activeUsersCount} active · ${pendingUsersCount} pending access ${pendingUsersCount === 1 ? 'request' : 'requests'} awaiting review`
      : `${activeUsersCount} active ${activeUsersCount === 1 ? 'user' : 'users'} · 0 pending requests`;

  return [
    {
      id: 'settings',
      title: 'Financial Settings & Opening Balances',
      description:
        'Verify opening Cash/Bank balances, inception date, billing start month, default monthly fee, and high-amount warning threshold.',
      status: settingsConfigured ? 'configured' : 'review',
      statusLabel: settingsConfigured ? 'Configured' : 'Needs Review',
      detail: settingsDetail,
      href: '/admin/config/settings',
      ctaLabel: 'Configure Settings',
    },
    {
      id: 'flats',
      title: 'Apartment Flats & Resident Directory',
      description:
        'Confirm resident names, vacancy tags, and any per-flat monthly fee overrides across all apartment units.',
      status: flatsConfigured ? 'configured' : 'review',
      statusLabel: flatsConfigured ? 'Configured' : 'Needs Review',
      detail: flatsDetail,
      href: '/admin/config/flats',
      ctaLabel: 'Manage Flats',
    },
    {
      id: 'categories',
      title: 'Income & Expense Categories',
      description:
        'Review credit and debit ledger categories. System maintenance categories remain protected.',
      status: categoriesConfigured ? 'configured' : 'review',
      statusLabel: categoriesConfigured ? 'Configured' : 'Needs Review',
      detail: categoriesDetail,
      href: '/admin/config/categories',
      ctaLabel: 'Manage Categories',
    },
    {
      id: 'release',
      title: 'Android APK Release Metadata',
      description:
        'Keep the pinned GitHub Releases APK URL, version code, and SHA-256 checksum current for the Treasurer mobile app.',
      status: releaseConfigured ? 'configured' : 'review',
      statusLabel: releaseConfigured ? 'Configured' : 'Needs Review',
      detail: releaseDetail,
      href: '/admin/config/release',
      ctaLabel: 'App Release Config',
    },
    {
      id: 'users',
      title: 'Users, Treasurers & Access Requests',
      description:
        'Approve pending resident and Treasurer accounts, map flats, and manage committee roles.',
      status: usersConfigured ? 'configured' : 'review',
      statusLabel: usersConfigured ? 'Up to Date' : `${pendingUsersCount} Pending`,
      detail: usersDetail,
      href: '/admin/users',
      ctaLabel: pendingUsersCount > 0 ? 'Review Requests' : 'Manage Users',
    },
  ];
}
