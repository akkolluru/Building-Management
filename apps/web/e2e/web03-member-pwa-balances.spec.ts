import crypto from 'node:crypto';
import { type Browser, type BrowserContext, expect, test } from '@playwright/test';
import { formatPaiseToInr, getTodayIst, type LiveBalancesDto } from '@repo/shared';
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

test.describe('WEB-03 Installable Member PWA Shell & Live Balances Home', () => {
  const createdUserIds: string[] = [];
  const createdTransactionIds: string[] = [];

  let apiUrl = '';
  let anonKey = '';
  let adminClient: SupabaseClient;
  let adminCallerClient: SupabaseClient;
  let memberEmail = '';
  let memberUserId = '';
  let adminUserId = '';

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
      .select('id, email')
      .eq('role', 'admin')
      .limit(1);
    if (adminCheckErr) {
      throw new Error(`Failed checking existing admins: ${adminCheckErr.message}`);
    }

    let adminEmail: string;
    if (existingAdmins && existingAdmins.length > 0 && existingAdmins[0]) {
      adminUserId = existingAdmins[0].id as string;
      adminEmail = existingAdmins[0].email as string;
    } else {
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
      adminEmail = bootstrapRow.initial_admin_email;
      adminUserId = await createConfirmedGoogleUser(adminEmail, 'E2E PWA Admin');
    }

    const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    memberEmail = `e2e.web03.member.${runId}@example.com`;
    memberUserId = await createConfirmedGoogleUser(memberEmail, 'E2E PWA Member');

    const adminSession = await mintGoTrueSession(adminEmail, adminUserId);
    adminCallerClient = createClient(apiUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { Authorization: `Bearer ${adminSession.accessToken}` } },
    });

    const { error: promoteErr } = await adminCallerClient.rpc('admin_manage_user', {
      p_target_user_id: memberUserId,
      p_role: 'member',
      p_flat_id: null,
      p_reason: 'WEB-03 E2E member fixture setup',
    });
    if (promoteErr) {
      throw new Error(`Failed promoting WEB-03 member: ${promoteErr.message}`);
    }
  });

  test.afterAll(async () => {
    if (!adminClient) {
      return;
    }

    if (createdTransactionIds.length > 0) {
      await adminClient.from('transactions').delete().in('id', createdTransactionIds);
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

  test('serves valid installable PWA manifest, PNG icons, and static-shell-only sw.js', async ({
    request,
  }) => {
    const manifestRes = await request.get('/manifest.webmanifest');
    expect(manifestRes.status()).toBe(200);
    expect(manifestRes.headers()['content-type'] ?? '').toContain('manifest+json');

    const manifest = (await manifestRes.json()) as {
      id: string;
      name: string;
      short_name: string;
      start_url: string;
      display: string;
      icons: Array<{ src: string; sizes: string; type: string; purpose: string }>;
    };

    expect(manifest.id).toBe('/m');
    expect(manifest.name).toBe('Apartment Maintenance Ledger');
    expect(manifest.short_name).toBe('Apt Ledger');
    expect(manifest.start_url).toBe('/m');
    expect(manifest.display).toBe('standalone');
    expect(manifest.icons.length).toBeGreaterThanOrEqual(3);

    for (const icon of manifest.icons) {
      const iconRes = await request.get(icon.src);
      expect(iconRes.status(), `Icon ${icon.src} should return 200`).toBe(200);
      expect(iconRes.headers()['content-type'] ?? '').toContain('image/png');
      const body = await iconRes.body();
      // PNG magic bytes: 89 50 4E 47
      expect(body[0]).toBe(0x89);
      expect(body[1]).toBe(0x50);
      expect(body[2]).toBe(0x4e);
      expect(body[3]).toBe(0x47);
    }

    const swRes = await request.get('/sw.js');
    expect(swRes.status()).toBe(200);
    expect(swRes.headers()['content-type'] ?? '').toContain('javascript');
    expect(swRes.headers()['cache-control'] ?? '').toContain('no-cache');
    const swText = await swRes.text();
    expect(swText).toContain('apt-ledger-static-v1');
    expect(swText).toContain('CLEAR_CACHES');
  });

  test('renders live balances in en-IN ₹, refreshes cleanly, warns on negative bucket, enforces static-only Cache Storage, and clears caches on sign-out', async ({
    browser,
  }) => {
    const context = await createAuthenticatedContext(browser, memberEmail, memberUserId);
    const page = await context.newPage();

    try {
      await page.setViewportSize({ width: 390, height: 844 });
      const response = await page.goto('/m');
      expect(response?.status()).toBe(200);
      expect(response?.headers()['cache-control'] ?? '').toContain('no-store');

      // Fetch ground-truth live balances from DB to verify exact paise formatting.
      const { data: expectedInitial, error: liveErr } =
        await adminCallerClient.rpc('get_live_balances');
      if (liveErr || !expectedInitial) {
        throw new Error(`Failed reading expected live balances: ${liveErr?.message ?? 'missing'}`);
      }
      const liveDto = expectedInitial as LiveBalancesDto;

      await expect(page.getByRole('heading', { name: 'Live Balances' })).toBeVisible();
      await expect(page.getByTestId('balance-total')).toHaveText(
        formatPaiseToInr(liveDto.total_paise),
      );
      await expect(page.getByTestId('balance-cash')).toHaveText(
        formatPaiseToInr(liveDto.cash_paise),
      );
      await expect(page.getByTestId('balance-bank')).toHaveText(
        formatPaiseToInr(liveDto.bank_paise),
      );
      await expect(page.getByText(/As of \d{2} [A-Za-z]{3} \d{4} \(IST\)/)).toBeVisible();
      await expect(page.getByTestId('balances-updated-at')).toContainText(
        /Updated \d{2}:\d{2} IST/,
      );

      // Verify bottom nav accessibility, current page marker, and >= 48px touch targets.
      const memberNav = page.getByRole('navigation', { name: 'Member' });
      await expect(memberNav).toBeVisible();
      const balancesLink = memberNav.getByRole('link', { name: 'Balances' });
      await expect(balancesLink).toHaveAttribute('aria-current', 'page');

      for (const navLabel of ['Balances', 'Ledger', 'Flats']) {
        const box = await memberNav.getByRole('link', { name: navLabel }).boundingBox();
        expect(box, `Bottom nav link ${navLabel} should have bounding box`).not.toBeNull();
        expect(box!.height).toBeGreaterThanOrEqual(48);
      }

      // Wait for Service Worker registration and activation.
      const swRegistered = await page.evaluate(async () => {
        if (!('serviceWorker' in navigator)) {
          return false;
        }
        const registration = await navigator.serviceWorker.ready;
        return Boolean(registration.active && registration.active.scriptURL.endsWith('/sw.js'));
      });
      expect(swRegistered).toBe(true);

      // Trigger manual Refresh button and verify network RPC call.
      const rpcPromise = page.waitForResponse(
        (res) =>
          res.url().includes('/rest/v1/rpc/get_live_balances') && res.request().method() === 'POST',
      );
      await page.getByRole('button', { name: 'Refresh' }).click();
      const rpcRes = await rpcPromise;
      expect(rpcRes.status()).toBe(200);

      // Insert a temporary cash debit exceeding current cash to trigger negative-cash amber warning.
      const { data: debitCategory, error: catErr } = await adminClient
        .from('categories')
        .select('id')
        .eq('kind', 'debit')
        .eq('is_system', false)
        .limit(1)
        .single<{ id: string }>();
      if (catErr || !debitCategory) {
        throw new Error(`Failed reading debit category: ${catErr?.message ?? 'missing'}`);
      }

      const debitAmountPaise = Math.max(liveDto.cash_paise, 0) + 250_000;
      const expectedNegativeCashPaise = liveDto.cash_paise - debitAmountPaise;
      const tempTxId = crypto.randomUUID();
      const todayIst = getTodayIst();

      const { error: insertErr } = await adminClient.from('transactions').insert({
        id: tempTxId,
        client_request_id: crypto.randomUUID(),
        type: 'debit',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_paise: debitAmountPaise,
        category_id: debitCategory.id,
        description: 'WEB-03 temporary negative cash fixture',
        transaction_date: todayIst,
        created_by: adminUserId,
        updated_by: adminUserId,
      });
      if (insertErr) {
        throw new Error(`Failed inserting temporary debit fixture: ${insertErr.message}`);
      }
      createdTransactionIds.push(tempTxId);

      try {
        const negRpcPromise = page.waitForResponse(
          (res) =>
            res.url().includes('/rest/v1/rpc/get_live_balances') &&
            res.request().method() === 'POST',
        );
        await page.getByRole('button', { name: 'Refresh' }).click();
        expect((await negRpcPromise).status()).toBe(200);

        const expectedNegFormatted = formatPaiseToInr(expectedNegativeCashPaise);
        const warningBanner = page.getByTestId('negative-cash-warning');
        await expect(warningBanner).toBeVisible();
        await expect(warningBanner).toContainText(
          `Cash in Hand is negative (${expectedNegFormatted})`,
        );
        await expect(page.getByTestId('balance-cash')).toHaveText(expectedNegFormatted);
      } finally {
        await adminClient.from('transactions').delete().eq('id', tempTxId);
      }

      // Inspect Cache Storage: strictly 0 Supabase, /api/*, or HTML /m entries.
      const cacheAudit = await page.evaluate(async () => {
        const cacheNames = await caches.keys();
        const cachedUrls: string[] = [];
        for (const name of cacheNames) {
          const cache = await caches.open(name);
          const requests = await cache.keys();
          for (const req of requests) {
            cachedUrls.push(req.url);
          }
        }
        return { cacheNames, cachedUrls };
      });

      expect(cacheAudit.cacheNames).toContain('apt-ledger-static-v1');
      expect(cacheAudit.cachedUrls.length).toBeGreaterThan(0);

      for (const cachedUrl of cacheAudit.cachedUrls) {
        const parsed = new URL(cachedUrl);
        expect(cachedUrl).not.toContain('127.0.0.1:54321');
        expect(parsed.pathname).not.toMatch(/^\/rest\/v1\//);
        expect(parsed.pathname).not.toMatch(/^\/auth\/v1\//);
        expect(parsed.pathname).not.toMatch(/^\/storage\/v1\//);
        expect(parsed.pathname).not.toMatch(/^\/api\//);
        expect(parsed.pathname).not.toBe('/m');
        expect(parsed.pathname).not.toMatch(/^\/m\//);
      }

      // Sign out must clear all Cache Storage entries cleanly.
      await page.getByRole('button', { name: 'Sign Out' }).click();
      await page.waitForURL((url) => url.pathname === '/login');

      const remainingCacheNames = await page.evaluate(async () => caches.keys());
      expect(remainingCacheNames).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
