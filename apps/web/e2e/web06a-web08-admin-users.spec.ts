import { type Browser, type BrowserContext, expect, test } from '@playwright/test';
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

test.describe('WEB-06a + WEB-08 Admin Shell, Live Pending Badge & /admin/users Governance', () => {
  const createdUserIds: string[] = [];

  let apiUrl = '';
  let anonKey = '';
  let adminClient: SupabaseClient;
  let adminCallerClient: SupabaseClient;

  let adminEmail = '';
  let adminUserId = '';
  let memberEmail = '';
  let memberUserId = '';
  let treasurerEmail = '';
  let treasurerUserId = '';
  let revokedEmail = '';
  let revokedUserId = '';

  let flat101Id = '';
  let flat202Id = '';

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

  async function cleanupUsersByIds(userIds: readonly string[]): Promise<void> {
    if (!adminClient || userIds.length === 0) {
      return;
    }
    const idFilter = userIds.join(',');
    await adminClient
      .from('audit_logs')
      .delete()
      .or(`actor_id.in.(${idFilter}),entity_id.in.(${idFilter})`);
    await adminClient
      .from('users')
      .delete()
      .in('id', [...userIds]);

    for (const userId of userIds) {
      await adminClient.auth.admin.deleteUser(userId);
    }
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

    const { data: existingAdmins, error: adminCheckErr } = await adminClient
      .from('users')
      .select('id')
      .eq('role', 'admin');
    if (adminCheckErr) {
      throw new Error(`Failed checking existing admins: ${adminCheckErr.message}`);
    }
    if ((existingAdmins?.length ?? 0) > 0) {
      throw new Error(
        'E2E suite requires a clean database without pre-existing admin users (`supabase db reset`).',
      );
    }

    const { data: bootstrapRow, error: bootstrapErr } = await adminClient
      .from('internal_bootstrap_config')
      .select('initial_admin_email')
      .eq('id', 1)
      .single<{ initial_admin_email: string }>();
    if (bootstrapErr || !bootstrapRow) {
      throw new Error(
        `Failed reading internal_bootstrap_config: ${bootstrapErr?.message ?? 'missing'}`,
      );
    }

    const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    adminEmail = bootstrapRow.initial_admin_email;
    memberEmail = `web08.member.${runId}@example.com`;
    treasurerEmail = `web08.treasurer.${runId}@example.com`;
    revokedEmail = `web08.revoked.${runId}@example.com`;

    adminUserId = await createConfirmedGoogleUser(adminEmail, 'WEB08 Sole Admin');
    memberUserId = await createConfirmedGoogleUser(memberEmail, 'Existing Member');
    treasurerUserId = await createConfirmedGoogleUser(treasurerEmail, 'Active Treasurer');
    revokedUserId = await createConfirmedGoogleUser(revokedEmail, 'Previously Revoked');

    const adminSession = await mintGoTrueSession(adminEmail, adminUserId);
    adminCallerClient = createClient(apiUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { Authorization: `Bearer ${adminSession.accessToken}` } },
    });

    const { data: flatRows, error: flatErr } = await adminCallerClient
      .from('flats')
      .select('id, flat_number')
      .in('flat_number', ['101', '103', '104', '202']);
    if (flatErr || !flatRows || flatRows.length < 4) {
      throw new Error(`Failed reading seeded flats: ${flatErr?.message ?? 'missing flats'}`);
    }

    flat101Id = flatRows.find((f) => f.flat_number === '101')?.id ?? '';
    flat202Id = flatRows.find((f) => f.flat_number === '202')?.id ?? '';
    const flat103Id = flatRows.find((f) => f.flat_number === '103')?.id ?? null;
    const flat104Id = flatRows.find((f) => f.flat_number === '104')?.id ?? null;

    if (!flat101Id || !flat202Id) {
      throw new Error('Missing seeded flat 101 or 202 IDs.');
    }

    const initialSetup: Array<{
      id: string;
      role: 'member' | 'treasurer' | 'revoked';
      flatId: string | null;
    }> = [
      { id: memberUserId, role: 'member', flatId: flat103Id },
      { id: treasurerUserId, role: 'treasurer', flatId: flat104Id },
      { id: revokedUserId, role: 'revoked', flatId: null },
    ];

    for (const item of initialSetup) {
      const { error } = await adminCallerClient.rpc('admin_manage_user', {
        p_target_user_id: item.id,
        p_role: item.role,
        p_flat_id: item.flatId,
        p_reason: 'WEB-08 E2E fixture setup',
      });
      if (error) {
        throw new Error(`Failed setting fixture role ${item.role}: ${error.message}`);
      }
    }
  });

  test.afterAll(async () => {
    await cleanupUsersByIds(createdUserIds);
  });

  test('1. enforces role guards on /admin/users and renders non-404 roadmap indicators', async ({
    browser,
    page,
  }) => {
    const anonRes = await page.goto('/admin/users');
    expect(new URL(page.url()).pathname).toBe('/login');
    expect(anonRes?.headers()['cache-control'] ?? '').toContain('no-store');

    const guardPendingEmail = `web08.guard.pending.${Date.now()}@example.com`;
    const guardPendingId = await createConfirmedGoogleUser(guardPendingEmail, 'Guard Pending');

    try {
      const blockedRoles: Array<{ email: string; userId: string; expectedPath: string }> = [
        { email: guardPendingEmail, userId: guardPendingId, expectedPath: '/pending' },
        { email: revokedEmail, userId: revokedUserId, expectedPath: '/revoked' },
        { email: memberEmail, userId: memberUserId, expectedPath: '/m' },
        { email: treasurerEmail, userId: treasurerUserId, expectedPath: '/m' },
      ];

      for (const entry of blockedRoles) {
        const ctx = await createAuthenticatedContext(browser, entry.email, entry.userId);
        const userPage = await ctx.newPage();
        try {
          await userPage.goto('/admin/users');
          expect(new URL(userPage.url()).pathname).toBe(entry.expectedPath);
        } finally {
          await ctx.close();
        }
      }
    } finally {
      await cleanupUsersByIds([guardPendingId]);
    }

    const adminCtx = await createAuthenticatedContext(browser, adminEmail, adminUserId);
    const adminPage = await adminCtx.newPage();
    try {
      const res = await adminPage.goto('/admin/users');
      expect(new URL(adminPage.url()).pathname).toBe('/admin/users');
      expect(res?.headers()['cache-control'] ?? '').toContain('no-store');
      await expect(
        adminPage.getByRole('heading', { name: 'Users & Access Control' }),
      ).toBeVisible();

      const sidebar = adminPage.locator('aside');
      await expect(sidebar.getByRole('link', { name: 'Overview' })).toBeVisible();
      await expect(sidebar.getByRole('link', { name: 'Maintenance' })).toBeVisible();
      await expect(sidebar.getByRole('link', { name: /Users & Access/i })).toBeVisible();
      await expect(sidebar.getByRole('link', { name: 'Settings' })).toBeVisible();
      await expect(sidebar.getByRole('link', { name: 'Flats' })).toBeVisible();
      await expect(sidebar.getByRole('link', { name: 'Categories' })).toBeVisible();
      await expect(sidebar.getByRole('link', { name: 'App Release' })).toBeVisible();
      await expect(sidebar.getByRole('link', { name: 'Member View' })).toBeVisible();

      for (const moduleName of ['Ledger', 'Audit Log', 'AI Inspector']) {
        await expect(sidebar.getByText(moduleName, { exact: true })).toBeVisible();
        await expect(sidebar.getByRole('link', { name: moduleName })).toHaveCount(0);
      }
    } finally {
      await adminCtx.close();
    }
  });

  test('2 & 3. shows live Pending badge (1 -> 0) and completes end-to-end onboarding & approval', async ({
    browser,
  }) => {
    const onboardingEmail = `web08.onboard.${Date.now()}@example.com`;
    const onboardingUserId = await createConfirmedGoogleUser(onboardingEmail, 'Pending Resident');

    const pendingCtx = await createAuthenticatedContext(browser, onboardingEmail, onboardingUserId);
    const pendingPage = await pendingCtx.newPage();

    const adminCtx = await createAuthenticatedContext(browser, adminEmail, adminUserId);
    const adminPage = await adminCtx.newPage();

    try {
      // Pending user submits access request on /pending
      await pendingPage.goto('/pending');
      await pendingPage.getByLabel(/Your full name/i).fill('Priya Sharma');
      await pendingPage.getByLabel(/Flat number/i).fill('101');
      await pendingPage.getByRole('button', { name: 'Submit Access Request' }).click();
      await expect(pendingPage.getByRole('status')).toContainText(/Access request saved/i);

      // Admin sees live Pending Requests badge = 1 on /admin Overview and navigates to /admin/users
      await adminPage.goto('/admin');
      await expect(adminPage.getByTestId('overview-pending-count')).toHaveText('1');
      const badge = adminPage.getByTestId('pending-requests-badge');
      await expect(badge).toContainText('1');
      await expect(badge).toContainText('Pending Requests: 1');
      await expect(adminPage.getByRole('link', { name: 'Member Portal' })).toBeVisible();

      await adminPage.getByRole('link', { name: /Users & Access/i }).click();
      await adminPage.waitForURL((url) => url.pathname === '/admin/users');

      const pendingRow = adminPage.getByTestId(`pending-user-row-${onboardingEmail}`);
      await expect(pendingRow).toBeVisible();
      await expect(pendingRow).toContainText('Priya Sharma');
      await expect(pendingRow).toContainText('101');
      await expect(pendingRow).toContainText('IST');

      // Open Approve native <dialog>
      await pendingRow.getByRole('button', { name: 'Approve' }).click();
      const approveDialog = adminPage.locator('dialog[open]');
      await expect(approveDialog).toBeVisible();
      await expect(approveDialog.getByRole('heading', { level: 1 })).toHaveText(
        'Approve Access Request',
      );
      await expect(approveDialog.getByLabel(/Display full name/i)).toHaveValue('Priya Sharma');

      // Role selector omits revoked and pending; Flat dropdown has Unassigned + 20 flats
      const roleSelect = approveDialog.getByRole('combobox', { name: /Role/i });
      const roleOptions = await roleSelect.locator('option').allTextContents();
      expect(roleOptions).toEqual(['Member', 'Treasurer', 'Admin']);
      const flatOptionCount = await approveDialog
        .getByRole('combobox', { name: /Assigned flat/i })
        .locator('option')
        .count();
      expect(flatOptionCount).toBe(21);

      // Submitting without reason triggers accessible validation inside dialog
      await approveDialog.getByRole('button', { name: 'Confirm Approval' }).click();
      const reasonInput = approveDialog.getByLabel(/Audit reason/i);
      await expect(reasonInput).toHaveAttribute('aria-invalid', 'true');
      await expect(reasonInput).toBeFocused();

      // Assign member + Flat 101 + reason and submit
      await roleSelect.selectOption('member');
      await approveDialog.getByRole('combobox', { name: /Assigned flat/i }).selectOption(flat101Id);
      await reasonInput.fill('Verified flat 101 ownership');
      await approveDialog.getByRole('button', { name: 'Confirm Approval' }).click();

      await expect(approveDialog).toHaveCount(0);
      await expect(adminPage.getByTestId('pending-requests-badge')).toContainText(
        'Pending Requests: 0',
      );
      await expect(adminPage.getByTestId('pending-section-count')).toHaveText('0 pending');

      const activeRow = adminPage.getByTestId(`active-user-row-${onboardingEmail}`);
      await expect(activeRow).toBeVisible();
      await expect(activeRow).toContainText('Priya Sharma');
      await expect(activeRow).toContainText('member');
      await expect(activeRow).toContainText('Flat 101');

      // Pending user browser context navigates / refreshes and enters /m
      await pendingPage.reload();
      await pendingPage.waitForURL((url) => url.pathname === '/m');
      await expect(pendingPage.getByText(`Signed in as: ${onboardingEmail}`)).toBeVisible();
      await expect(pendingPage.getByText('Priya Sharma')).toBeVisible();
      await expect(pendingPage.getByRole('heading', { name: 'Live Balances' })).toBeVisible();
    } finally {
      await pendingCtx.close();
      await adminCtx.close();
      await cleanupUsersByIds([onboardingUserId]);
    }
  });

  test('4. edits active user role & flat and records audit_logs entry', async ({ browser }) => {
    const adminCtx = await createAuthenticatedContext(browser, adminEmail, adminUserId);
    const adminPage = await adminCtx.newPage();

    try {
      await adminPage.goto('/admin/users');
      const targetRow = adminPage.getByTestId(`active-user-row-${memberEmail}`);
      await targetRow.getByRole('button', { name: 'Edit Role / Flat' }).click();

      const editDialog = adminPage.locator('dialog[open]');
      await expect(editDialog).toBeVisible();
      await expect(editDialog.getByRole('heading', { level: 1 })).toHaveText(
        'Edit User Role & Flat',
      );

      const roleSelect = editDialog.getByRole('combobox', { name: /Role/i });
      const roleOptionValues = await roleSelect
        .locator('option')
        .evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value));
      expect(roleOptionValues).toEqual(['member', 'treasurer', 'admin']);
      expect(roleOptionValues).not.toContain('revoked');
      expect(roleOptionValues).not.toContain('pending');

      await roleSelect.selectOption('treasurer');
      await editDialog.getByRole('combobox', { name: /Assigned flat/i }).selectOption(flat202Id);
      await editDialog
        .getByLabel(/Audit reason/i)
        .fill('Appointed treasurer for Flat 202 during AGM');
      await editDialog.getByRole('button', { name: 'Save Changes' }).click();

      await expect(editDialog).toHaveCount(0);
      await expect(targetRow).toContainText('treasurer');
      await expect(targetRow).toContainText('Flat 202');

      const { data: auditRows, error: auditErr } = await adminClient
        .from('audit_logs')
        .select('action, reason, before_json, after_json')
        .eq('entity_type', 'user')
        .eq('entity_id', memberUserId)
        .order('created_at', { ascending: false })
        .limit(1);

      expect(auditErr).toBeNull();
      expect(auditRows).toHaveLength(1);
      expect(auditRows?.[0]?.action).toBe('role_change');
      expect(auditRows?.[0]?.reason).toBe('Appointed treasurer for Flat 202 during AGM');
      expect((auditRows?.[0]?.before_json as Record<string, unknown>)?.role).toBe('member');
      expect((auditRows?.[0]?.after_json as Record<string, unknown>)?.role).toBe('treasurer');
      expect((auditRows?.[0]?.after_json as Record<string, unknown>)?.flat_id).toBe(flat202Id);
    } finally {
      await adminCtx.close();
    }
  });

  test('5. blocks revoking the sole remaining Admin with 409 LAST_ADMIN_PROTECTED', async ({
    browser,
  }) => {
    const adminCtx = await createAuthenticatedContext(browser, adminEmail, adminUserId);
    const adminPage = await adminCtx.newPage();

    try {
      await adminPage.goto('/admin/users');
      const soleAdminRow = adminPage.getByTestId(`active-user-row-${adminEmail}`);
      await soleAdminRow.getByRole('button', { name: 'Revoke Access' }).click();

      const revokeDialog = adminPage.locator('dialog[open]');
      await expect(revokeDialog).toBeVisible();
      await expect(revokeDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
      await expect(revokeDialog).toContainText(/immediately invalidates all active web/i);

      await revokeDialog.getByLabel(/Revocation reason/i).fill('Self-revoke attempt by sole admin');

      const revokeResponsePromise = adminPage.waitForResponse(
        (res) => res.url().includes('/api/admin/revoke-user') && res.request().method() === 'POST',
      );
      await revokeDialog.getByRole('button', { name: 'Confirm Revocation' }).click();
      const revokeResponse = await revokeResponsePromise;
      expect(revokeResponse.status()).toBe(409);

      await expect(revokeDialog).toBeVisible();
      await expect(revokeDialog.getByRole('alert')).toContainText(/last remaining Admin/i);

      await adminPage.keyboard.press('Escape');
      await expect(revokeDialog).toHaveCount(0);
      await expect(soleAdminRow).toBeVisible();
      await expect(soleAdminRow).toContainText('admin');
    } finally {
      await adminCtx.close();
    }
  });

  test('6 & 7. atomically revokes active treasurer (ejecting second context to /login) and re-activates cleanly', async ({
    browser,
  }) => {
    const adminCtx = await createAuthenticatedContext(browser, adminEmail, adminUserId);
    const adminPage = await adminCtx.newPage();

    const targetCtx = await createAuthenticatedContext(browser, treasurerEmail, treasurerUserId);
    const targetPage = await targetCtx.newPage();

    try {
      // Second context holds an active authenticated session on /m
      await targetPage.goto('/m');
      await expect(targetPage.getByText(`Signed in as: ${treasurerEmail}`)).toBeVisible();

      // Admin revokes treasurer via Atomic Revocation Modal
      await adminPage.goto('/admin/users');
      const activeTargetRow = adminPage.getByTestId(`active-user-row-${treasurerEmail}`);
      await activeTargetRow.getByRole('button', { name: 'Revoke Access' }).click();

      const revokeDialog = adminPage.locator('dialog[open]');
      await expect(revokeDialog).toBeVisible();
      await revokeDialog.getByLabel(/Revocation reason/i).fill('Vacated flat 104');

      const revokeResponsePromise = adminPage.waitForResponse(
        (res) => res.url().includes('/api/admin/revoke-user') && res.request().method() === 'POST',
      );
      await revokeDialog.getByRole('button', { name: 'Confirm Revocation' }).click();
      const revokeResponse = await revokeResponsePromise;
      expect(revokeResponse.status()).toBe(200);

      await expect(revokeDialog).toHaveCount(0);
      await expect(adminPage.getByTestId(`active-user-row-${treasurerEmail}`)).toHaveCount(0);

      const revokedRow = adminPage.getByTestId(`revoked-user-row-${treasurerEmail}`);
      await expect(revokedRow).toBeVisible();
      await expect(revokedRow).toContainText('IST');

      // Second context with target user's session is immediately ejected to /login
      await targetPage.reload();
      await targetPage.waitForURL((url) => url.pathname === '/login');
      expect(new URL(targetPage.url()).pathname).toBe('/login');

      // Admin re-activates the revoked user as member
      await revokedRow.getByRole('button', { name: 'Re-Activate' }).click();
      const reactivateDialog = adminPage.locator('dialog[open]');
      await expect(reactivateDialog).toBeVisible();
      await expect(reactivateDialog.getByRole('heading', { level: 1 })).toHaveText(
        'Re-Activate Revoked User',
      );

      await reactivateDialog.getByRole('combobox', { name: /Role/i }).selectOption('member');
      await reactivateDialog.getByLabel(/Audit reason/i).fill('Re-activated as resident member');
      await reactivateDialog.getByRole('button', { name: 'Confirm Re-Activation' }).click();

      await expect(reactivateDialog).toHaveCount(0);
      await expect(adminPage.getByTestId(`revoked-user-row-${treasurerEmail}`)).toHaveCount(0);
      const reactivatedRow = adminPage.getByTestId(`active-user-row-${treasurerEmail}`);
      await expect(reactivatedRow).toBeVisible();
      await expect(reactivatedRow).toContainText('member');

      const { data: dbRow } = await adminClient
        .from('users')
        .select('role, revoked_at')
        .eq('id', treasurerUserId)
        .single<{ role: string; revoked_at: string | null }>();
      expect(dbRow).toEqual({ role: 'member', revoked_at: null });

      // Fresh login for re-activated user enters /m
      const freshCtx = await createAuthenticatedContext(browser, treasurerEmail, treasurerUserId);
      const freshPage = await freshCtx.newPage();
      try {
        await freshPage.goto('/m');
        expect(new URL(freshPage.url()).pathname).toBe('/m');
        await expect(freshPage.getByText(`Signed in as: ${treasurerEmail}`)).toBeVisible();
      } finally {
        await freshCtx.close();
      }
    } finally {
      await targetCtx.close();
      await adminCtx.close();
    }
  });

  test('8. passes 320px/1280px responsive checks, native dialog Escape, reject-pending, and focus live badge refresh', async ({
    browser,
  }) => {
    const adminCtx = await createAuthenticatedContext(browser, adminEmail, adminUserId);
    const adminPage = await adminCtx.newPage();

    try {
      // 1280px desktop overflow check
      await adminPage.setViewportSize({ width: 1280, height: 800 });
      await adminPage.goto('/admin');
      expect(
        await adminPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
      ).toBe(false);

      await adminPage.goto('/admin/users');
      expect(
        await adminPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
      ).toBe(false);
      await expect(adminPage.getByTestId('pending-requests-badge')).toContainText(
        'Pending Requests: 0',
      );

      // Window focus triggers live pending badge refresh (0 -> 1 when a new pending user signs up)
      const dynamicPendingEmail = `web08.focus.${Date.now()}@example.com`;
      const dynamicPendingId = await createConfirmedGoogleUser(
        dynamicPendingEmail,
        'Focus Refresh User',
      );

      try {
        await adminPage.evaluate(() => {
          window.dispatchEvent(new Event('focus'));
        });
        await expect(adminPage.getByTestId('pending-requests-badge')).toContainText(
          'Pending Requests: 1',
        );

        // Reject & Revoke pending user via Atomic Revocation Modal drops badge back to 0
        const dynamicPendingRow = adminPage.getByTestId(`pending-user-row-${dynamicPendingEmail}`);
        await expect(dynamicPendingRow).toBeVisible();
        await dynamicPendingRow.getByRole('button', { name: 'Reject & Revoke' }).click();
        const rejectDialog = adminPage.locator('dialog[open]');
        await expect(rejectDialog).toBeVisible();
        await expect(rejectDialog.getByRole('heading', { level: 1 })).toHaveText(
          'Reject & Revoke Access Request',
        );
        await rejectDialog.getByLabel(/Revocation reason/i).fill('Unknown visitor email');
        const rejectResPromise = adminPage.waitForResponse(
          (res) =>
            res.url().includes('/api/admin/revoke-user') && res.request().method() === 'POST',
        );
        await rejectDialog.getByRole('button', { name: 'Confirm Reject & Revoke' }).click();
        expect((await rejectResPromise).status()).toBe(200);
        await expect(rejectDialog).toHaveCount(0);
        await expect(adminPage.getByTestId('pending-requests-badge')).toContainText(
          'Pending Requests: 0',
        );
        await expect(
          adminPage.getByTestId(`revoked-user-row-${dynamicPendingEmail}`),
        ).toBeVisible();
      } finally {
        await cleanupUsersByIds([dynamicPendingId]);
      }

      // 320px mobile overflow check + mobile drawer + native dialog Escape close
      await adminPage.setViewportSize({ width: 320, height: 640 });
      await adminPage.goto('/admin/users');
      expect(
        await adminPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
      ).toBe(false);

      const menuBtn = adminPage.getByRole('button', { name: 'Menu' });
      await expect(menuBtn).toBeVisible();
      await menuBtn.click();
      await expect(adminPage.getByRole('button', { name: 'Close navigation menu' })).toBeVisible();
      await adminPage.keyboard.press('Escape');
      await expect(menuBtn).toBeFocused();

      const editTrigger = adminPage
        .getByTestId(`active-user-row-${memberEmail}`)
        .getByRole('button', { name: 'Edit Role / Flat' });
      await editTrigger.click();

      const dialog = adminPage.locator('dialog[open]');
      await expect(dialog).toBeVisible();
      expect(
        await adminPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
      ).toBe(false);

      await adminPage.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(editTrigger).toBeFocused();
    } finally {
      await adminCtx.close();
    }
  });
});
