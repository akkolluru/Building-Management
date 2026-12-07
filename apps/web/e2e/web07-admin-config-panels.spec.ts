import { type Browser, type BrowserContext, expect, test } from '@playwright/test';
import { APK_RELEASES_URL_PREFIX, type AppReleaseConfigRow, type FlatRow } from '@repo/shared';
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

test.describe('WEB-07 Admin Config Panels (/admin/config/flats, /categories, /release)', () => {
  const createdUserIds: string[] = [];
  const createdCategorySlugs: string[] = [];

  let apiUrl = '';
  let anonKey = '';
  let adminClient: SupabaseClient;
  let adminEmail = '';
  let adminUserId = '';
  let originalFlat: FlatRow | null = null;
  let originalRelease: AppReleaseConfigRow | null = null;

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

    const [{ data: flatRow, error: flatError }, { data: releaseRow, error: releaseError }] =
      await Promise.all([
        adminClient
          .from('flats')
          .select('*')
          .order('sort_order', { ascending: true })
          .limit(1)
          .single<FlatRow>(),
        adminClient
          .from('app_release_config')
          .select('*')
          .eq('id', 1)
          .single<AppReleaseConfigRow>(),
      ]);

    if (flatError || !flatRow) {
      throw new Error(`Failed snapshotting first flat: ${flatError?.message ?? 'missing'}`);
    }
    if (releaseError || !releaseRow) {
      throw new Error(
        `Failed snapshotting app_release_config: ${releaseError?.message ?? 'missing'}`,
      );
    }

    originalFlat = flatRow;
    originalRelease = releaseRow;

    const suffix = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    adminEmail = `e2e.web07.admin.${suffix}@example.com`;
    adminUserId = await createConfirmedGoogleUser(adminEmail, 'E2E Web07 Admin');

    const { error: promoteError } = await adminClient
      .from('users')
      .update({ role: 'admin', full_name: 'E2E Web07 Admin' })
      .eq('id', adminUserId);

    if (promoteError) {
      throw new Error(`Failed promoting E2E admin: ${promoteError.message}`);
    }
  });

  test.afterAll(async () => {
    if (!adminClient) {
      return;
    }

    if (originalFlat) {
      await adminClient
        .from('flats')
        .update({
          resident_name: originalFlat.resident_name,
          is_vacant: originalFlat.is_vacant,
          fee_override_paise: originalFlat.fee_override_paise,
          sort_order: originalFlat.sort_order,
          updated_at: originalFlat.updated_at,
        })
        .eq('id', originalFlat.id);
    }

    if (createdCategorySlugs.length > 0) {
      await adminClient.from('categories').delete().in('slug', createdCategorySlugs);
    }

    if (originalRelease) {
      await adminClient
        .from('app_release_config')
        .update({
          latest_apk_version_code: originalRelease.latest_apk_version_code,
          latest_apk_version_name: originalRelease.latest_apk_version_name,
          latest_apk_url: originalRelease.latest_apk_url,
          latest_apk_sha256: originalRelease.latest_apk_sha256,
          release_notes: originalRelease.release_notes,
          updated_by: originalRelease.updated_by,
          updated_at: originalRelease.updated_at,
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

  test('manages flats overrides (set + null clear), categories (system lock + CRUD), and release config (guards + publish + notes edit)', async ({
    browser,
  }) => {
    if (!originalFlat || !originalRelease) {
      throw new Error('Snapshots not initialized');
    }

    const context = await createAuthenticatedContext(browser, adminEmail, adminUserId);
    const page = await context.newPage();

    try {
      // =====================================================================
      // 1. /admin/config/flats: set custom fee_override_paise, reload, clear to null, reload
      // =====================================================================
      await page.goto('/admin/config/flats');
      await expect(
        page.getByRole('heading', { name: /Flats Roster & Fee Overrides/i }),
      ).toBeVisible();
      await expect(page.getByTestId('flats-total-count')).toHaveText('20');

      const targetFlatNumber = originalFlat.flat_number;
      await page.getByTestId(`edit-flat-${targetFlatNumber}`).click();
      const flatDialog = page.getByTestId('edit-flat-dialog');
      await expect(flatDialog).toBeVisible();

      // Switch to Custom monthly fee and enter decimal INR
      await flatDialog.getByRole('radio', { name: /Custom monthly fee/i }).check();
      await flatDialog.getByRole('textbox', { name: /Custom Monthly Fee/i }).fill('3125.50');
      await flatDialog.getByLabel(/Reason for Change/i).fill('WEB-07 E2E set custom flat override');
      await flatDialog.getByTestId('flat-save-button').click();

      await expect(flatDialog).toBeHidden();
      await expect(page.getByTestId('flats-success-banner')).toBeVisible();
      await expect(page.getByTestId(`flat-fee-${targetFlatNumber}`)).toContainText(
        'Custom Override (₹3,125.50)',
      );

      // Reload and verify persistence
      await page.reload();
      await expect(page.getByTestId(`flat-fee-${targetFlatNumber}`)).toContainText(
        'Custom Override (₹3,125.50)',
      );

      // Explicitly clear fee_override_paise back to building default (null)
      await page.getByTestId(`edit-flat-${targetFlatNumber}`).click();
      await expect(flatDialog).toBeVisible();
      await flatDialog.getByRole('radio', { name: /Use building default/i }).check();
      await flatDialog
        .getByLabel(/Reason for Change/i)
        .fill('WEB-07 E2E clear custom override to null');
      await flatDialog.getByTestId('flat-save-button').click();

      await expect(flatDialog).toBeHidden();
      await expect(page.getByTestId(`flat-fee-${targetFlatNumber}`)).toContainText('Default (');

      // Reload and verify cleared override persisted as SQL NULL
      await page.reload();
      await expect(page.getByTestId(`flat-fee-${targetFlatNumber}`)).toContainText('Default (');

      const { data: reloadedFlat } = await adminClient
        .from('flats')
        .select('fee_override_paise')
        .eq('id', originalFlat.id)
        .single<{ fee_override_paise: number | null }>();
      expect(reloadedFlat?.fee_override_paise).toBeNull();

      // =====================================================================
      // 2. /admin/config/categories: system locks + create + deactivate + reactivate
      // =====================================================================
      await page.goto('/admin/config/categories');
      await expect(
        page.getByRole('heading', { name: /Income & Expense Categories/i }),
      ).toBeVisible();

      // Verify system category has system badge, locked deactivation, and locked slug/kind inputs
      await expect(page.getByTestId('category-system-badge-monthly_maintenance')).toHaveText(
        'System',
      );
      await expect(page.getByTestId('category-system-lock-monthly_maintenance')).toBeVisible();
      await expect(page.getByTestId('deactivate-category-monthly_maintenance')).toHaveCount(0);

      await page.getByTestId('edit-category-monthly_maintenance').click();
      const catDialog = page.getByTestId('category-editor-dialog');
      await expect(catDialog).toBeVisible();
      await expect(catDialog.getByLabel(/^Slug/i)).toBeDisabled();
      await expect(catDialog.getByRole('radio', { name: /Credit/i })).toBeDisabled();
      await expect(catDialog.getByRole('radio', { name: /Debit/i })).toBeDisabled();
      await catDialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(catDialog).toBeHidden();

      // Create custom category
      const customSlug = `e2e_cat_${Date.now()}`;
      createdCategorySlugs.push(customSlug);

      await page.getByTestId('create-category-button').click();
      await expect(catDialog).toBeVisible();
      await catDialog.getByLabel(/Display Name/i).fill('E2E Solar Maintenance');
      await catDialog.getByLabel(/^Slug/i).fill(customSlug);
      await catDialog.getByRole('radio', { name: /Debit/i }).check();
      await catDialog.getByLabel(/Reason for Change/i).fill('WEB-07 E2E create custom category');
      await catDialog.getByTestId('category-save-button').click();

      await expect(catDialog).toBeHidden();
      await expect(page.getByTestId(`category-row-${customSlug}`)).toBeVisible();
      await expect(page.getByTestId(`category-status-${customSlug}`)).toHaveText('Active');

      // Deactivate custom category
      await page.getByTestId(`deactivate-category-${customSlug}`).click();
      const toggleDialog = page.getByTestId('category-toggle-dialog');
      await expect(toggleDialog).toBeVisible();
      await toggleDialog.getByLabel(/Audit Reason/i).fill('WEB-07 E2E deactivate custom category');
      await toggleDialog.getByTestId('category-toggle-confirm-button').click();

      await expect(toggleDialog).toBeHidden();
      await expect(page.getByTestId(`category-status-${customSlug}`)).toHaveText('Inactive');

      // Reactivate custom category
      await page.getByTestId(`reactivate-category-${customSlug}`).click();
      await expect(toggleDialog).toBeVisible();
      await toggleDialog.getByLabel(/Audit Reason/i).fill('WEB-07 E2E reactivate custom category');
      await toggleDialog.getByTestId('category-toggle-confirm-button').click();

      await expect(toggleDialog).toBeHidden();
      await expect(page.getByTestId(`category-status-${customSlug}`)).toHaveText('Active');

      // =====================================================================
      // 3. /admin/config/release: client validation guards + publish + notes-only edit
      // =====================================================================
      await page.goto('/admin/config/release');
      await expect(
        page.getByRole('heading', { name: /Android APK Release Config/i }),
      ).toBeVisible();

      const currentVersionCode = originalRelease.latest_apk_version_code;
      const nextVersionCode = currentVersionCode + 1;

      const versionCodeInput = page.getByLabel(/Latest APK Version Code/i);
      const versionNameInput = page.getByLabel(/Latest APK Version Name/i);
      const apkUrlInput = page.getByLabel(/Latest APK Download URL/i);
      const sha256Input = page.getByLabel(/APK SHA-256 Checksum/i);
      const releaseNotesInput = page.getByLabel(/Release Notes/i);
      const reasonInput = page.getByLabel(/Reason for Change/i);

      // Trigger client-side guards: invalid URL prefix, non-64-hex SHA-256, non-monotonic version_code
      await versionCodeInput.fill(String(currentVersionCode));
      await apkUrlInput.fill('https://example.com/untrusted.apk');
      await sha256Input.fill('deadbeef');
      await reasonInput.fill('WEB-07 E2E invalid release check');
      await page.getByTestId('release-save-button').click();

      await expect(page.getByTestId('release-error-banner')).toBeVisible();
      await expect(versionCodeInput).toHaveAttribute('aria-invalid', 'true');
      await expect(apkUrlInput).toHaveAttribute('aria-invalid', 'true');
      await expect(sha256Input).toHaveAttribute('aria-invalid', 'true');

      // Publish a valid release update
      const validApkUrl = `${APK_RELEASES_URL_PREFIX}v9.9.${nextVersionCode}/app-release.apk`;
      const validSha256 = 'c'.repeat(64);
      const validVersionName = `9.9.${nextVersionCode}`;

      await versionCodeInput.fill(String(nextVersionCode));
      await versionNameInput.fill(validVersionName);
      await apkUrlInput.fill(validApkUrl);
      await sha256Input.fill(validSha256.toUpperCase()); // Verify uppercase normalization
      await releaseNotesInput.fill('WEB-07 E2E published release notes');
      await reasonInput.fill('WEB-07 E2E valid release publish');
      await page.getByTestId('release-save-button').click();

      await expect(page.getByTestId('release-success-banner')).toBeVisible();
      await expect(page.getByTestId('saved-version-code')).toHaveText(String(nextVersionCode));
      await expect(page.getByTestId('saved-version-name')).toHaveText(`v${validVersionName}`);
      await expect(page.getByTestId('saved-apk-sha256')).toHaveText(validSha256);

      // Reload and verify persistence
      await page.reload();
      await expect(page.getByTestId('saved-version-code')).toHaveText(String(nextVersionCode));
      await expect(page.getByTestId('saved-apk-url')).toHaveText(validApkUrl);
      await expect(page.getByTestId('saved-apk-sha256')).toHaveText(validSha256);

      // Release-notes-only edit keeping the same version_code
      await page.getByLabel(/Release Notes/i).fill('WEB-07 E2E updated notes only');
      await page.getByLabel(/Reason for Change/i).fill('WEB-07 E2E release notes only update');
      await page.getByTestId('release-save-button').click();

      await expect(page.getByTestId('release-success-banner')).toBeVisible();
      await expect(page.getByTestId('saved-version-code')).toHaveText(String(nextVersionCode));
      await expect(page.getByTestId('saved-release-notes')).toHaveText(
        'WEB-07 E2E updated notes only',
      );

      await page.reload();
      await expect(page.getByTestId('saved-release-notes')).toHaveText(
        'WEB-07 E2E updated notes only',
      );
    } finally {
      await context.close();
    }
  });
});
