import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { UserRow } from '@repo/shared';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class MockRedirectError extends Error {
  constructor(public readonly url: string) {
    super(`NEXT_REDIRECT:${url}`);
  }
}

const { mockCreateServerCookieClient, mockRedirect, mockCreateServerClient } = vi.hoisted(() => ({
  mockCreateServerCookieClient: vi.fn(),
  mockRedirect: vi.fn((url: string): never => {
    throw new MockRedirectError(url);
  }),
  mockCreateServerClient: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  redirect: mockRedirect,
}));

vi.mock('@/lib/supabase/clients', () => ({
  createCallerBearerClient: vi.fn(),
  createServerCookieClient: mockCreateServerCookieClient,
  noStoreFetch: fetch,
}));

vi.mock('@supabase/ssr', () => ({
  createServerClient: mockCreateServerClient,
}));

import { GET as authCallbackGet } from '@/app/auth/callback/route';
import {
  getCurrentUserSession,
  getRoleHomePath,
  isSafeNextPath,
  requireWebSession,
} from '@/lib/auth/session';
import { config as proxyConfig, proxy } from '@/proxy';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_SRC_DIR = resolve(TEST_DIR, '../src');

function makeUserRow(overrides: Partial<UserRow> = {}): UserRow {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    email: 'resident@example.com',
    full_name: 'Resident Example',
    requested_name: null,
    requested_flat_number: null,
    role: 'member',
    flat_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    revoked_at: null,
    created_at: '2026-12-06T00:00:00Z',
    ...overrides,
  };
}

function setupMockSsrClient(options: {
  getUserResult?: unknown;
  exchangeCodeResult?: unknown;
  profileResult?: unknown;
}) {
  const getUser = vi.fn().mockResolvedValue(
    options.getUserResult ?? {
      data: { user: { id: '11111111-1111-1111-1111-111111111111', email: 'resident@example.com' } },
      error: null,
    },
  );
  const getSession = vi.fn();
  const exchangeCodeForSession = vi.fn().mockResolvedValue(
    options.exchangeCodeResult ?? {
      data: { user: { id: '11111111-1111-1111-1111-111111111111', email: 'resident@example.com' } },
      error: null,
    },
  );
  const signOut = vi.fn().mockResolvedValue({ error: null });

  const maybeSingle = vi
    .fn()
    .mockResolvedValue(options.profileResult ?? { data: makeUserRow(), error: null });
  const eq = vi.fn().mockReturnValue({ maybeSingle });
  const select = vi.fn().mockReturnValue({ eq });
  const from = vi.fn().mockReturnValue({ select });

  mockCreateServerCookieClient.mockResolvedValue({
    auth: {
      getUser,
      getSession,
      exchangeCodeForSession,
      signOut,
    },
    from,
  });

  return {
    getUser,
    getSession,
    exchangeCodeForSession,
    signOut,
    from,
    select,
    eq,
    maybeSingle,
  };
}

describe('auth routing & session guards', () => {
  const savedEnv = {
    NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  });

  it('enforces server-only marker on lib/auth/session.ts', () => {
    const source = readFileSync(join(WEB_SRC_DIR, 'lib/auth/session.ts'), 'utf8');
    expect(source).toContain("import 'server-only'");
  });

  it('maps every UserRole to its canonical home path', () => {
    expect(getRoleHomePath('admin')).toBe('/admin');
    expect(getRoleHomePath('member')).toBe('/m');
    expect(getRoleHomePath('treasurer')).toBe('/m');
    expect(getRoleHomePath('pending')).toBe('/pending');
    expect(getRoleHomePath('revoked')).toBe('/revoked');
  });

  it('validates safe relative next paths and blocks open redirects and cross-role paths', () => {
    expect(isSafeNextPath(null, 'admin')).toBeNull();
    expect(isSafeNextPath('', 'admin')).toBeNull();
    expect(isSafeNextPath('   ', 'admin')).toBeNull();
    expect(isSafeNextPath(' /m', 'member')).toBeNull();
    expect(isSafeNextPath('/m ', 'member')).toBeNull();

    // Open-redirect and scheme smuggling vectors
    expect(isSafeNextPath('https://evil.example/m', 'admin')).toBeNull();
    expect(isSafeNextPath('http://127.0.0.1:3000/m', 'admin')).toBeNull();
    expect(isSafeNextPath('//evil.example/m', 'admin')).toBeNull();
    expect(isSafeNextPath('///evil.example/m', 'admin')).toBeNull();
    expect(isSafeNextPath('/\\evil.example', 'admin')).toBeNull();
    expect(isSafeNextPath('\\/evil.example', 'admin')).toBeNull();
    expect(isSafeNextPath('/%2fevil.example', 'admin')).toBeNull();
    expect(isSafeNextPath('/%5cevil.example', 'admin')).toBeNull();
    expect(isSafeNextPath('javascript:alert(1)', 'admin')).toBeNull();
    expect(isSafeNextPath('data:text/html,<script>', 'admin')).toBeNull();
    expect(isSafeNextPath('/m\r\nSet-Cookie: bad=1', 'member')).toBeNull();
    expect(isSafeNextPath('/m\0', 'member')).toBeNull();
    expect(isSafeNextPath('/m/../admin', 'member')).toBeNull();
    expect(isSafeNextPath('/m/%2e%2e/admin', 'member')).toBeNull();

    // Non-destination auth/system paths
    expect(isSafeNextPath('/', 'admin')).toBeNull();
    expect(isSafeNextPath('/login', 'admin')).toBeNull();
    expect(isSafeNextPath('/auth/callback', 'admin')).toBeNull();
    expect(isSafeNextPath('/api/admin/revoke-user', 'admin')).toBeNull();

    // Prefix boundary checks
    expect(isSafeNextPath('/member', 'member')).toBeNull();
    expect(isSafeNextPath('/administrator', 'admin')).toBeNull();
    expect(isSafeNextPath('/pending/extra', 'pending')).toBeNull();
    expect(isSafeNextPath('/revoked/extra', 'revoked')).toBeNull();

    // Role-scoped valid destinations
    expect(isSafeNextPath('/pending', 'pending')).toBe('/pending');
    expect(isSafeNextPath('/pending?check=1', 'pending')).toBe('/pending?check=1');
    expect(isSafeNextPath('/m', 'pending')).toBeNull();
    expect(isSafeNextPath('/admin', 'pending')).toBeNull();

    expect(isSafeNextPath('/revoked', 'revoked')).toBe('/revoked');
    expect(isSafeNextPath('/pending', 'revoked')).toBeNull();
    expect(isSafeNextPath('/m', 'revoked')).toBeNull();

    expect(isSafeNextPath('/m', 'member')).toBe('/m');
    expect(isSafeNextPath('/m/ledger?month=2026-12', 'member')).toBe('/m/ledger?month=2026-12');
    expect(isSafeNextPath('/admin', 'member')).toBeNull();
    expect(isSafeNextPath('/m', 'treasurer')).toBe('/m');
    expect(isSafeNextPath('/admin', 'treasurer')).toBeNull();

    expect(isSafeNextPath('/admin', 'admin')).toBe('/admin');
    expect(isSafeNextPath('/admin/users?status=pending', 'admin')).toBe(
      '/admin/users?status=pending',
    );
    expect(isSafeNextPath('/m', 'admin')).toBe('/m');
    expect(isSafeNextPath('/m/grid', 'admin')).toBe('/m/grid');
    expect(isSafeNextPath('/pending', 'admin')).toBeNull();
  });

  it('getCurrentUserSession calls auth.getUser() (never getSession) and queries live public.users columns', async () => {
    const spies = setupMockSsrClient({
      profileResult: {
        data: makeUserRow({ role: 'treasurer', full_name: 'Bob Treasurer' }),
        error: null,
      },
    });

    const session = await getCurrentUserSession();
    expect(spies.getUser).toHaveBeenCalledTimes(1);
    expect(spies.getSession).not.toHaveBeenCalled();
    expect(spies.from).toHaveBeenCalledWith('users');
    expect(spies.select).toHaveBeenCalledWith(
      'id, email, full_name, requested_name, requested_flat_number, role, flat_id, revoked_at, created_at',
    );
    expect(spies.eq).toHaveBeenCalledWith('id', '11111111-1111-1111-1111-111111111111');
    expect(session.status).toBe('authenticated');
    if (session.status === 'authenticated') {
      expect(session.profile.role).toBe('treasurer');
    }
  });

  it('getCurrentUserSession fails closed on anon, missing profile, 42501, or invalid role', async () => {
    setupMockSsrClient({
      getUserResult: { data: { user: null }, error: { message: 'No session' } },
    });
    expect(await getCurrentUserSession()).toEqual({ status: 'anon' });

    setupMockSsrClient({
      profileResult: { data: null, error: null },
    });
    expect(await getCurrentUserSession()).toEqual({ status: 'anon' });

    setupMockSsrClient({
      profileResult: { data: null, error: { code: '42501', message: 'Forbidden' } },
    });
    expect(await getCurrentUserSession()).toEqual({ status: 'anon' });

    setupMockSsrClient({
      profileResult: {
        data: makeUserRow({ role: 'superadmin' as UserRow['role'] }),
        error: null,
      },
    });
    expect(await getCurrentUserSession()).toEqual({ status: 'anon' });
  });

  it('getCurrentUserSession treats non-null revoked_at as revoked and throws on unexpected DB error', async () => {
    setupMockSsrClient({
      profileResult: {
        data: makeUserRow({ role: 'member', revoked_at: '2026-12-06T01:00:00Z' }),
        error: null,
      },
    });
    const session = await getCurrentUserSession();
    expect(session.status).toBe('authenticated');
    if (session.status === 'authenticated') {
      expect(session.profile.role).toBe('revoked');
    }

    setupMockSsrClient({
      profileResult: { data: null, error: { code: 'XX000', message: 'DB outage' } },
    });
    await expect(getCurrentUserSession()).rejects.toThrow(/Failed to verify live user profile/);
  });

  it('requireWebSession redirects anon to /login and unauthorized roles to their role home', async () => {
    setupMockSsrClient({
      getUserResult: { data: { user: null }, error: null },
    });
    await expect(requireWebSession(['member'])).rejects.toThrow('NEXT_REDIRECT:/login');

    setupMockSsrClient({
      profileResult: { data: makeUserRow({ role: 'pending' }), error: null },
    });
    await expect(requireWebSession(['member', 'treasurer', 'admin'])).rejects.toThrow(
      'NEXT_REDIRECT:/pending',
    );

    setupMockSsrClient({
      profileResult: { data: makeUserRow({ role: 'member' }), error: null },
    });
    await expect(requireWebSession(['admin'])).rejects.toThrow('NEXT_REDIRECT:/m');

    setupMockSsrClient({
      profileResult: {
        data: makeUserRow({ role: 'revoked', revoked_at: '2026-12-06T00:00:00Z' }),
        error: null,
      },
    });
    await expect(requireWebSession(['pending'])).rejects.toThrow('NEXT_REDIRECT:/revoked');

    setupMockSsrClient({
      profileResult: { data: makeUserRow({ role: 'admin', flat_id: null }), error: null },
    });
    const allowed = await requireWebSession(['member', 'treasurer', 'admin']);
    expect(allowed.profile.role).toBe('admin');
  });
});

describe('/auth/callback GET route handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('handles OAuth error and missing code with no-store redirects to /login', async () => {
    const cancelledRes = await authCallbackGet(
      new Request('http://127.0.0.1:3000/auth/callback?error=access_denied'),
    );
    expect(cancelledRes.status).toBe(307);
    expect(cancelledRes.headers.get('location')).toBe(
      'http://127.0.0.1:3000/login?error=oauth_cancelled',
    );
    expect(cancelledRes.headers.get('cache-control')).toBe('no-store, private');

    const genericErrRes = await authCallbackGet(
      new Request('http://127.0.0.1:3000/auth/callback?error=server_error'),
    );
    expect(genericErrRes.status).toBe(307);
    expect(genericErrRes.headers.get('location')).toBe(
      'http://127.0.0.1:3000/login?error=auth_error',
    );
    expect(genericErrRes.headers.get('cache-control')).toBe('no-store, private');

    const missingCodeRes = await authCallbackGet(
      new Request('http://127.0.0.1:3000/auth/callback'),
    );
    expect(missingCodeRes.status).toBe(307);
    expect(missingCodeRes.headers.get('location')).toBe(
      'http://127.0.0.1:3000/login?error=missing_code',
    );
    expect(missingCodeRes.headers.get('cache-control')).toBe('no-store, private');
  });

  it('handles code exchange failure and missing user profile securely', async () => {
    setupMockSsrClient({
      exchangeCodeResult: { data: { user: null }, error: { message: 'Invalid code' } },
    });
    const failedExchangeRes = await authCallbackGet(
      new Request('http://127.0.0.1:3000/auth/callback?code=bad-code'),
    );
    expect(failedExchangeRes.status).toBe(307);
    expect(failedExchangeRes.headers.get('location')).toBe(
      'http://127.0.0.1:3000/login?error=exchange_failed',
    );
    expect(failedExchangeRes.headers.get('cache-control')).toBe('no-store, private');

    const spies = setupMockSsrClient({
      profileResult: { data: null, error: null },
    });
    const missingProfileRes = await authCallbackGet(
      new Request('http://127.0.0.1:3000/auth/callback?code=valid-code'),
    );
    expect(spies.signOut).toHaveBeenCalledTimes(1);
    expect(missingProfileRes.status).toBe(307);
    expect(missingProfileRes.headers.get('location')).toBe(
      'http://127.0.0.1:3000/login?error=profile_missing',
    );
    expect(missingProfileRes.headers.get('cache-control')).toBe('no-store, private');
  });

  it('redirects to validated safe next or role home path while rejecting open redirects', async () => {
    const spies = setupMockSsrClient({
      profileResult: {
        data: { id: '11111111-1111-1111-1111-111111111111', role: 'treasurer', revoked_at: null },
        error: null,
      },
    });
    const safeNextRes = await authCallbackGet(
      new Request('http://127.0.0.1:3000/auth/callback?code=ok-code&next=/m?month=2026-12'),
    );
    expect(spies.exchangeCodeForSession).toHaveBeenCalledWith('ok-code');
    expect(safeNextRes.status).toBe(307);
    expect(safeNextRes.headers.get('location')).toBe('http://127.0.0.1:3000/m?month=2026-12');
    expect(safeNextRes.headers.get('cache-control')).toBe('no-store, private');

    // Member attempting next=/admin falls back to /m
    setupMockSsrClient({
      profileResult: {
        data: { id: '11111111-1111-1111-1111-111111111111', role: 'member', revoked_at: null },
        error: null,
      },
    });
    const crossRoleNextRes = await authCallbackGet(
      new Request('http://127.0.0.1:3000/auth/callback?code=ok-code&next=/admin'),
    );
    expect(crossRoleNextRes.headers.get('location')).toBe('http://127.0.0.1:3000/m');

    // Admin with open-redirect next=//evil.com falls back to /admin
    setupMockSsrClient({
      profileResult: {
        data: { id: '11111111-1111-1111-1111-111111111111', role: 'admin', revoked_at: null },
        error: null,
      },
    });
    const openRedirectRes = await authCallbackGet(
      new Request('http://127.0.0.1:3000/auth/callback?code=ok-code&next=//evil.example'),
    );
    expect(openRedirectRes.headers.get('location')).toBe('http://127.0.0.1:3000/admin');

    // Pending & revoked land on their own destinations
    setupMockSsrClient({
      profileResult: {
        data: { id: '11111111-1111-1111-1111-111111111111', role: 'pending', revoked_at: null },
        error: null,
      },
    });
    const pendingRes = await authCallbackGet(
      new Request('http://127.0.0.1:3000/auth/callback?code=ok-code'),
    );
    expect(pendingRes.headers.get('location')).toBe('http://127.0.0.1:3000/pending');

    setupMockSsrClient({
      profileResult: {
        data: {
          id: '11111111-1111-1111-1111-111111111111',
          role: 'revoked',
          revoked_at: '2026-12-06T00:00:00Z',
        },
        error: null,
      },
    });
    const revokedRes = await authCallbackGet(
      new Request('http://127.0.0.1:3000/auth/callback?code=ok-code'),
    );
    expect(revokedRes.headers.get('location')).toBe('http://127.0.0.1:3000/revoked');
  });

  it('preserves Host and X-Forwarded-* caller origin even when Next.js normalizes request.url to localhost', async () => {
    const loopbackErrorRes = await authCallbackGet(
      new Request('http://localhost:3000/auth/callback?error=access_denied', {
        headers: { host: '127.0.0.1:3000' },
      }),
    );
    expect(loopbackErrorRes.status).toBe(307);
    expect(loopbackErrorRes.headers.get('location')).toBe(
      'http://127.0.0.1:3000/login?error=oauth_cancelled',
    );
    expect(loopbackErrorRes.headers.get('cache-control')).toBe('no-store, private');

    setupMockSsrClient({
      profileResult: {
        data: { id: '11111111-1111-1111-1111-111111111111', role: 'admin', revoked_at: null },
        error: null,
      },
    });
    const loopbackSuccessRes = await authCallbackGet(
      new Request('http://localhost:3000/auth/callback?code=ok-code', {
        headers: { host: '127.0.0.1:3000' },
      }),
    );
    expect(loopbackSuccessRes.status).toBe(307);
    expect(loopbackSuccessRes.headers.get('location')).toBe('http://127.0.0.1:3000/admin');

    const localhostErrorRes = await authCallbackGet(
      new Request('http://localhost:3000/auth/callback?error=access_denied', {
        headers: { host: 'localhost:3000' },
      }),
    );
    expect(localhostErrorRes.status).toBe(307);
    expect(localhostErrorRes.headers.get('location')).toBe(
      'http://localhost:3000/login?error=oauth_cancelled',
    );

    setupMockSsrClient({
      profileResult: {
        data: { id: '11111111-1111-1111-1111-111111111111', role: 'admin', revoked_at: null },
        error: null,
      },
    });
    const forwardedSuccessRes = await authCallbackGet(
      new Request('http://localhost:3000/auth/callback?code=ok-code', {
        headers: {
          'x-forwarded-host': 'portal.example.com',
          'x-forwarded-proto': 'https',
        },
      }),
    );
    expect(forwardedSuccessRes.status).toBe(307);
    expect(forwardedSuccessRes.headers.get('location')).toBe('https://portal.example.com/admin');
  });

  it('fails closed with 400 no-store when Host or X-Forwarded-* headers are malformed', async () => {
    const badHostRes = await authCallbackGet(
      new Request('http://localhost:3000/auth/callback?code=ok-code', {
        headers: { host: 'evil@127.0.0.1:3000' },
      }),
    );
    expect(badHostRes.status).toBe(400);
    expect(badHostRes.headers.get('cache-control')).toBe('no-store, private');
    expect(mockCreateServerCookieClient).not.toHaveBeenCalled();

    const badProtoRes = await authCallbackGet(
      new Request('http://localhost:3000/auth/callback?code=ok-code', {
        headers: {
          'x-forwarded-host': 'portal.example.com',
          'x-forwarded-proto': 'javascript',
        },
      }),
    );
    expect(badProtoRes.status).toBe(400);
    expect(badProtoRes.headers.get('cache-control')).toBe('no-store, private');
    expect(mockCreateServerCookieClient).not.toHaveBeenCalled();
  });

  it('fails closed with 400 no-store on backslash authority-splitting Host and X-Forwarded-Host headers', async () => {
    const headerCases: Array<{ label: string; headers: HeadersInit }> = [
      { label: 'Host: 127.0.0.1\\evil', headers: { host: '127.0.0.1\\evil' } },
      {
        label: 'Host: evil.com\\127.0.0.1:3000',
        headers: { host: 'evil.com\\127.0.0.1:3000' },
      },
      {
        label: 'X-Forwarded-Host: 127.0.0.1\\evil (https)',
        headers: {
          'x-forwarded-host': '127.0.0.1\\evil',
          'x-forwarded-proto': 'https',
        },
      },
      {
        label: 'X-Forwarded-Host: 127.0.0.1\\evil (default proto)',
        headers: {
          'x-forwarded-host': '127.0.0.1\\evil',
        },
      },
    ];

    for (const { label, headers } of headerCases) {
      for (const query of ['?code=ok-code', '?error=access_denied']) {
        const res = await authCallbackGet(
          new Request(`http://localhost:3000/auth/callback${query}`, { headers }),
        );
        expect(res.status, `${label} (${query})`).toBe(400);
        expect(res.headers.get('cache-control'), `${label} (${query})`).toBe('no-store, private');
        expect(res.headers.get('pragma'), `${label} (${query})`).toBe('no-cache');
        expect(res.headers.get('location'), `${label} (${query})`).toBeNull();
        expect(mockCreateServerCookieClient).not.toHaveBeenCalled();
      }
    }
  });
});

describe('proxy cookie refresh & no-store headers', () => {
  const savedUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const savedAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
  });

  afterEach(() => {
    if (savedUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = savedUrl;
    if (savedAnon === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = savedAnon;
  });

  it('refreshes cookies and sets Cache-Control: no-store, private on protected app routes', async () => {
    const getUser = vi.fn().mockImplementation(async () => ({
      data: { user: { id: '111' } },
      error: null,
    }));

    mockCreateServerClient.mockImplementation((_url, _key, options) => {
      return {
        auth: {
          getUser: async () => {
            options.cookies.setAll([
              { name: 'sb-test-auth-token', value: 'refreshed-token', options: { path: '/' } },
            ]);
            return getUser();
          },
        },
      };
    });

    for (const path of [
      '/',
      '/login',
      '/pending',
      '/revoked',
      '/m',
      '/m/ledger',
      '/m/maintenance',
      '/admin',
    ]) {
      const req = new NextRequest(`http://127.0.0.1:3000${path}`);
      const res = await proxy(req);
      expect(res.headers.get('cache-control')).toBe('no-store, private');
      expect(res.headers.get('pragma')).toBe('no-cache');
      expect(res.headers.get('vary')).toBe('Cookie');
      expect(res.cookies.get('sb-test-auth-token')?.value).toBe('refreshed-token');
    }
  });

  it('skips auth.getUser() on /auth/callback while still attaching no-store headers', async () => {
    const req = new NextRequest('http://127.0.0.1:3000/auth/callback?code=abc');
    const res = await proxy(req);
    expect(mockCreateServerClient).not.toHaveBeenCalled();
    expect(res.headers.get('cache-control')).toBe('no-store, private');
  });

  it('excludes /_next/* dev/static, /api, and /favicon.ico in config.matcher while matching app routes', async () => {
    const globalWithAls = globalThis as typeof globalThis & {
      AsyncLocalStorage?: typeof AsyncLocalStorage;
    };
    globalWithAls.AsyncLocalStorage ??= AsyncLocalStorage;

    const { unstable_doesMiddlewareMatch } = await import('next/experimental/testing/server');

    const excludedPaths = [
      '/_next/hmr',
      '/_next/hmr?id=turbopack-dev-1',
      '/_next/webpack-hmr',
      '/_next/mcp',
      '/_next/static/chunks/main.js',
      '/_next/image',
      '/_next/image?url=%2Flogo.png&w=64&q=75',
      '/_next',
      '/api/admin/revoke-user',
      '/api/app-version',
      '/api/health',
      '/api',
      '/favicon.ico',
      '/manifest.webmanifest',
      '/sw.js',
      '/icons/icon-192.png',
      '/logo.png',
    ];

    for (const path of excludedPaths) {
      expect(
        unstable_doesMiddlewareMatch({ config: proxyConfig, url: path }),
        `Expected proxy config.matcher NOT to match ${path}`,
      ).toBe(false);
    }

    const matchedPaths = [
      '/',
      '/login',
      '/pending',
      '/revoked',
      '/m',
      '/m/ledger?month=2026-12',
      '/admin',
      '/admin/users',
      '/auth/callback',
      '/auth/callback?code=abc',
    ];

    for (const path of matchedPaths) {
      expect(
        unstable_doesMiddlewareMatch({ config: proxyConfig, url: path }),
        `Expected proxy config.matcher to match ${path}`,
      ).toBe(true);
    }
  });

  it('bypasses Supabase auth and no-store headers when proxy() receives /_next/* paths directly', async () => {
    for (const path of [
      '/_next/hmr?id=dev',
      '/_next/webpack-hmr',
      '/_next/static/chunks/main.js',
      '/_next/image',
      '/_next/image?url=%2Flogo.png',
      '/_next',
      '/manifest.webmanifest',
      '/sw.js',
    ]) {
      const req = new NextRequest(`http://127.0.0.1:3000${path}`);
      const res = await proxy(req);
      expect(mockCreateServerClient).not.toHaveBeenCalled();
      expect(res.headers.get('cache-control')).toBeNull();
      expect(res.headers.get('pragma')).toBeNull();
      expect(res.headers.get('vary')).toBeNull();
    }
  });
});
