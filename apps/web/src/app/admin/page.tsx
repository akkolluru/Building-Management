import {
  type AppReleaseConfigRow,
  type AppSettingsRow,
  type CategoryRow,
  compareYm,
  type FlatMaintenanceGridDto,
  type FlatRow,
  getCurrentIstMonth,
  type MonthlySummaryDto,
  type UserRole,
} from '@repo/shared';
import type { Metadata } from 'next';
import Link from 'next/link';
import { AdminOverviewClient } from '@/app/admin/admin-overview-client';
import { buildAdminOnboardingChecklist } from '@/lib/admin/onboarding';
import {
  buildSelectableOverviewMonths,
  buildSixMonthWindow,
  isPreInceptionMonth,
  parseMonthlySummary,
  resolveOverviewMonthParam,
  type SixMonthSeriesPoint,
} from '@/lib/admin/overview';
import { requireWebSession } from '@/lib/auth/session';
import { parseLiveBalances } from '@/lib/member/balances';
import {
  formatYearMonthLabel,
  getMaintenanceMonthBounds,
  parseFlatMaintenanceGrid,
} from '@/lib/member/maintenance';
import { createServerCookieClient } from '@/lib/supabase/clients';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Admin Console | Building Maintenance & Cash Ledger',
};

interface UserCountRow {
  role: UserRole;
  revoked_at: string | null;
}

type OnboardingFlatRow = Pick<FlatRow, 'id' | 'resident_name' | 'is_vacant' | 'fee_override_paise'>;
type OnboardingCategoryRow = Pick<CategoryRow, 'id' | 'is_system' | 'is_active'>;
type OnboardingReleaseRow = Pick<
  AppReleaseConfigRow,
  'latest_apk_version_name' | 'latest_apk_version_code' | 'latest_apk_sha256'
>;

interface AdminHomePageProps {
  searchParams?: Promise<{
    month?: string | string[];
  }>;
}

export default async function AdminHomePage({ searchParams }: AdminHomePageProps) {
  const { profile } = await requireWebSession(['admin']);
  const displayName = profile.full_name.trim() || profile.email;

  const resolvedSearchParams = searchParams ? await searchParams : undefined;
  const currentIstMonth = getCurrentIstMonth();
  const selectedMonth = resolveOverviewMonthParam(resolvedSearchParams?.month, currentIstMonth);

  const supabase = await createServerCookieClient();
  const [usersRes, settingsRes, flatsRes, categoriesRes, releaseRes, liveBalancesRes] =
    await Promise.all([
      supabase.from('users').select('role, revoked_at').returns<UserCountRow[]>(),
      supabase.from('app_settings').select('*').eq('id', 1).maybeSingle<AppSettingsRow>(),
      supabase
        .from('flats')
        .select('id, resident_name, is_vacant, fee_override_paise')
        .returns<OnboardingFlatRow[]>(),
      supabase
        .from('categories')
        .select('id, is_system, is_active')
        .returns<OnboardingCategoryRow[]>(),
      supabase
        .from('app_release_config')
        .select('latest_apk_version_name, latest_apk_version_code, latest_apk_sha256')
        .eq('id', 1)
        .maybeSingle<OnboardingReleaseRow>(),
      supabase.rpc('get_live_balances'),
    ]);

  if (usersRes.error) {
    throw new Error(`Failed loading admin overview counts: ${usersRes.error.message}`);
  }
  if (settingsRes.error) {
    throw new Error(`Failed loading app settings for onboarding: ${settingsRes.error.message}`);
  }
  if (flatsRes.error) {
    throw new Error(`Failed loading flats for onboarding: ${flatsRes.error.message}`);
  }
  if (categoriesRes.error) {
    throw new Error(`Failed loading categories for onboarding: ${categoriesRes.error.message}`);
  }
  if (releaseRes.error) {
    throw new Error(`Failed loading release config for onboarding: ${releaseRes.error.message}`);
  }
  if (liveBalancesRes.error) {
    throw new Error(`Failed loading live balances: ${liveBalancesRes.error.message}`);
  }

  const liveBalances = parseLiveBalances(liveBalancesRes.data);
  const openingBalanceDate = settingsRes.data?.opening_balance_date ?? `${currentIstMonth}-01`;
  const billingStartMonth = settingsRes.data?.billing_start_month ?? currentIstMonth;

  const isSelectedPreInception = isPreInceptionMonth(selectedMonth, openingBalanceDate);
  const monthOptions = buildSelectableOverviewMonths(openingBalanceDate, currentIstMonth);
  const sixMonthWindow = buildSixMonthWindow(selectedMonth);

  const { minMonth: minGridMonth, maxMonth: maxGridMonth } = getMaintenanceMonthBounds(
    billingStartMonth,
    currentIstMonth,
  );
  const isSelectedInGridBounds =
    compareYm(selectedMonth, minGridMonth) >= 0 && compareYm(selectedMonth, maxGridMonth) <= 0;

  const nonPreInceptionMonths = sixMonthWindow.filter(
    (ym) => !isPreInceptionMonth(ym, openingBalanceDate),
  );

  const [gridRes, ...summaryResponses] = await Promise.all([
    isSelectedInGridBounds
      ? supabase.rpc('get_flat_maintenance_grid', { p_month: selectedMonth })
      : Promise.resolve({ data: null, error: null }),
    ...nonPreInceptionMonths.map((ym) =>
      supabase.rpc('get_monthly_summary', { p_month: ym }).then((res) => ({ ym, res })),
    ),
  ]);

  if (gridRes.error) {
    throw new Error(`Failed loading flat maintenance grid: ${gridRes.error.message}`);
  }

  const maintenanceGrid: FlatMaintenanceGridDto | null =
    isSelectedInGridBounds && gridRes.data !== null ? parseFlatMaintenanceGrid(gridRes.data) : null;

  const summaryByMonth = new Map<string, MonthlySummaryDto>();
  for (const { ym, res } of summaryResponses) {
    if (res.error) {
      throw new Error(`Failed loading monthly summary for ${ym}: ${res.error.message}`);
    }
    summaryByMonth.set(ym, parseMonthlySummary(res.data));
  }

  const selectedSummary: MonthlySummaryDto | null = isSelectedPreInception
    ? null
    : (summaryByMonth.get(selectedMonth) ?? null);

  const sixMonthSeries: SixMonthSeriesPoint[] = sixMonthWindow.map((ym) => {
    const summary = summaryByMonth.get(ym);
    if (!summary) {
      return {
        month: ym,
        label: formatYearMonthLabel(ym),
        isPreInception: true,
        totalCreditsPaise: 0,
        totalDebitsPaise: 0,
      };
    }

    return {
      month: ym,
      label: formatYearMonthLabel(ym),
      isPreInception: false,
      totalCreditsPaise: summary.total_credits_paise,
      totalDebitsPaise: summary.total_debits_paise,
    };
  });

  let pendingCount = 0;
  let activeCount = 0;
  let revokedCount = 0;

  for (const row of usersRes.data ?? []) {
    if (row.revoked_at !== null || row.role === 'revoked') {
      revokedCount += 1;
    } else if (row.role === 'pending') {
      pendingCount += 1;
    } else if (row.role === 'member' || row.role === 'treasurer' || row.role === 'admin') {
      activeCount += 1;
    }
  }

  const checklistItems = buildAdminOnboardingChecklist({
    settings: settingsRes.data,
    flats: flatsRes.data ?? [],
    categories: categoriesRes.data ?? [],
    releaseConfig: releaseRes.data,
    pendingUsersCount: pendingCount,
    activeUsersCount: activeCount,
  });

  const configuredCount = checklistItems.filter((item) => item.status === 'configured').length;

  return (
    <div className="admin-page-stack">
      <AdminOverviewClient
        selectedMonth={selectedMonth}
        openingBalanceDate={openingBalanceDate}
        isSelectedPreInception={isSelectedPreInception}
        monthOptions={monthOptions}
        liveBalances={liveBalances}
        selectedSummary={selectedSummary}
        maintenanceGrid={maintenanceGrid}
        sixMonthSeries={sixMonthSeries}
      />

      <section className="card" aria-labelledby="admin-heading">
        <header className="card-header">
          <p className="eyebrow">Overview</p>
          <h1 id="admin-heading">Administrator Console</h1>
          <p className="lead">
            Welcome, {displayName}. Review access requests, configure apartment financial settings,
            and oversee maintenance and committee operations.
          </p>
        </header>

        {pendingCount > 0 ? (
          <div className="alert alert-info" role="status">
            <strong>
              {pendingCount} pending access {pendingCount === 1 ? 'request' : 'requests'} awaiting
              review.
            </strong>
            <span>
              Verify flat details and approve or revoke accounts in the Users &amp; Access panel.
            </span>
          </div>
        ) : (
          <div className="alert alert-success" role="status">
            <strong>All caught up:</strong> There are currently 0 pending access requests.
          </div>
        )}

        <div className="detail-grid" aria-label="Account summary metrics">
          <div className="detail-tile">
            <span className="detail-tile-label">Pending Requests</span>
            <span className="detail-tile-value" data-testid="overview-pending-count">
              {pendingCount}
            </span>
          </div>
          <div className="detail-tile">
            <span className="detail-tile-label">Active Users</span>
            <span className="detail-tile-value" data-testid="overview-active-count">
              {activeCount}
            </span>
          </div>
          <div className="detail-tile">
            <span className="detail-tile-label">Revoked Users</span>
            <span className="detail-tile-value" data-testid="overview-revoked-count">
              {revokedCount}
            </span>
          </div>
        </div>

        <div className="actions-row">
          <Link href="/admin/users" className="btn btn-primary">
            {pendingCount > 0
              ? `Review Pending Requests (${pendingCount})`
              : 'Manage Users & Access'}
          </Link>
          <Link href="/admin/config/settings" className="btn btn-secondary">
            Financial Settings
          </Link>
          <Link href="/m" className="btn btn-secondary">
            Member Portal
          </Link>
        </div>
      </section>

      <section
        className="card"
        aria-labelledby="onboarding-checklist-heading"
        data-testid="admin-onboarding-checklist"
      >
        <header className="section-header-row">
          <div className="card-header">
            <p className="eyebrow">First-Admin Onboarding</p>
            <h2 id="onboarding-checklist-heading">Apartment Setup Checklist</h2>
            <p className="lead">
              Live status of your apartment ledger configuration. Complete or review each section
              below before rolling out to committee treasurers and residents.
            </p>
          </div>
          <span className="count-pill" data-testid="onboarding-progress-pill">
            {configuredCount} of {checklistItems.length} ready
          </span>
        </header>

        <ol className="onboarding-checklist">
          {checklistItems.map((item) => (
            <li
              key={item.id}
              className="onboarding-item"
              data-testid={`onboarding-item-${item.id}`}
            >
              <div className="onboarding-item-body">
                <div className="onboarding-item-header">
                  <h3 className="onboarding-item-title">{item.title}</h3>
                  <span
                    className={`role-badge ${
                      item.status === 'configured' ? 'role-badge--active' : 'role-badge--pending'
                    }`}
                  >
                    {item.statusLabel}
                  </span>
                </div>
                <p className="onboarding-item-description">{item.description}</p>
                <p className="onboarding-item-detail">{item.detail}</p>
              </div>
              <div className="onboarding-item-action">
                <Link href={item.href} className="btn btn-secondary btn-sm">
                  {item.ctaLabel}
                </Link>
              </div>
            </li>
          ))}
        </ol>
      </section>

      <section
        className="card gemini-notice-card"
        aria-labelledby="gemini-data-notice-heading"
        data-testid="gemini-free-tier-notice"
      >
        <header className="card-header">
          <p className="eyebrow">AI Privacy &amp; Governance Disclosure</p>
          <h2 id="gemini-data-notice-heading">Gemini Free-Tier Data Notice</h2>
          <p className="lead">
            Important disclosure for apartment committee administrators regarding voice and text
            entry parsing.
          </p>
        </header>

        <div className="alert alert-warning" role="note">
          <strong>Google Gemini API Free Tier Terms:</strong>
          <span>
            Voice and text AI parsing uses the Google Gemini API free tier. Under Google&apos;s
            free-tier data usage terms, prompts and voice clips submitted for AI parsing may be
            reviewed or used by Google to improve its products.
          </span>
        </div>

        <ul className="notice-points">
          <li>
            <strong>Zero Resident PII Sent to Gemini:</strong> Only apartment flat numbers (such as{' '}
            <code>101</code>) and active category slugs are sent as parsing context. No resident
            names, email addresses, or phone numbers are ever transmitted to Gemini.
          </li>
          <li>
            <strong>Voice &amp; Text AI Capture Is Strictly Optional:</strong> Treasurers never have
            to use AI parsing — the <strong>Manual Form</strong> always works reliably for recording
            every credit, debit, transfer, and maintenance payment.
          </li>
          <li>
            <strong>Human-in-the-Loop Confirmation:</strong> AI never auto-posts to the ledger.
            Every parsed draft requires explicit review and confirmation before saving.
          </li>
        </ul>
      </section>
    </div>
  );
}
