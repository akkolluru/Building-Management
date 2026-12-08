import { type Browser, type BrowserContext, expect, test } from '@playwright/test';
import { addMonthsYm, getCurrentIstMonth, getTodayIst, paiseToDecimalString } from '@repo/shared';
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

// Valid 1x1 JPEG image bytes for real Storage upload + <img> rendering verification.
const TINY_VALID_JPEG_BYTES = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==',
  'base64',
);

function getRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable for E2E tests: ${name}`);
  }
  return value;
}

test.describe('WEB-10 Admin Backdated Manual Entry, Maintenance Allocations & Append Receipt', () => {
  const createdUserIds: string[] = [];
  const createdTransactionIds: string[] = [];
  const uploadedReceiptPaths: string[] = [];

  let apiUrl = '';
  let anonKey = '';
  let adminClient: SupabaseClient;
  let adminEmail = '';
  let adminUserId = '';
  let runTag = '';

  let targetFlatId = '';
  let twoMonthAmountPaise = 0;
  let backdateIso = '';
  let highAmountWarningPaise = 2_500_000;
  let monthlyMaintenanceCategoryId = '';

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

    runTag = `W10-${Date.now().toString(36).slice(-5)}`;
    adminEmail = `e2e.web10.admin.${runTag.toLowerCase()}@example.com`;
    adminUserId = await createConfirmedGoogleUser(adminEmail, 'E2E Web10 Admin');

    const { error: promoteErr } = await adminClient
      .from('users')
      .update({ role: 'admin', full_name: 'E2E Web10 Admin' })
      .eq('id', adminUserId);
    if (promoteErr) {
      throw new Error(`Failed promoting WEB-10 E2E admin: ${promoteErr.message}`);
    }

    const { data: settingsRow, error: settingsErr } = await adminClient
      .from('app_settings')
      .select('opening_balance_date, billing_start_month, high_amount_warning_paise')
      .eq('id', 1)
      .single<{
        opening_balance_date: string;
        billing_start_month: string;
        high_amount_warning_paise: number;
      }>();
    if (settingsErr || !settingsRow) {
      throw new Error(`Failed loading app_settings: ${settingsErr?.message ?? 'missing'}`);
    }
    highAmountWarningPaise = settingsRow.high_amount_warning_paise;

    // Pick a closed-month backdate strictly prior to currentIstMonth and >= opening_balance_date.
    const currentIstMonth = getCurrentIstMonth();
    const prevMonthYm = addMonthsYm(currentIstMonth, -1);
    const prevMonthCandidate = `${prevMonthYm}-15`;
    backdateIso =
      prevMonthCandidate >= settingsRow.opening_balance_date
        ? prevMonthCandidate
        : settingsRow.opening_balance_date;

    const { data: catRow, error: catErr } = await adminClient
      .from('categories')
      .select('id')
      .eq('slug', 'monthly_maintenance')
      .single<{ id: string }>();
    if (catErr || !catRow) {
      throw new Error(
        `Failed loading monthly_maintenance category: ${catErr?.message ?? 'missing'}`,
      );
    }
    monthlyMaintenanceCategoryId = catRow.id;

    // Find a flat with at least 2 open unpaid months via get_flat_open_dues as our E2E admin.
    const adminSession = await mintGoTrueSession(adminEmail, adminUserId);
    const adminCallerClient = createClient(apiUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { Authorization: `Bearer ${adminSession.accessToken}` } },
    });

    const { data: flats, error: flatsErr } = await adminClient
      .from('flats')
      .select('id, flat_number')
      .order('sort_order', { ascending: true })
      .returns<Array<{ id: string; flat_number: string }>>();
    if (flatsErr || !flats || flats.length === 0) {
      throw new Error(`Failed loading flats: ${flatsErr?.message ?? 'missing'}`);
    }

    for (const flat of flats) {
      const { data: duesRaw, error: duesErr } = await adminCallerClient.rpc('get_flat_open_dues', {
        p_flat_id: flat.id,
      });
      if (duesErr || !Array.isArray(duesRaw)) {
        continue;
      }
      const openRows = (
        duesRaw as Array<{ billing_month: string; pending_paise: number; is_exempt: boolean }>
      ).filter((d) => !d.is_exempt && d.pending_paise > 0);
      if (openRows.length >= 2) {
        targetFlatId = flat.id;
        twoMonthAmountPaise = openRows[0]!.pending_paise + openRows[1]!.pending_paise;
        break;
      }
    }

    if (!targetFlatId || twoMonthAmountPaise <= 0) {
      throw new Error('Could not find a flat with at least 2 open unpaid maintenance months.');
    }
  });

  test.afterAll(async () => {
    if (!adminClient) {
      return;
    }

    // Collect any transactions created by our E2E admin during the run.
    if (adminUserId) {
      const { data: adminTxs } = await adminClient
        .from('transactions')
        .select('id, receipt_storage_path')
        .eq('created_by', adminUserId)
        .returns<Array<{ id: string; receipt_storage_path: string | null }>>();
      for (const tx of adminTxs ?? []) {
        if (!createdTransactionIds.includes(tx.id)) {
          createdTransactionIds.push(tx.id);
        }
        if (tx.receipt_storage_path && !uploadedReceiptPaths.includes(tx.receipt_storage_path)) {
          uploadedReceiptPaths.push(tx.receipt_storage_path);
        }
      }
    }

    if (createdTransactionIds.length > 0) {
      // Soft-delete first so deferred allocation-sum trigger permits deleting allocations,
      // then remove allocations (FK RESTRICT) and transactions cleanly.
      await adminClient
        .from('transactions')
        .update({
          deleted_at: new Date().toISOString(),
          deleted_by: adminUserId,
          delete_reason: 'WEB-10 E2E cleanup',
        })
        .in('id', createdTransactionIds);
      await adminClient
        .from('maintenance_allocations')
        .delete()
        .in('transaction_id', createdTransactionIds);
      await adminClient.from('transactions').delete().in('id', createdTransactionIds);
    }

    if (uploadedReceiptPaths.length > 0) {
      await adminClient.storage.from('receipts').remove(uploadedReceiptPaths);
    }

    const cleanupIds = [...createdTransactionIds, ...createdUserIds];
    if (cleanupIds.length > 0) {
      const idFilter = cleanupIds.join(',');
      await adminClient
        .from('audit_logs')
        .delete()
        .or(`actor_id.in.(${idFilter}),entity_id.in.(${idFilter})`);
    }

    if (createdUserIds.length > 0) {
      await adminClient.from('users').delete().in('id', createdUserIds);
      for (const userId of createdUserIds) {
        await adminClient.auth.admin.deleteUser(userId);
      }
    }
  });

  test('supports backdated 2-month maintenance allocation with closed-month warning, double-click idempotency, lazy append-only receipt viewer, transfer UI swap, and high-amount guardrail', async ({
    browser,
  }) => {
    const context = await createAuthenticatedContext(browser, adminEmail, adminUserId);
    const page = await context.newPage();

    const signedUrlRequests: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/storage/v1/object/sign/receipts')) {
        signedUrlRequests.push(req.url());
      }
    });

    try {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto('/admin/ledger');
      await expect(
        page.getByRole('heading', { name: /Admin Ledger & Flagged Queue/i }),
      ).toBeVisible();

      // 1. Zero eager signed-URL calls on initial load.
      expect(signedUrlRequests).toHaveLength(0);

      // 2. Open Manual Entry modal -> Credit + Monthly Maintenance + 2-month span + backdated closed month.
      await page.getByTestId('admin-add-entry-button').click();
      const modal = page.getByTestId('manual-entry-dialog');
      await expect(modal).toBeVisible();

      await modal.getByTestId('manual-type-credit').check();
      await modal.getByTestId('manual-mode-upi_bank').check();
      await modal.getByTestId('manual-category-select').selectOption(monthlyMaintenanceCategoryId);

      // Maintenance Allocation Editor appears automatically for monthly_maintenance.
      const allocEditor = modal.getByTestId('maintenance-allocation-editor');
      await expect(allocEditor).toBeVisible();

      await modal
        .getByTestId('manual-amount-input')
        .fill(paiseToDecimalString(twoMonthAmountPaise));
      await modal.getByTestId('manual-date-input').fill(backdateIso);

      // Closed-month warning must appear when backdated prior to currentIstMonth.
      if (backdateIso.slice(0, 7) < getCurrentIstMonth()) {
        await expect(modal.getByTestId('manual-entry-closed-month-warning')).toBeVisible();
      }

      // Select target flat -> verify 2-month allocation preview renders.
      await allocEditor.getByTestId('allocation-flat-select').selectOption(targetFlatId);
      const previewRows = allocEditor.locator('[data-testid="allocation-preview-table"] tbody tr');
      await expect(previewRows).toHaveCount(2);

      const maintDescription = `${runTag} Backdated 2-month maintenance`;
      await modal.getByTestId('manual-description-input').fill(maintDescription);

      // 3. Verify double-click idempotency: rapid dblclick produces exactly 1 DB transaction.
      const submitBtn = modal.getByTestId('manual-entry-submit-button');
      await submitBtn.dblclick();

      await expect(modal).toBeHidden();
      await expect(page.getByTestId('admin-ledger-success')).toBeVisible();

      const { data: createdMaintRows, error: queryMaintErr } = await adminClient
        .from('transactions')
        .select('id, client_request_id, version, receipt_storage_path')
        .eq('created_by', adminUserId)
        .eq('description', maintDescription)
        .returns<
          Array<{
            id: string;
            client_request_id: string;
            version: number;
            receipt_storage_path: string | null;
          }>
        >();
      if (queryMaintErr) {
        throw new Error(`Failed verifying created maintenance tx: ${queryMaintErr.message}`);
      }
      expect(createdMaintRows).toHaveLength(1);
      const createdMaintTx = createdMaintRows![0]!;
      createdTransactionIds.push(createdMaintTx.id);
      expect(createdMaintTx.receipt_storage_path).toBeNull();

      // Also verify server-side idempotency replay with same client_request_id returns is_duplicate: true.
      const adminSession = await mintGoTrueSession(adminEmail, adminUserId);
      const adminCallerClient = createClient(apiUrl, anonKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        global: { headers: { Authorization: `Bearer ${adminSession.accessToken}` } },
      });
      const { data: replayData, error: replayErr } = await adminCallerClient.rpc(
        'create_transaction',
        {
          p_client_request_id: createdMaintTx.client_request_id,
          p_fields: {
            type: 'credit',
            transfer_direction: null,
            payment_mode: 'upi_bank',
            amount_paise: twoMonthAmountPaise,
            category_id: monthlyMaintenanceCategoryId,
            description: maintDescription,
            transaction_date: backdateIso,
            receipt_storage_path: null,
          },
          p_allocations: [],
        },
      );
      expect(replayErr).toBeNull();
      expect((replayData as { is_duplicate?: boolean } | null)?.is_duplicate).toBe(true);

      // 4. Filter to the newly created transaction, open Detail Drawer, attach receipt post-save.
      await page.getByTestId('admin-filter-search').fill(maintDescription);
      await page.getByTestId('admin-filter-apply-button').click();

      const txRow = page.getByTestId(`admin-ledger-row-${createdMaintTx.id}`);
      await expect(txRow).toBeVisible();
      await page.getByTestId(`admin-view-details-${createdMaintTx.id}`).click();

      const drawer = page.getByTestId('admin-transaction-detail-drawer');
      await expect(drawer).toBeVisible();
      await expect(drawer.getByTestId('append-receipt-control')).toBeVisible();

      // Still 0 signed-URL calls before attaching.
      expect(signedUrlRequests).toHaveLength(0);

      await drawer.getByTestId('append-receipt-file-input').setInputFiles({
        name: 'maintenance-receipt.jpg',
        mimeType: 'image/jpeg',
        buffer: TINY_VALID_JPEG_BYTES,
      });
      await drawer.getByTestId('append-receipt-submit-button').click();

      // "View Receipt" button immediately replaces the attach control, with STILL 0 signed-URL calls!
      const viewReceiptBtn = drawer.getByTestId('admin-view-receipt-button');
      await expect(viewReceiptBtn).toBeVisible();
      expect(signedUrlRequests).toHaveLength(0);

      // Click "View Receipt" -> exactly 1 signed-URL call + image loads cleanly.
      const signResponsePromise = page.waitForResponse(
        (res) =>
          res.url().includes('/storage/v1/object/sign/receipts/') &&
          res.request().method() === 'POST',
      );
      await viewReceiptBtn.click();
      expect((await signResponsePromise).status()).toBe(200);
      expect(signedUrlRequests).toHaveLength(1);

      const receiptImg = drawer.getByTestId('admin-receipt-image');
      await expect(receiptImg).toBeVisible();
      await expect
        .poll(async () =>
          receiptImg.evaluate((el) => {
            const img = el as HTMLImageElement;
            return img.complete && img.naturalWidth > 0;
          }),
        )
        .toBe(true);

      await drawer.getByTestId('drawer-close-button').click();
      await expect(drawer).toBeHidden();

      // 5. Verify Transfer mode UI swap + High-Amount confirmation guardrail.
      await page.getByTestId('admin-add-entry-button').click();
      await expect(modal).toBeVisible();

      await modal.getByTestId('manual-type-transfer').check();
      await expect(modal.getByTestId('manual-transfer-direction-group')).toBeVisible();
      await expect(modal.getByTestId('manual-payment-mode-group')).toHaveCount(0);
      await expect(modal.getByTestId('manual-category-select')).toHaveCount(0);

      await modal.getByTestId('manual-transfer-cash_to_bank').check();
      const highAmountPaise = Math.max(highAmountWarningPaise, 2_500_000);
      await modal.getByTestId('manual-amount-input').fill(paiseToDecimalString(highAmountPaise));
      await modal.getByTestId('manual-date-input').fill(getTodayIst());

      const transferDescription = `${runTag} High amount cash deposit`;
      await modal.getByTestId('manual-description-input').fill(transferDescription);

      // High-amount warning box must appear and block submit until confirmed.
      await expect(modal.getByTestId('manual-high-amount-warning')).toBeVisible();
      await modal.getByTestId('manual-entry-submit-button').click();
      await expect(modal.getByTestId('manual-high-amount-error')).toBeVisible();
      await expect(modal).toBeVisible();

      // Confirm checkbox -> submit succeeds cleanly.
      await modal.getByTestId('manual-high-amount-checkbox').check();
      await modal.getByTestId('manual-entry-submit-button').click();

      await expect(modal).toBeHidden();
      await expect(page.getByTestId('admin-ledger-success')).toBeVisible();

      const { data: createdTransferRows, error: queryTransferErr } = await adminClient
        .from('transactions')
        .select('id, type, transfer_direction, payment_mode, category_id, amount_paise')
        .eq('created_by', adminUserId)
        .eq('description', transferDescription)
        .returns<
          Array<{
            id: string;
            type: string;
            transfer_direction: string | null;
            payment_mode: string | null;
            category_id: string | null;
            amount_paise: number;
          }>
        >();
      if (queryTransferErr) {
        throw new Error(`Failed verifying created transfer tx: ${queryTransferErr.message}`);
      }
      expect(createdTransferRows).toHaveLength(1);
      expect(createdTransferRows![0]).toMatchObject({
        type: 'transfer',
        transfer_direction: 'cash_to_bank',
        payment_mode: null,
        category_id: null,
        amount_paise: highAmountPaise,
      });
      createdTransactionIds.push(createdTransferRows![0]!.id);
    } finally {
      await context.close();
    }
  });
});
