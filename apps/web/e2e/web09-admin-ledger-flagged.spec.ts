import crypto from 'node:crypto';
import { type Browser, type BrowserContext, expect, test } from '@playwright/test';
import { getTodayIst } from '@repo/shared';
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

test.describe('WEB-09 Admin Cursor-Paginated Ledger & Flagged Queue (/admin/ledger)', () => {
  const createdUserIds: string[] = [];
  const createdTransactionIds: string[] = [];
  const uploadedReceiptPaths: string[] = [];

  let apiUrl = '';
  let anonKey = '';
  let adminClient: SupabaseClient;
  let adminEmail = '';
  let adminUserId = '';
  let treasurerEmail = '';
  let treasurerUserId = '';
  let runTag = '';
  let baselineFlaggedCount = 0;

  let receiptTxId = '';
  let olderFlaggedTxId = '';
  let newerFlaggedTxId = '';
  let deletedTxId = '';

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

    const { count: existingFlaggedCount, error: countErr } = await adminClient
      .from('transactions')
      .select('id', { count: 'exact', head: true })
      .is('deleted_at', null)
      .eq('is_flagged', true);
    if (countErr) {
      throw new Error(`Failed reading baseline flagged count: ${countErr.message}`);
    }
    baselineFlaggedCount = existingFlaggedCount ?? 0;

    runTag = `W09-${Date.now().toString(36).slice(-5)}`;
    const todayIst = getTodayIst();

    adminEmail = `e2e.web09.admin.${runTag.toLowerCase()}@example.com`;
    treasurerEmail = `e2e.web09.treasurer.${runTag.toLowerCase()}@example.com`;
    adminUserId = await createConfirmedGoogleUser(adminEmail, 'E2E Web09 Admin');
    treasurerUserId = await createConfirmedGoogleUser(treasurerEmail, 'Suresh Web09 Treasurer');

    const { error: promoteAdminErr } = await adminClient
      .from('users')
      .update({ role: 'admin', full_name: 'E2E Web09 Admin' })
      .eq('id', adminUserId);
    if (promoteAdminErr) {
      throw new Error(`Failed promoting E2E admin: ${promoteAdminErr.message}`);
    }

    const { error: promoteTreasurerErr } = await adminClient
      .from('users')
      .update({ role: 'treasurer', full_name: 'Suresh Web09 Treasurer' })
      .eq('id', treasurerUserId);
    if (promoteTreasurerErr) {
      throw new Error(`Failed promoting E2E treasurer: ${promoteTreasurerErr.message}`);
    }

    const { data: categories, error: catErr } = await adminClient
      .from('categories')
      .select('id, slug, kind')
      .in('slug', ['water_tanker', 'repairs_plumbing'])
      .returns<Array<{ id: string; slug: string; kind: string }>>();
    if (catErr || !categories || categories.length === 0) {
      throw new Error(`Failed loading debit categories: ${catErr?.message ?? 'missing'}`);
    }
    const debitCategoryId = categories[0]!.id;

    // Upload a real JPEG receipt owned by the treasurer.
    const treasurerSession = await mintGoTrueSession(treasurerEmail, treasurerUserId);
    const treasurerCallerClient = createClient(apiUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { Authorization: `Bearer ${treasurerSession.accessToken}` } },
    });

    const receiptPath = `${treasurerUserId}/${crypto.randomUUID()}.jpg`;
    const { error: uploadErr } = await treasurerCallerClient.storage
      .from('receipts')
      .upload(receiptPath, TINY_VALID_JPEG_BYTES, {
        contentType: 'image/jpeg',
        upsert: false,
      });
    if (uploadErr) {
      throw new Error(`Failed uploading E2E receipt JPEG: ${uploadErr.message}`);
    }
    uploadedReceiptPaths.push(receiptPath);

    // 1. Active debit transaction WITH receipt.
    receiptTxId = crypto.randomUUID();
    const { error: receiptTxErr } = await adminClient.from('transactions').insert({
      id: receiptTxId,
      client_request_id: crypto.randomUUID(),
      type: 'debit',
      transfer_direction: null,
      payment_mode: 'cash',
      amount_paise: 175_000,
      category_id: debitCategoryId,
      description: `${runTag} Tanker invoice with receipt`,
      transaction_date: todayIst,
      receipt_storage_path: receiptPath,
      created_by: treasurerUserId,
      updated_by: treasurerUserId,
    });
    if (receiptTxErr) {
      throw new Error(`Failed inserting receipt tx: ${receiptTxErr.message}`);
    }
    createdTransactionIds.push(receiptTxId);

    // 2. Older flagged debit transaction (flagged 2 hours ago).
    olderFlaggedTxId = crypto.randomUUID();
    const olderFlaggedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const { error: olderFlagErr } = await adminClient.from('transactions').insert({
      id: olderFlaggedTxId,
      client_request_id: crypto.randomUUID(),
      type: 'debit',
      transfer_direction: null,
      payment_mode: 'upi_bank',
      amount_paise: 62_500,
      category_id: debitCategoryId,
      description: `${runTag} Older flagged pump repair`,
      transaction_date: todayIst,
      receipt_storage_path: null,
      is_flagged: true,
      flag_note: 'Older flag: confirm pump vendor quote',
      flagged_by: treasurerUserId,
      flagged_at: olderFlaggedAt,
      created_by: treasurerUserId,
      updated_by: treasurerUserId,
    });
    if (olderFlagErr) {
      throw new Error(`Failed inserting older flagged tx: ${olderFlagErr.message}`);
    }
    createdTransactionIds.push(olderFlaggedTxId);

    // 3. Newer flagged debit transaction (flagged 1 minute ago -> must appear first in Flagged Queue).
    newerFlaggedTxId = crypto.randomUUID();
    const newerFlaggedAt = new Date(Date.now() - 60 * 1000).toISOString();
    const { error: newerFlagErr } = await adminClient.from('transactions').insert({
      id: newerFlaggedTxId,
      client_request_id: crypto.randomUUID(),
      type: 'debit',
      transfer_direction: null,
      payment_mode: 'cash',
      amount_paise: 88_000,
      category_id: debitCategoryId,
      description: `${runTag} Newer flagged generator fuel`,
      transaction_date: todayIst,
      receipt_storage_path: null,
      is_flagged: true,
      flag_note: 'Newer flag: verify diesel bill slip',
      flagged_by: treasurerUserId,
      flagged_at: newerFlaggedAt,
      created_by: treasurerUserId,
      updated_by: treasurerUserId,
    });
    if (newerFlagErr) {
      throw new Error(`Failed inserting newer flagged tx: ${newerFlagErr.message}`);
    }
    createdTransactionIds.push(newerFlaggedTxId);

    // 4. Soft-deleted debit transaction (visible ONLY when Admin enables include_deleted).
    deletedTxId = crypto.randomUUID();
    const { error: deletedTxErr } = await adminClient.from('transactions').insert({
      id: deletedTxId,
      client_request_id: crypto.randomUUID(),
      type: 'debit',
      transfer_direction: null,
      payment_mode: 'cash',
      amount_paise: 54_000,
      category_id: debitCategoryId,
      description: `${runTag} Soft-deleted duplicate bill`,
      transaction_date: todayIst,
      receipt_storage_path: null,
      deleted_at: new Date().toISOString(),
      deleted_by: adminUserId,
      delete_reason: 'WEB-09 E2E duplicate entry soft-deleted',
      created_by: treasurerUserId,
      updated_by: treasurerUserId,
    });
    if (deletedTxErr) {
      throw new Error(`Failed inserting soft-deleted tx: ${deletedTxErr.message}`);
    }
    createdTransactionIds.push(deletedTxId);
  });

  test.afterAll(async () => {
    if (!adminClient) {
      return;
    }

    if (createdTransactionIds.length > 0) {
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

  test('navigates via AdminShell with live Flagged Queue badge, filters including soft-deleted, enforces lazy 300s signed URL, verifies flagged_at DESC ordering, and dismisses flags live', async ({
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
      await page.goto('/admin');

      // 1. Live Flagged Queue sidebar badge on AdminShell Ledger nav link.
      const expectedInitialBadge = baselineFlaggedCount + 2;
      const sidebarBadge = page.getByTestId('flagged-queue-badge');
      await expect(sidebarBadge).toBeVisible();
      await expect(sidebarBadge).toContainText(String(expectedInitialBadge));

      await page.getByTestId('admin-nav-ledger').click();
      await page.waitForURL('**/admin/ledger');
      await expect(
        page.getByRole('heading', { name: /Admin Ledger & Flagged Queue/i }),
      ).toBeVisible();

      // Zero signed-URL requests on initial load!
      expect(signedUrlRequests).toHaveLength(0);

      // 2. Filter by search + type; soft-deleted row is hidden by default.
      await page.getByTestId('admin-filter-search').fill(runTag);
      await page.getByTestId('admin-filter-type').selectOption('debit');
      await page.getByTestId('admin-filter-apply-button').click();

      await expect(page.getByTestId(`admin-ledger-row-${receiptTxId}`)).toBeVisible();
      await expect(page.getByTestId(`admin-ledger-row-${newerFlaggedTxId}`)).toBeVisible();
      await expect(page.getByTestId(`admin-ledger-row-${deletedTxId}`)).toHaveCount(0);

      // Toggle include_deleted -> soft-deleted row & delete_reason appear.
      await page.getByTestId('admin-filter-include-deleted').check();
      await page.getByTestId('admin-filter-apply-button').click();

      const deletedRow = page.getByTestId(`admin-ledger-row-${deletedTxId}`);
      await expect(deletedRow).toBeVisible();
      await expect(deletedRow).toHaveAttribute('data-row-state', 'deleted');
      await expect(page.getByTestId(`admin-delete-reason-${deletedTxId}`)).toContainText(
        'WEB-09 E2E duplicate entry soft-deleted',
      );

      // Still zero signed-URL requests after filtering!
      expect(signedUrlRequests).toHaveLength(0);

      // 3. Open Transaction Detail Drawer for receiptTxId -> zero eager signed URLs, then 1 on click.
      await page.getByTestId(`admin-view-details-${receiptTxId}`).click();
      const drawer = page.getByTestId('admin-transaction-detail-drawer');
      await expect(drawer).toBeVisible();
      await expect(drawer.getByTestId('drawer-recorded-by')).toHaveText('Suresh Web09 Treasurer');
      expect(await drawer.innerText()).not.toContain(treasurerEmail);

      // Still 0 signed-URL requests when drawer opens!
      expect(signedUrlRequests).toHaveLength(0);

      const signResponsePromise = page.waitForResponse(
        (res) =>
          res.url().includes('/storage/v1/object/sign/receipts/') &&
          res.request().method() === 'POST',
      );
      await drawer.getByTestId('admin-view-receipt-button').click();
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

      // 4. Switch to Flagged Queue tab & verify `flagged_at DESC` ordering.
      await page.getByTestId('tab-flagged-queue').click();
      await expect(page.getByTestId('panel-flagged-queue')).toBeVisible();

      const orderedIds = await page
        .locator('[data-testid="flagged-queue-table"] tbody tr[data-flagged-tx-id]')
        .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-flagged-tx-id')));

      const newerIndex = orderedIds.indexOf(newerFlaggedTxId);
      const olderIndex = orderedIds.indexOf(olderFlaggedTxId);
      expect(newerIndex).toBeGreaterThanOrEqual(0);
      expect(olderIndex).toBeGreaterThanOrEqual(0);
      expect(newerIndex).toBeLessThan(olderIndex);

      // 5. 1-Click Dismiss Flag on newerFlaggedTxId -> clears from queue & decrements sidebar badge.
      await page.getByTestId(`flagged-dismiss-button-${newerFlaggedTxId}`).click();
      const dismissDialog = page.getByTestId('dismiss-flag-dialog');
      await expect(dismissDialog).toBeVisible();

      // Mandatory reason check.
      await dismissDialog.getByTestId('dismiss-flag-confirm-button').click();
      await expect(dismissDialog.getByTestId('dismiss-flag-validation-error')).toContainText(
        /mandatory audit reason/i,
      );

      await dismissDialog
        .getByTestId('dismiss-flag-reason-input')
        .fill('WEB-09 E2E verified diesel bill slip');
      await dismissDialog.getByTestId('dismiss-flag-confirm-button').click();

      await expect(dismissDialog).toBeHidden();
      await expect(page.getByTestId('admin-ledger-success')).toBeVisible();
      await expect(page.getByTestId(`flagged-queue-row-${newerFlaggedTxId}`)).toHaveCount(0);
      await expect(sidebarBadge).toContainText(String(baselineFlaggedCount + 1));

      // 6. Dismiss the second seeded flag (olderFlaggedTxId) -> badge returns to baseline (or disappears if 0).
      await page.getByTestId(`flagged-dismiss-button-${olderFlaggedTxId}`).click();
      await expect(dismissDialog).toBeVisible();
      await dismissDialog
        .getByTestId('dismiss-flag-reason-input')
        .fill('WEB-09 E2E verified pump vendor quote');
      await dismissDialog.getByTestId('dismiss-flag-confirm-button').click();

      await expect(dismissDialog).toBeHidden();
      await expect(page.getByTestId(`flagged-queue-row-${olderFlaggedTxId}`)).toHaveCount(0);

      if (baselineFlaggedCount === 0) {
        await expect(sidebarBadge).toHaveCount(0);
      } else {
        await expect(sidebarBadge).toContainText(String(baselineFlaggedCount));
      }
    } finally {
      await context.close();
    }
  });
});
