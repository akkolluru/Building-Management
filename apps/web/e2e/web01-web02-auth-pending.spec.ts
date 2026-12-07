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

test.describe('WEB-01 + WEB-02 Auth Shell, Live Role Router & Enumeration-Safe /pending', () => {
  const createdUserIds: string[] = [];

  let apiUrl = '';
  let anonKey = '';
  let adminClient: SupabaseClient;
  let adminCallerClient: SupabaseClient;

  let adminEmail = '';
  let adminUserId = '';
  let pendingEmail = '';
  let pendingUserId = '';
  let pendingToApproveEmail = '';
  let pendingToApproveUserId = '';
  let memberEmail = '';
  let memberUserId = '';
  let treasurerEmail = '';
  let treasurerUserId = '';
  let revokedEmail = '';
  let revokedUserId = '';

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
    pendingEmail = `e2e.pending.${runId}@example.com`;
    pendingToApproveEmail = `e2e.approve.${runId}@example.com`;
    memberEmail = `e2e.member.${runId}@example.com`;
    treasurerEmail = `e2e.treasurer.${runId}@example.com`;
    revokedEmail = `e2e.revoked.${runId}@example.com`;

    adminUserId = await createConfirmedGoogleUser(adminEmail, 'E2E Building Admin');
    pendingUserId = await createConfirmedGoogleUser(pendingEmail, 'E2E Pending User');
    pendingToApproveUserId = await createConfirmedGoogleUser(
      pendingToApproveEmail,
      'E2E Approvable User',
    );
    memberUserId = await createConfirmedGoogleUser(memberEmail, 'E2E Flat Member');
    treasurerUserId = await createConfirmedGoogleUser(treasurerEmail, 'E2E Building Treasurer');
    revokedUserId = await createConfirmedGoogleUser(revokedEmail, 'E2E Revoked User');

    const adminSession = await mintGoTrueSession(adminEmail, adminUserId);
    adminCallerClient = createClient(apiUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { Authorization: `Bearer ${adminSession.accessToken}` } },
    });

    const { data: flatRows, error: flatErr } = await adminCallerClient
      .from('flats')
      .select('id, flat_number')
      .in('flat_number', ['101', '102']);
    if (flatErr || !flatRows || flatRows.length < 2) {
      throw new Error(`Failed reading seeded flats: ${flatErr?.message ?? 'missing flats'}`);
    }
    const flat101 = flatRows.find((f) => f.flat_number === '101')?.id ?? null;
    const flat102 = flatRows.find((f) => f.flat_number === '102')?.id ?? null;

    const promotions: Array<{
      id: string;
      role: 'member' | 'treasurer' | 'revoked';
      flatId: string | null;
    }> = [
      { id: memberUserId, role: 'member', flatId: flat101 },
      { id: treasurerUserId, role: 'treasurer', flatId: flat102 },
      { id: revokedUserId, role: 'revoked', flatId: null },
    ];

    for (const item of promotions) {
      const { error } = await adminCallerClient.rpc('admin_manage_user', {
        p_target_user_id: item.id,
        p_role: item.role,
        p_flat_id: item.flatId,
        p_reason: 'E2E role fixture setup',
      });
      if (error) {
        throw new Error(`Failed setting E2E role ${item.role}: ${error.message}`);
      }
    }
  });

  test.afterAll(async () => {
    if (!adminClient || createdUserIds.length === 0) {
      return;
    }

    const idFilter = createdUserIds.join(',');
    await adminClient
      .from('audit_logs')
      .delete()
      .or(`actor_id.in.(${idFilter}),entity_id.in.(${idFilter})`);
    await adminClient.from('users').delete().in('id', createdUserIds);

    for (const userId of createdUserIds) {
      await adminClient.auth.admin.deleteUser(userId);
    }
  });

  test('redirects unauthenticated requests to /login with no-store headers and shows mapped errors', async ({
    page,
  }) => {
    for (const protectedPath of ['/', '/pending', '/revoked', '/m', '/admin']) {
      const response = await page.goto(protectedPath);
      expect(response).not.toBeNull();
      expect(new URL(page.url()).pathname).toBe('/login');
      const cacheControl = response?.headers()['cache-control'] ?? '';
      expect(cacheControl).toContain('no-store');
      expect(cacheControl).toContain('private');
    }

    const callbackResponse = await page.goto('/auth/callback?error=access_denied');
    expect(new URL(page.url()).origin).toBe('http://127.0.0.1:3000');
    expect(new URL(page.url()).pathname).toBe('/login');
    expect(new URL(page.url()).searchParams.get('error')).toBe('oauth_cancelled');
    expect(callbackResponse?.headers()['cache-control'] ?? '').toContain('no-store');
    await expect(page.locator('main').getByRole('alert')).toContainText(/cancelled/i);

    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto('/login');
    const hasHorizontalOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(hasHorizontalOverflow).toBe(false);

    const googleBtnBox = await page
      .getByRole('button', { name: 'Continue with Google' })
      .boundingBox();
    expect(googleBtnBox).not.toBeNull();
    expect(googleBtnBox!.height).toBeGreaterThanOrEqual(44);
  });

  test('clicking Continue with Google initiates PKCE S256 OAuth with prompt=select_account', async ({
    page,
  }) => {
    let capturedAuthorizeUrl: URL | null = null;
    let goTrueResponseStatus = 0;
    let goTrueLocation = '';

    await page.route('https://accounts.google.com/**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<html><body><h1>Stub Google Account Chooser</h1></body></html>',
      });
    });

    page.on('request', (request) => {
      if (request.url().startsWith(`${apiUrl}/auth/v1/authorize`)) {
        capturedAuthorizeUrl = new URL(request.url());
      }
    });

    page.on('response', (response) => {
      if (response.url().startsWith(`${apiUrl}/auth/v1/authorize`)) {
        goTrueResponseStatus = response.status();
        goTrueLocation = response.headers()['location'] ?? '';
      }
    });

    await page.goto('/login');
    const googleButton = page.getByRole('button', { name: 'Continue with Google' });
    await expect(googleButton).toBeVisible();
    await googleButton.click();

    await page.waitForURL((url) => url.origin === 'https://accounts.google.com');

    expect(capturedAuthorizeUrl).not.toBeNull();
    const params = capturedAuthorizeUrl!.searchParams;
    expect(params.get('provider')).toBe('google');
    expect(params.get('code_challenge_method')?.toLowerCase()).toBe('s256');
    expect(params.get('code_challenge')).toBeTruthy();
    expect(params.get('redirect_to')).toBe('http://127.0.0.1:3000/auth/callback');
    expect(params.get('prompt')).toBe('select_account');

    expect(goTrueResponseStatus).toBe(302);
    expect(goTrueLocation).toContain('https://accounts.google.com/');
    expect(goTrueLocation).toContain('prompt=select_account');
  });

  test('enforces live role routing and cross-role guards across pending, revoked, member, treasurer, and admin', async ({
    browser,
  }) => {
    const roleCases: Array<{
      role: 'pending' | 'revoked' | 'member' | 'treasurer' | 'admin';
      email: string;
      userId: string;
      homePath: string;
      allowedPaths: string[];
      blockedPaths: string[];
    }> = [
      {
        role: 'pending',
        email: pendingEmail,
        userId: pendingUserId,
        homePath: '/pending',
        allowedPaths: ['/pending'],
        blockedPaths: ['/', '/login', '/revoked', '/m', '/admin'],
      },
      {
        role: 'revoked',
        email: revokedEmail,
        userId: revokedUserId,
        homePath: '/revoked',
        allowedPaths: ['/revoked'],
        blockedPaths: ['/', '/login', '/pending', '/m', '/admin'],
      },
      {
        role: 'member',
        email: memberEmail,
        userId: memberUserId,
        homePath: '/m',
        allowedPaths: ['/m'],
        blockedPaths: ['/', '/login', '/pending', '/revoked', '/admin'],
      },
      {
        role: 'treasurer',
        email: treasurerEmail,
        userId: treasurerUserId,
        homePath: '/m',
        allowedPaths: ['/m'],
        blockedPaths: ['/', '/login', '/pending', '/revoked', '/admin'],
      },
      {
        role: 'admin',
        email: adminEmail,
        userId: adminUserId,
        homePath: '/admin',
        allowedPaths: ['/admin', '/m'],
        blockedPaths: ['/', '/login', '/pending', '/revoked'],
      },
    ];

    for (const testCase of roleCases) {
      const context = await createAuthenticatedContext(browser, testCase.email, testCase.userId);
      const page = await context.newPage();

      try {
        for (const allowedPath of testCase.allowedPaths) {
          const res = await page.goto(allowedPath);
          expect(new URL(page.url()).pathname).toBe(allowedPath);
          expect(res?.headers()['cache-control'] ?? '').toContain('no-store');
          await expect(page.getByText(`Signed in as: ${testCase.email}`)).toBeVisible();
        }

        if (testCase.role === 'member' || testCase.role === 'treasurer') {
          await expect(page.getByRole('link', { name: 'Admin Console' })).toHaveCount(0);
        }
        if (testCase.role === 'admin') {
          await page.goto('/m');
          await expect(page.getByRole('link', { name: 'Admin Console' })).toBeVisible();
          await page.goto('/admin');
          await expect(page.getByRole('link', { name: 'Member Portal' })).toBeVisible();
        }
        if (testCase.role === 'revoked') {
          await expect(page.getByRole('heading', { name: 'Account Access Revoked' })).toBeVisible();
          await expect(
            page.getByRole('button', { name: 'Sign out & use a different account' }),
          ).toBeVisible();
        }

        for (const blockedPath of testCase.blockedPaths) {
          await page.goto(blockedPath);
          expect(new URL(page.url()).pathname).toBe(testCase.homePath);
        }
      } finally {
        await context.close();
      }
    }
  });

  test('/pending enforces anti-enumeration, validates and persists submit_access_request, refreshes approval, and signs out', async ({
    browser,
  }) => {
    const context = await createAuthenticatedContext(browser, pendingEmail, pendingUserId);
    const page = await context.newPage();
    const restRequests: string[] = [];

    page.on('request', (request) => {
      const url = request.url();
      if (url.includes('/rest/v1/')) {
        restRequests.push(url);
      }
    });

    try {
      await page.setViewportSize({ width: 320, height: 640 });
      await page.goto('/pending');

      await expect(page.getByText(`Signed in as: ${pendingEmail}`)).toBeVisible();

      const nameInput = page.getByLabel(/Your full name/i);
      const flatInput = page.getByLabel(/Flat number/i);

      // No premature invalid state on initial page load
      await expect(nameInput).toHaveAttribute('aria-invalid', 'false');
      await expect(flatInput).toHaveAttribute('aria-invalid', 'false');

      const overflowOnPending = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(overflowOnPending).toBe(false);

      // Whitespace submission shows accessible validation error and moves focus to invalid field
      await nameInput.fill('   ');
      await page.getByRole('button', { name: 'Submit Access Request' }).click();
      await expect(nameInput).toHaveAttribute('aria-invalid', 'true');
      await expect(nameInput).toBeFocused();
      await expect(page.getByText('Please enter your full name.')).toBeVisible();

      // Valid submission saves via submit_access_request RPC and persists across reload
      await nameInput.fill('Priya Sharma');
      await flatInput.fill('204');

      const rpcResponsePromise = page.waitForResponse(
        (res) =>
          res.url().includes('/rest/v1/rpc/submit_access_request') &&
          res.request().method() === 'POST',
      );
      await page.getByRole('button', { name: 'Submit Access Request' }).click();
      const rpcResponse = await rpcResponsePromise;
      expect(rpcResponse.status()).toBe(200);

      await expect(page.getByRole('status')).toContainText(/Access request saved/i);
      const savedSummary = page.getByLabel('Submitted access request details');
      await expect(savedSummary).toContainText('Priya Sharma');
      await expect(savedSummary).toContainText('204');

      await page.reload();
      await expect(nameInput).toHaveValue('Priya Sharma');
      await expect(flatInput).toHaveValue('204');
      await expect(page.getByLabel('Submitted access request details')).toContainText(
        'Priya Sharma',
      );

      // Anti-enumeration check: zero requests to flats, app_settings, categories, or users table
      const forbiddenRestRequests = restRequests.filter(
        (url) =>
          url.includes('/rest/v1/flats') ||
          url.includes('/rest/v1/app_settings') ||
          url.includes('/rest/v1/categories') ||
          url.includes('/rest/v1/users'),
      );
      expect(forbiddenRestRequests).toEqual([]);

      // Sign out button clears session and returns to /login
      await page.getByRole('button', { name: 'Use a different Google account (Sign Out)' }).click();
      await page.waitForURL((url) => url.pathname === '/login');

      await page.goto('/pending');
      expect(new URL(page.url()).pathname).toBe('/login');
    } finally {
      await context.close();
    }

    // Separate pending user checks "Check approval status" before and after Admin approval
    const approvalContext = await createAuthenticatedContext(
      browser,
      pendingToApproveEmail,
      pendingToApproveUserId,
    );
    const approvalPage = await approvalContext.newPage();

    try {
      await approvalPage.goto('/pending');
      await approvalPage.getByRole('button', { name: 'Check approval status' }).click();
      await expect(approvalPage.getByRole('status')).toContainText(
        /still awaiting administrator approval/i,
      );
      expect(new URL(approvalPage.url()).pathname).toBe('/pending');

      const { error: approveErr } = await adminCallerClient.rpc('admin_manage_user', {
        p_target_user_id: pendingToApproveUserId,
        p_role: 'member',
        p_flat_id: null,
        p_reason: 'Approved during E2E status refresh test',
      });
      if (approveErr) {
        throw new Error(`Failed approving E2E pending user: ${approveErr.message}`);
      }

      await approvalPage.getByRole('button', { name: 'Check approval status' }).click();
      await approvalPage.waitForURL((url) => url.pathname === '/m');
      await expect(approvalPage.getByText(`Signed in as: ${pendingToApproveEmail}`)).toBeVisible();
    } finally {
      await approvalContext.close();
    }
  });
});
