import { type Browser, type BrowserContext, expect, test } from '@playwright/test';
import { addMonthsYm, type AppSettingsRow, getCurrentIstMonth } from '@repo/shared';
import { createServerClient } from '@supabase/ssr';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

interface CookieSpec {
  name: string;
  value: string;
  options?: {
    path?: string;
    maxAge?: number;
    httpOnly?: boolean;
    sameSite?: boolean | 'lax' | 'strict' | 'none';
    secure?: boolean;
  };
}

function getRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable for E2E tests: ${name}`);
  }
  return value;
}

test.describe('WEB-06b Admin Onboarding Checklist, Gemini Notice & /admin/config/settings', () => {
  const createdUserIds: string[] = [];

  let apiUrl = '';
  let anonKey = '';
  let adminClient: SupabaseClient;
  let adminEmail = '';
  let adminUserId = '';
  let originalSettings: AppSettingsRow | null = null;

  async function createConfirmedGoogleUser(email: string, fullName: string): Promise<string> {
    const { data, error } = await adminClient.auth.admin.createUser({
      email,
      email_confirm: true,
      app_metadata: { provider: 'google', providers: ['google'] },
      user_metadata: { email_verified: true, full_name: fullName },
    });
    if (error || !data.user) {
      throw new Error(`Failed creating Google user ${email}: ${error?.message ?? 'unknown error'}`);
    }
    createdUserIds.push(data.user.id);
    return data.user.id;
  }

  async function mintGoTrueSession(
    email: string,
    userId: string,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const { data: userLookup } = await adminClient.auth.admin.getUserById(userId);
    const prevAppMetadata = { ...(userLookup.user?.app_metadata ?? {}) };

    const { data: linkData, error: linkError } = await adminClient.auth.admin.generateLink({
      type: 'magiclink',
      email,
    });
    const tokenHash = linkData.properties?.hashed_token;
    if (linkError || !tokenHash) {
      throw new Error(`generateLink failed for ${email}: ${linkError?.message ?? 'missing token'}`);
    }

    const anon = createClient(apiUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const { data: otpData, error: otpError } = await anon.auth.verifyOtp({
      token_hash: tokenHash,
      type: 'magiclink',
    });
    if (otpError || !otpData.session) {
      throw new Error(`verifyOtp failed for ${email}: ${otpError?.message ?? 'missing session'}`);
    }

    await adminClient.auth.admin.updateUserById(userId, { app_metadata: prevAppMetadata });

    return {
      accessToken: otpData.session.access_token,
      refreshToken: otpData.session.refresh_token,
    };
  }

  async function createAuthenticatedContext(
    browser: Browser,
    email: string,
    userId: string,
  ): Promise<BrowserContext> {
    const { accessToken, refreshToken } = await mintGoTrueSession(email, userId);

    const cookieStore = new Map<string, CookieSpec>();
    const ssrClient = createServerClient(apiUrl, anonKey, {
      cookies: {
        getAll() {
          return Array.from(cookieStore.values()).map(({ name, value }) => ({ name, value }));
        },
        setAll(cookiesToSet) {
          for (const cookie of cookiesToSet) {
            if (cookie.options?.maxAge === 0 || cookie.value === '') {
              cookieStore.delete(cookie.name);
            } else {
              cookieStore.set(cookie.name, cookie);
            }
          }
        },
      },
    });

    const { error } = await ssrClient.auth.setSession({
      access_token: accessToken,
      refresh_token: refreshToken,
    });
    if (error) {
      throw new Error(`Failed setting SSR session cookies for ${email}: ${error.message}`);
    }

    const context = await browser.newContext();
    const cookiesToAdd = Array.from(cookieStore.values()).map((cookie) => {
      const rawSameSite = cookie.options?.sameSite;
      const sameSite: 'Lax' | 'Strict' | 'None' =
        rawSameSite === 'strict' ? 'Strict' : rawSameSite === 'none' ? 'None' : 'Lax';

      return {
        name: cookie.name,
        value: cookie.value,
        domain: '127.0.0.1',
        path: cookie.options?.path ?? '/',
        httpOnly: Boolean(cookie.options?.httpOnly),
        secure: false,
        sameSite,
      };
    });

    await context.addCookies(cookiesToAdd);
    return context;
  }

  test.beforeAll(async () => {
    apiUrl = getRequiredEnv('NEXT_PUBLIC_SUPABASE_URL');
    anonKey = getRequiredEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY');
    const serviceRoleKey = getRequiredEnv('SUPABASE_SERVICE_ROLE_KEY');

    adminClient = createClient(apiUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    const { data: settingsRow, error: settingsError } = await adminClient
      .from('app_settings')
      .select('*')
      .eq('id', 1)
      .single<AppSettingsRow>();

    if (settingsError || !settingsRow) {
      throw new Error(
        `Failed snapshotting app_settings before E2E: ${settingsError?.message ?? 'missing'}`,
      );
    }
    originalSettings = settingsRow;

    const suffix = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    adminEmail = `e2e.web06b.admin.${suffix}@example.com`;
    adminUserId = await createConfirmedGoogleUser(adminEmail, 'E2E Web06b Admin');

    const { error: promoteError } = await adminClient
      .from('users')
      .update({ role: 'admin', full_name: 'E2E Web06b Admin' })
      .eq('id', adminUserId);

    if (promoteError) {
      throw new Error(`Failed promoting E2E admin: ${promoteError.message}`);
    }
  });

  test.afterAll(async () => {
    if (!adminClient) {
      return;
    }

    if (originalSettings) {
      await adminClient
        .from('app_settings')
        .update({
          opening_cash_paise: originalSettings.opening_cash_paise,
          opening_bank_paise: originalSettings.opening_bank_paise,
          opening_balance_date: originalSettings.opening_balance_date,
          default_monthly_fee_paise: originalSettings.default_monthly_fee_paise,
          billing_start_month: originalSettings.billing_start_month,
          high_amount_warning_paise: originalSettings.high_amount_warning_paise,
          updated_at: originalSettings.updated_at,
        })
        .eq('id', 1);
    }

    if (createdUserIds.length > 0) {
      const idFilter = createdUserIds.join(',');
      await adminClient
        .from('audit_logs')
        .delete()
        .or(`actor_id.in.(${idFilter}),entity_id.in.(${idFilter})`);
      await adminClient.from('users').delete().in('id', createdUserIds);

      for (const userId of createdUserIds) {
        await adminClient.auth.admin.deleteUser(userId);
      }
    }
  });

  test('displays onboarding checklist, Gemini free-tier data notice, and persists financial settings with propagation preview', async ({
    browser,
  }) => {
    const context = await createAuthenticatedContext(browser, adminEmail, adminUserId);
    const page = await context.newPage();

    try {
      await page.goto('/admin');

      // 1. Sidebar navigation exposes all Governance + Configuration links with accurate aria-current.
      const nav = page.getByRole('navigation', { name: 'Admin navigation' });
      await expect(nav.getByRole('link', { name: 'Overview' })).toHaveAttribute(
        'aria-current',
        'page',
      );
      await expect(nav.getByRole('link', { name: 'Maintenance' })).toHaveAttribute(
        'href',
        '/admin/maintenance',
      );
      await expect(nav.getByRole('link', { name: /Users & Access/i })).toHaveAttribute(
        'href',
        '/admin/users',
      );
      await expect(nav.getByRole('link', { name: 'Settings' })).toHaveAttribute(
        'href',
        '/admin/config/settings',
      );
      await expect(nav.getByRole('link', { name: 'Flats' })).toHaveAttribute(
        'href',
        '/admin/config/flats',
      );
      await expect(nav.getByRole('link', { name: 'Categories' })).toHaveAttribute(
        'href',
        '/admin/config/categories',
      );
      await expect(nav.getByRole('link', { name: 'App Release' })).toHaveAttribute(
        'href',
        '/admin/config/release',
      );

      // 2. First-Admin Onboarding Checklist is visible with all 5 items and direct links.
      const checklist = page.getByTestId('admin-onboarding-checklist');
      await expect(checklist).toBeVisible();
      await expect(checklist.getByTestId('onboarding-item-settings')).toBeVisible();
      await expect(checklist.getByTestId('onboarding-item-flats')).toBeVisible();
      await expect(checklist.getByTestId('onboarding-item-categories')).toBeVisible();
      await expect(checklist.getByTestId('onboarding-item-release')).toBeVisible();
      await expect(checklist.getByTestId('onboarding-item-users')).toBeVisible();

      // 3. Explicit Gemini Free-Tier Data Notice is visible on /admin.
      const geminiNotice = page.getByTestId('gemini-free-tier-notice');
      await expect(geminiNotice).toBeVisible();
      await expect(geminiNotice).toContainText('Gemini Free-Tier Data Notice');
      await expect(geminiNotice).toContainText(/Google Gemini API free tier/i);
      await expect(geminiNotice).toContainText(/Zero Resident PII Sent to Gemini/i);
      await expect(geminiNotice).toContainText(/Manual Form/i);

      // 4. Navigate to /admin/config/settings via sidebar link.
      await nav.getByRole('link', { name: 'Settings' }).click();
      await expect(page).toHaveURL(/\/admin\/config\/settings$/);
      await expect(
        page.getByRole('heading', { name: 'Apartment Financial Settings' }),
      ).toBeVisible();
      await expect(nav.getByRole('link', { name: 'Settings' })).toHaveAttribute(
        'aria-current',
        'page',
      );

      // 5. Verify plain-English fee propagation preview dynamically toggles between next month and current month.
      const currentMonth = getCurrentIstMonth();
      const nextMonth = addMonthsYm(currentMonth, 1);

      const preview = page.getByTestId('fee-propagation-preview');
      await expect(preview).toContainText(`next month`);
      await expect(preview).toContainText(nextMonth);
      await expect(preview).toContainText('fee_override_paise');
      await expect(preview).toContainText('override_reason');
      await expect(preview).toContainText('rolls back safely');

      const applyToggle = page.getByRole('checkbox', {
        name: new RegExp(`Apply default fee change to current month \\(${currentMonth}\\)`, 'i'),
      });
      await applyToggle.check();
      await expect(preview).toContainText(`current month`);
      await expect(preview).toContainText(currentMonth);

      await applyToggle.uncheck();
      await expect(preview).toContainText(`next month`);
      await expect(preview).toContainText(nextMonth);

      // 6. Verify decimal-string INR input updates + mandatory reason validation + persistence across reload.
      const openingCashInput = page.getByLabel(/Opening Cash Balance/i);
      const highWarningInput = page.getByLabel(/High-Amount Warning Threshold/i);
      const reasonInput = page.getByLabel(/Reason for Change/i);

      await expect(openingCashInput).toHaveAttribute('inputmode', 'decimal');
      await openingCashInput.fill('15250.75');
      await highWarningInput.fill('30000.50');

      // Submit without reason -> accessible error feedback.
      await page.getByTestId('settings-save-button').click();
      await expect(reasonInput).toHaveAttribute('aria-invalid', 'true');
      await expect(page.getByTestId('settings-error-banner')).toBeVisible();

      // Provide mandatory reason and submit.
      const auditReason = 'WEB-06b E2E decimal settings update';
      await reasonInput.fill(auditReason);
      await page.getByTestId('settings-save-button').click();

      await expect(page.getByTestId('settings-success-banner')).toBeVisible();
      await expect(page.getByTestId('saved-opening-cash')).toHaveText('₹15,250.75');
      await expect(page.getByTestId('saved-high-warning')).toHaveText('₹30,000.50');

      // Reload page and confirm persisted values survived round-trip.
      await page.reload();
      await expect(page.getByTestId('saved-opening-cash')).toHaveText('₹15,250.75');
      await expect(page.getByTestId('saved-high-warning')).toHaveText('₹30,000.50');
      await expect(page.getByLabel(/Opening Cash Balance/i)).toHaveValue('15250.75');
      await expect(page.getByLabel(/High-Amount Warning Threshold/i)).toHaveValue('30000.50');

      // Confirm audit log recorded the update.
      const { data: auditRows, error: auditError } = await adminClient
        .from('audit_logs')
        .select('entity_type, action, reason')
        .eq('actor_id', adminUserId)
        .eq('entity_type', 'app_settings')
        .eq('action', 'settings_update');

      expect(auditError).toBeNull();
      expect(auditRows?.some((row) => row.reason === auditReason)).toBe(true);
    } finally {
      await context.close();
    }
  });
});
