import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { type Browser, type BrowserContext, expect, test } from '@playwright/test';
import { addMonthsYm, getCurrentIstMonth, getTodayIst, monthEndDate } from '@repo/shared';
import { createServerClient } from '@supabase/ssr';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { PDFDocument } from 'pdf-lib';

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

interface AppSettingsSnapshot {
  opening_cash_paise: number;
  opening_bank_paise: number;
  opening_balance_date: string;
  default_monthly_fee_paise: number;
  billing_start_month: string;
  high_amount_warning_paise: number;
}

function getRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable for E2E tests: ${name}`);
  }
  return value;
}

test.describe('Sprint 6 Admin Overview Analytics, Authenticated PDF/CSV Exports & Post-Month Adjustments', () => {
  const createdUserIds: string[] = [];
  const createdTransactionIds: string[] = [];

  let apiUrl = '';
  let anonKey = '';
  let adminClient: SupabaseClient;
  let originalSettings: AppSettingsSnapshot | null = null;

  let runTag = '';
  let adminEmail = '';
  let adminUserId = '';
  let memberEmail = '';
  let memberUserId = '';
  let debitCategoryId = '';
  let creditCategoryId = '';

  let activeMonth = '';
  let closedMonth = '';
  let monthAfterClosed = '';
  let preInceptionMonth = '';
  let formulaDescription = '';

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
  ): Promise<{ context: BrowserContext; accessToken: string }> {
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

    const context = await browser.newContext({ acceptDownloads: true });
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
    return { context, accessToken };
  }

  test.beforeAll(async () => {
    apiUrl = getRequiredEnv('NEXT_PUBLIC_SUPABASE_URL');
    anonKey = getRequiredEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY');
    const serviceRoleKey = getRequiredEnv('SUPABASE_SERVICE_ROLE_KEY');

    adminClient = createClient(apiUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    runTag = `S6-${Date.now().toString(36).slice(-5)}`;
    activeMonth = getCurrentIstMonth();
    closedMonth = addMonthsYm(activeMonth, -2);
    monthAfterClosed = addMonthsYm(closedMonth, 1);
    preInceptionMonth = addMonthsYm(closedMonth, -1);

    // Snapshot app_settings so we can restore it deterministically in afterAll.
    const { data: settingsRow, error: settingsErr } = await adminClient
      .from('app_settings')
      .select(
        'opening_cash_paise, opening_bank_paise, opening_balance_date, default_monthly_fee_paise, billing_start_month, high_amount_warning_paise',
      )
      .eq('id', 1)
      .single<AppSettingsSnapshot>();
    if (settingsErr || !settingsRow) {
      throw new Error(`Failed loading app_settings: ${settingsErr?.message ?? 'missing'}`);
    }
    originalSettings = settingsRow;

    // Configure opening_balance_date to the 1st of closedMonth so:
    // - preInceptionMonth is strictly before inception
    // - closedMonth is a valid closed prior month with days 1..7 and day 8+ in the past
    // - activeMonth is the current active month
    const { error: updateSettingsErr } = await adminClient
      .from('app_settings')
      .update({
        opening_cash_paise: 150_000,
        opening_bank_paise: 420_000,
        opening_balance_date: `${closedMonth}-01`,
        billing_start_month: closedMonth,
      })
      .eq('id', 1);
    if (updateSettingsErr) {
      throw new Error(
        `Failed updating app_settings for Sprint 6 E2E: ${updateSettingsErr.message}`,
      );
    }

    // Create Admin & Member users.
    adminEmail = `e2e.sprint6.admin.${runTag.toLowerCase()}@example.com`;
    adminUserId = await createConfirmedGoogleUser(adminEmail, 'E2E Sprint6 Admin');
    const { error: promoteAdminErr } = await adminClient
      .from('users')
      .update({ role: 'admin', full_name: 'E2E Sprint6 Admin' })
      .eq('id', adminUserId);
    if (promoteAdminErr) {
      throw new Error(`Failed promoting Sprint 6 admin: ${promoteAdminErr.message}`);
    }

    memberEmail = `e2e.sprint6.member.${runTag.toLowerCase()}@example.com`;
    memberUserId = await createConfirmedGoogleUser(memberEmail, 'E2E Sprint6 Member');
    const { error: promoteMemberErr } = await adminClient
      .from('users')
      .update({ role: 'member', full_name: 'E2E Sprint6 Member' })
      .eq('id', memberUserId);
    if (promoteMemberErr) {
      throw new Error(`Failed promoting Sprint 6 member: ${promoteMemberErr.message}`);
    }

    const { data: categories, error: catErr } = await adminClient
      .from('categories')
      .select('id, slug, kind')
      .eq('is_active', true)
      .returns<Array<{ id: string; slug: string; kind: string }>>();
    if (catErr || !categories) {
      throw new Error(`Failed loading categories: ${catErr?.message ?? 'missing'}`);
    }

    debitCategoryId =
      categories.find((c) => c.slug === 'water_tanker')?.id ??
      categories.find((c) => c.kind === 'debit' && c.slug !== 'maintenance_refund')?.id ??
      '';
    creditCategoryId =
      categories.find((c) => c.kind === 'credit' && c.slug !== 'monthly_maintenance')?.id ?? '';
    if (!debitCategoryId || !creditCategoryId) {
      throw new Error('Could not resolve active non-maintenance debit and credit categories.');
    }

    // 1. Seed a closed-month debit transaction created on day 5 after closedMonth end (inside 7-day grace window).
    const graceWindowTxId = crypto.randomUUID();
    const { error: graceTxErr } = await adminClient.from('transactions').insert({
      id: graceWindowTxId,
      client_request_id: crypto.randomUUID(),
      type: 'debit',
      transfer_direction: null,
      payment_mode: 'cash',
      amount_paise: 75_000,
      category_id: debitCategoryId,
      description: `${runTag} Closed-month grace window expense`,
      transaction_date: `${closedMonth}-15`,
      receipt_storage_path: null,
      created_by: adminUserId,
      updated_by: adminUserId,
      created_at: `${monthAfterClosed}-05T10:00:00+05:30`,
      updated_at: `${monthAfterClosed}-05T10:00:00+05:30`,
    });
    if (graceTxErr) {
      throw new Error(`Failed seeding grace-window transaction: ${graceTxErr.message}`);
    }
    createdTransactionIds.push(graceWindowTxId);

    // 2. Seed an active-month debit transaction whose description starts with `=SUM(1+1)` for CSV formula-neutralization E2E.
    formulaDescription = `=SUM(1+1) ${runTag} Tanker invoice`;
    const activeFormulaTxId = crypto.randomUUID();
    const todayIst = getTodayIst();
    const activeTxDate = todayIst.startsWith(activeMonth) ? todayIst : `${activeMonth}-01`;
    const { error: formulaTxErr } = await adminClient.from('transactions').insert({
      id: activeFormulaTxId,
      client_request_id: crypto.randomUUID(),
      type: 'debit',
      transfer_direction: null,
      payment_mode: 'upi_bank',
      amount_paise: 125_000,
      category_id: debitCategoryId,
      description: formulaDescription,
      transaction_date: activeTxDate,
      receipt_storage_path: null,
      created_by: adminUserId,
      updated_by: adminUserId,
    });
    if (formulaTxErr) {
      throw new Error(`Failed seeding formula-trigger transaction: ${formulaTxErr.message}`);
    }
    createdTransactionIds.push(activeFormulaTxId);

    // 3. Seed an active-month credit transaction so both Income & Expense breakdowns render non-zero bars.
    const activeCreditTxId = crypto.randomUUID();
    const { error: creditTxErr } = await adminClient.from('transactions').insert({
      id: activeCreditTxId,
      client_request_id: crypto.randomUUID(),
      type: 'credit',
      transfer_direction: null,
      payment_mode: 'cash',
      amount_paise: 90_000,
      category_id: creditCategoryId,
      description: `${runTag} Clubhouse hall booking`,
      transaction_date: activeTxDate,
      receipt_storage_path: null,
      created_by: adminUserId,
      updated_by: adminUserId,
    });
    if (creditTxErr) {
      throw new Error(`Failed seeding active-month credit transaction: ${creditTxErr.message}`);
    }
    createdTransactionIds.push(activeCreditTxId);
  });

  test.afterAll(async () => {
    if (!adminClient) {
      return;
    }

    if (adminUserId) {
      const { data: adminTxs } = await adminClient
        .from('transactions')
        .select('id')
        .eq('created_by', adminUserId)
        .returns<Array<{ id: string }>>();
      for (const tx of adminTxs ?? []) {
        if (!createdTransactionIds.includes(tx.id)) {
          createdTransactionIds.push(tx.id);
        }
      }
    }

    if (createdTransactionIds.length > 0) {
      await adminClient
        .from('transactions')
        .update({
          deleted_at: new Date().toISOString(),
          deleted_by: adminUserId,
          delete_reason: 'Sprint 6 E2E cleanup',
        })
        .in('id', createdTransactionIds);
      await adminClient
        .from('maintenance_allocations')
        .delete()
        .in('transaction_id', createdTransactionIds);
      await adminClient.from('transactions').delete().in('id', createdTransactionIds);
    }

    const cleanupIds = [...createdTransactionIds, ...createdUserIds];
    if (cleanupIds.length > 0) {
      const idFilter = cleanupIds.join(',');
      await adminClient
        .from('audit_logs')
        .delete()
        .or(`actor_id.in.(${idFilter}),entity_id.in.(${idFilter})`);
    }

    if (originalSettings) {
      await adminClient.from('app_settings').update(originalSettings).eq('id', 1);
    }

    if (createdUserIds.length > 0) {
      await adminClient.from('users').delete().in('id', createdUserIds);
      for (const userId of createdUserIds) {
        await adminClient.auth.admin.deleteUser(userId);
      }
    }
  });

  test('validates Admin overview analytics, pre-inception & RBAC guards, authenticated PDF/CSV downloads, and grace-window vs day 8+ post-month adjustment alerting', async ({
    browser,
    request,
  }) => {
    test.setTimeout(90_000);

    const { context: adminContext, accessToken: adminAccessToken } =
      await createAuthenticatedContext(browser, adminEmail, adminUserId);
    const { accessToken: memberAccessToken } = await mintGoTrueSession(memberEmail, memberUserId);
    const page = await adminContext.newPage();

    try {
      await page.setViewportSize({ width: 1280, height: 900 });

      // =========================================================================
      // 1. Admin Overview Analytics UI & Preserved Onboarding / Gemini Sections
      // =========================================================================
      await page.goto('/admin');

      await expect(page.getByTestId('overview-live-cash')).toBeVisible();
      await expect(page.getByTestId('overview-live-bank')).toBeVisible();
      await expect(page.getByTestId('overview-live-total')).toBeVisible();

      await expect(page.getByTestId('overview-collection-rate')).toBeVisible();
      await expect(page.getByTestId('overview-pending-dues')).toBeVisible();
      await expect(page.getByTestId('overview-cumulative-arrears')).toBeVisible();

      await expect(page.getByTestId('income-expense-chart')).toBeVisible();
      await expect(page.getByTestId('category-breakdown-chart')).toBeVisible();

      // Preserved Sprint 3 Onboarding Checklist & Gemini Free-Tier Notice
      await expect(page.getByTestId('admin-onboarding-checklist')).toBeVisible();
      await expect(page.getByTestId('gemini-free-tier-notice')).toBeVisible();

      // =========================================================================
      // 2. Pre-Inception Guard (UI Selector + Direct Route + API 400)
      // =========================================================================
      const preInceptionOption = page
        .getByTestId('overview-month-select')
        .locator(`option[value="${preInceptionMonth}"]`);
      await expect(preInceptionOption).toHaveCount(1);
      await expect(preInceptionOption).toBeDisabled();

      await page.goto(`/admin?month=${encodeURIComponent(preInceptionMonth)}`);
      await expect(page.getByTestId('export-monthly-pdf-btn')).toBeDisabled();

      const preInceptionApiRes = await request.get(
        `/api/exports/monthly-pdf?month=${encodeURIComponent(preInceptionMonth)}`,
        {
          headers: { Authorization: `Bearer ${adminAccessToken}` },
        },
      );
      expect(preInceptionApiRes.status()).toBe(400);
      expect(preInceptionApiRes.headers()['cache-control'] ?? '').toContain('no-store');

      // =========================================================================
      // 3. RBAC Guard: Non-Admin (member) Bearer Token -> HTTP 403
      // =========================================================================
      const memberPdfRes = await request.get(
        `/api/exports/monthly-pdf?month=${encodeURIComponent(activeMonth)}`,
        {
          headers: { Authorization: `Bearer ${memberAccessToken}` },
        },
      );
      expect(memberPdfRes.status()).toBe(403);

      const memberCsvRes = await request.get(
        `/api/exports/ledger-csv?month=${encodeURIComponent(activeMonth)}`,
        {
          headers: { Authorization: `Bearer ${memberAccessToken}` },
        },
      );
      expect(memberCsvRes.status()).toBe(403);

      // =========================================================================
      // 4. Bearer-Authenticated PDF Download on Active Month
      // =========================================================================
      await page.goto(`/admin?month=${encodeURIComponent(activeMonth)}`);
      await expect(page.getByTestId('export-monthly-pdf-btn')).toBeEnabled();

      const pdfRequestPromise = page.waitForRequest(
        (req) =>
          req.url().includes(`/api/exports/monthly-pdf?month=${encodeURIComponent(activeMonth)}`) &&
          req.method() === 'GET',
      );
      const pdfResponsePromise = page.waitForResponse(
        (res) =>
          res.url().includes(`/api/exports/monthly-pdf?month=${encodeURIComponent(activeMonth)}`) &&
          res.request().method() === 'GET',
      );
      const pdfDownloadPromise = page.waitForEvent('download');

      await page.getByTestId('export-monthly-pdf-btn').click();

      const [pdfReq, pdfRes, pdfDownload] = await Promise.all([
        pdfRequestPromise,
        pdfResponsePromise,
        pdfDownloadPromise,
      ]);

      expect(pdfReq.headers()['authorization']).toMatch(/^Bearer .+/);
      expect(pdfRes.status()).toBe(200);
      expect(pdfRes.headers()['cache-control'] ?? '').toContain('no-store');
      expect(pdfRes.headers()['content-type'] ?? '').toContain('application/pdf');

      const pdfPath = await pdfDownload.path();
      expect(pdfPath).toBeTruthy();
      const pdfBytes = await fs.readFile(pdfPath!);
      expect(pdfBytes.byteLength).toBeGreaterThan(1024);
      expect(pdfBytes.subarray(0, 5).toString('ascii')).toBe('%PDF-');

      const loadedPdf = await PDFDocument.load(pdfBytes);
      expect(loadedPdf.getPageCount()).toBeGreaterThanOrEqual(1);
      await expect(page.getByTestId('overview-export-success')).toBeVisible();

      // =========================================================================
      // 5. Bearer-Authenticated Formula-Safe CSV Download (UTF-8 BOM + Neutralization)
      // =========================================================================
      const csvRequestPromise = page.waitForRequest(
        (req) =>
          req.url().includes(`/api/exports/ledger-csv?month=${encodeURIComponent(activeMonth)}`) &&
          req.method() === 'GET',
      );
      const csvResponsePromise = page.waitForResponse(
        (res) =>
          res.url().includes(`/api/exports/ledger-csv?month=${encodeURIComponent(activeMonth)}`) &&
          res.request().method() === 'GET',
      );
      const csvDownloadPromise = page.waitForEvent('download');

      await page.getByTestId('export-ledger-csv-btn').click();

      const [csvReq, csvRes, csvDownload] = await Promise.all([
        csvRequestPromise,
        csvResponsePromise,
        csvDownloadPromise,
      ]);

      expect(csvReq.headers()['authorization']).toMatch(/^Bearer .+/);
      expect(csvRes.status()).toBe(200);
      expect(csvRes.headers()['cache-control'] ?? '').toContain('no-store');
      expect(csvRes.headers()['content-type'] ?? '').toContain('text/csv');

      const csvPath = await csvDownload.path();
      expect(csvPath).toBeTruthy();
      const csvBytes = await fs.readFile(csvPath!);
      // Verify UTF-8 BOM (0xEF 0xBB 0xBF)
      expect(csvBytes[0]).toBe(0xef);
      expect(csvBytes[1]).toBe(0xbb);
      expect(csvBytes[2]).toBe(0xbf);

      const csvText = csvBytes.subarray(3).toString('utf8');
      expect(csvText).toContain(`'${formulaDescription}`);
      expect(csvText).not.toContain(`,${formulaDescription}`);

      // =========================================================================
      // 6. Post-Month Adjustments Alerting (Grace Window vs Day 8+)
      // =========================================================================
      // 6a. Prior closed month has only a day-5 grace-window transaction -> banner NOT visible.
      await page.goto(`/admin?month=${encodeURIComponent(closedMonth)}`);
      await expect(page.getByTestId('overview-live-total')).toBeVisible();
      await expect(page.getByTestId('post-month-adjustments-banner')).toHaveCount(0);

      // 6b. Insert a balance-affecting transaction for closedMonth strictly on Day 8+ after month end.
      const day8TxId = crypto.randomUUID();
      const closedMonthEnd = monthEndDate(closedMonth);
      const { error: day8TxErr } = await adminClient.from('transactions').insert({
        id: day8TxId,
        client_request_id: crypto.randomUUID(),
        type: 'debit',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_paise: 40_000,
        category_id: debitCategoryId,
        description: `${runTag} Day-8+ retroactive adjustment`,
        transaction_date: closedMonthEnd,
        receipt_storage_path: null,
        created_by: adminUserId,
        updated_by: adminUserId,
        created_at: `${monthAfterClosed}-08T00:05:00+05:30`,
        updated_at: `${monthAfterClosed}-08T00:05:00+05:30`,
      });
      expect(day8TxErr).toBeNull();
      createdTransactionIds.push(day8TxId);

      // Reload /admin?month=<closedMonth> -> post-month-adjustments-banner MUST now be visible!
      await page.reload();
      const banner = page.getByTestId('post-month-adjustments-banner');
      await expect(banner).toBeVisible();
      await expect(banner).toContainText(/Post-month adjustments detected/i);
    } finally {
      await adminContext.close();
    }
  });
});
