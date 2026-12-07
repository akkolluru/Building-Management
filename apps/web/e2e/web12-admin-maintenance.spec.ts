import { type Browser, type BrowserContext, expect, test } from '@playwright/test';
import {
  addMonthsYm,
  type FlatRow,
  getCurrentIstMonth,
  MAX_ADVANCE_MONTHS,
  type MaintenanceMonthlyDueRow,
} from '@repo/shared';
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

test.describe('WEB-12 Admin /admin/maintenance Grid & Per-Month Due Override Modal', () => {
  const createdUserIds: string[] = [];

  let apiUrl = '';
  let anonKey = '';
  let adminClient: SupabaseClient;
  let adminEmail = '';
  let adminUserId = '';
  let billingStartMonth = '';
  let defaultMonthlyFeePaise = 0;
  let targetMonth = '';
  let targetFlat: FlatRow | null = null;
  let originalDueRow: MaintenanceMonthlyDueRow | null = null;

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

    const [{ data: settings, error: settingsError }, { data: flats, error: flatsError }] =
      await Promise.all([
        adminClient
          .from('app_settings')
          .select('billing_start_month, default_monthly_fee_paise')
          .eq('id', 1)
          .single<{ billing_start_month: string; default_monthly_fee_paise: number }>(),
        adminClient
          .from('flats')
          .select('*')
          .order('sort_order', { ascending: true })
          .returns<FlatRow[]>(),
      ]);

    if (settingsError || !settings) {
      throw new Error(`Failed loading app_settings: ${settingsError?.message ?? 'missing'}`);
    }
    if (flatsError || !flats || flats.length === 0) {
      throw new Error(`Failed loading flats: ${flatsError?.message ?? 'empty'}`);
    }

    billingStartMonth = settings.billing_start_month;
    defaultMonthlyFeePaise = settings.default_monthly_fee_paise;
    const currentIstMonth = getCurrentIstMonth();
    const maxMonth = addMonthsYm(currentIstMonth, MAX_ADVANCE_MONTHS);
    targetMonth =
      currentIstMonth < billingStartMonth
        ? billingStartMonth
        : currentIstMonth > maxMonth
          ? maxMonth
          : currentIstMonth;

    // Pick a flat that has 0 net active allocations in targetMonth so ₹0 Exemption can be tested safely.
    const { data: allocRows } = await adminClient
      .from('maintenance_allocations')
      .select('flat_id, amount_paise, transactions!inner(deleted_at)')
      .eq('billing_month', targetMonth)
      .is('transactions.deleted_at', null);

    const paidByFlat = new Map<string, number>();
    for (const row of allocRows ?? []) {
      const flatId = String((row as { flat_id: string }).flat_id);
      const amount = Number((row as { amount_paise: number }).amount_paise);
      paidByFlat.set(flatId, (paidByFlat.get(flatId) ?? 0) + amount);
    }

    targetFlat =
      flats.find(
        (f) =>
          (paidByFlat.get(f.id) ?? 0) <= 0 && (f.fee_override_paise ?? defaultMonthlyFeePaise) > 0,
      ) ??
      flats.find((f) => (paidByFlat.get(f.id) ?? 0) <= 0) ??
      flats[0]!;

    const { data: existingDue } = await adminClient
      .from('maintenance_monthly_dues')
      .select('*')
      .eq('flat_id', targetFlat.id)
      .eq('billing_month', targetMonth)
      .maybeSingle<MaintenanceMonthlyDueRow>();

    originalDueRow = existingDue ?? null;

    const suffix = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    adminEmail = `e2e.web12.admin.${suffix}@example.com`;
    adminUserId = await createConfirmedGoogleUser(adminEmail, 'E2E Web12 Admin');

    const { error: promoteError } = await adminClient
      .from('users')
      .update({ role: 'admin', full_name: 'E2E Web12 Admin' })
      .eq('id', adminUserId);

    if (promoteError) {
      throw new Error(`Failed promoting E2E admin: ${promoteError.message}`);
    }
  });

  test.afterAll(async () => {
    if (!adminClient) {
      return;
    }

    if (targetFlat && targetMonth) {
      if (originalDueRow) {
        await adminClient
          .from('maintenance_monthly_dues')
          .update({
            due_paise: originalDueRow.due_paise,
            is_vacant: originalDueRow.is_vacant,
            is_exempt: originalDueRow.is_exempt,
            override_reason: originalDueRow.override_reason,
            updated_by: originalDueRow.updated_by,
            updated_at: originalDueRow.updated_at,
          })
          .eq('id', originalDueRow.id);
      } else {
        const defaultDue = targetFlat.fee_override_paise ?? defaultMonthlyFeePaise;
        await adminClient
          .from('maintenance_monthly_dues')
          .update({
            due_paise: defaultDue,
            is_vacant: targetFlat.is_vacant,
            is_exempt: defaultDue === 0,
            override_reason: null,
            updated_by: null,
          })
          .eq('flat_id', targetFlat.id)
          .eq('billing_month', targetMonth);
      }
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

  test('renders 20-flat grid, KPIs, filters, +12m clamping, and persists ₹0 exemption override', async ({
    browser,
  }) => {
    if (!targetFlat) {
      throw new Error('targetFlat not initialized');
    }

    const context = await createAuthenticatedContext(browser, adminEmail, adminUserId);
    const page = await context.newPage();

    try {
      await page.goto('/admin/maintenance');

      await expect(page.getByRole('heading', { name: /20-Flat Maintenance Grid/i })).toBeVisible();
      await expect(page.getByTestId('filtered-row-count')).toHaveText('Showing 20 of 20 flats');
      await expect(page.getByTestId('kpi-total-due')).toBeVisible();
      await expect(page.getByTestId('kpi-total-collected')).toBeVisible();
      await expect(page.getByTestId('kpi-total-pending')).toBeVisible();
      await expect(page.getByTestId('kpi-collection-rate')).toBeVisible();
      await expect(page.getByTestId('kpi-count-paid')).toBeVisible();
      await expect(page.getByTestId('kpi-count-partial')).toBeVisible();
      await expect(page.getByTestId('kpi-count-pending')).toBeVisible();
      await expect(page.getByTestId('kpi-count-exempt')).toBeVisible();

      // Verify search, status, and occupancy filters
      await page.getByTestId('filter-search').fill(targetFlat.flat_number);
      await expect(page.getByTestId(`admin-flat-row-${targetFlat.flat_number}`)).toBeVisible();
      await expect(page.getByTestId('filtered-row-count')).toContainText('of 20 flats');

      await page.getByTestId('filter-occupancy').selectOption('vacant');
      await page.getByTestId('filter-status').selectOption('pending');
      await page.getByTestId('filter-clear-button').click();
      await expect(page.getByTestId('filtered-row-count')).toHaveText('Showing 20 of 20 flats');

      // Verify +12m month clamping
      const currentIstMonth = getCurrentIstMonth();
      const maxMonth = addMonthsYm(currentIstMonth, MAX_ADVANCE_MONTHS);
      const monthSelect = page.getByTestId('admin-month-select');

      await monthSelect.selectOption(maxMonth);
      await expect(page.getByTestId('admin-month-next')).toBeDisabled();
      await expect(page.getByTestId('advance-month-pill')).toBeVisible();

      // Check closed-month warning if billing_start_month < currentIstMonth
      if (billingStartMonth < currentIstMonth) {
        await monthSelect.selectOption(billingStartMonth);
        await expect(page.getByTestId('admin-month-prev')).toBeDisabled();
        await expect(page.getByTestId('closed-month-pill')).toBeVisible();

        await page.getByTestId(`override-due-${targetFlat.flat_number}`).click();
        const closedDialog = page.getByTestId('due-override-dialog');
        await expect(closedDialog).toBeVisible();
        await expect(closedDialog.getByTestId('closed-month-warning')).toBeVisible();
        await closedDialog.getByRole('button', { name: 'Cancel' }).click();
        await expect(closedDialog).toBeHidden();
      }

      // Return to targetMonth and perform ₹0 Exemption override on targetFlat
      await monthSelect.selectOption(targetMonth);
      await expect(page.getByTestId(`admin-flat-row-${targetFlat.flat_number}`)).toBeVisible();

      await page.getByTestId(`override-due-${targetFlat.flat_number}`).click();
      const dialog = page.getByTestId('due-override-dialog');
      await expect(dialog).toBeVisible();
      await expect(dialog.getByTestId('override-allocation-floor')).toContainText('₹0');

      const exemptSwitch = dialog.getByTestId('override-exempt-switch');
      await expect(exemptSwitch).toBeEnabled();
      await exemptSwitch.check();

      const dueInput = dialog.getByTestId('override-due-input');
      await expect(dueInput).toBeDisabled();
      await expect(dueInput).toHaveValue('0');

      const overrideReasonText = 'WEB-12 E2E ₹0 exemption waiver';
      await dialog.getByTestId('override-reason-input').fill(overrideReasonText);
      await dialog.getByTestId('override-save-button').click();

      await expect(dialog).toBeHidden();
      await expect(page.getByTestId('admin-maintenance-success')).toBeVisible();
      await expect(page.getByTestId(`admin-flat-status-${targetFlat.flat_number}`)).toContainText(
        'Exempt',
      );
      await expect(page.getByTestId(`admin-flat-due-${targetFlat.flat_number}`)).toHaveText('₹0');
      await expect(
        page.getByTestId(`admin-flat-override-badge-${targetFlat.flat_number}`),
      ).toHaveText('Manual Override');
      await expect(
        page.getByTestId(`admin-flat-override-reason-${targetFlat.flat_number}`),
      ).toHaveText(overrideReasonText);

      // Reload and verify persistence
      await page.reload();
      await expect(page.getByTestId(`admin-flat-status-${targetFlat.flat_number}`)).toContainText(
        'Exempt',
      );
      await expect(page.getByTestId(`admin-flat-due-${targetFlat.flat_number}`)).toHaveText('₹0');
      await expect(
        page.getByTestId(`admin-flat-override-reason-${targetFlat.flat_number}`),
      ).toHaveText(overrideReasonText);
    } finally {
      await context.close();
    }
  });
});
