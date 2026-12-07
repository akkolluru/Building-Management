import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockCreateCallerBearerClient, mockCreateServerCookieClient } = vi.hoisted(() => ({
  mockCreateCallerBearerClient: vi.fn(),
  mockCreateServerCookieClient: vi.fn(),
}));

vi.mock('@/lib/supabase/clients', () => ({
  createCallerBearerClient: mockCreateCallerBearerClient,
  createServerCookieClient: mockCreateServerCookieClient,
}));

import {
  jsonNoStore,
  requireApiRole,
  resolveExpectedOrigin,
  verifyCronSecret,
  verifySameOrigin,
} from '@/lib/api-auth';

describe('jsonNoStore', () => {
  it('sets strict no-store cache headers and preserves status', async () => {
    const res = jsonNoStore({ ok: true }, { status: 201, headers: { 'X-Custom': 'yes' } });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store, private');
    expect(res.headers.get('pragma')).toBe('no-cache');
    expect(res.headers.get('vary')).toBe('Authorization, Cookie');
    expect(res.headers.get('x-custom')).toBe('yes');
    expect(await res.json()).toEqual({ ok: true });
  });
});

describe('verifyCronSecret', () => {
  const originalCronSecret = process.env.CRON_SECRET;

  afterEach(() => {
    if (originalCronSecret === undefined) {
      delete process.env.CRON_SECRET;
    } else {
      process.env.CRON_SECRET = originalCronSecret;
    }
  });

  it('fails closed when CRON_SECRET is missing or whitespace-only', () => {
    delete process.env.CRON_SECRET;
    const req = new Request('https://example.com/api/health', {
      headers: { authorization: 'Bearer anything' },
    });
    expect(verifyCronSecret(req)).toBe(false);

    process.env.CRON_SECRET = '   ';
    expect(verifyCronSecret(req)).toBe(false);
  });

  it('rejects missing, non-Bearer, empty-token, and mismatched Authorization headers', () => {
    process.env.CRON_SECRET = 'super-secret-cron-value-123';

    expect(verifyCronSecret(new Request('https://example.com/api/health'))).toBe(false);
    expect(
      verifyCronSecret(
        new Request('https://example.com/api/health', {
          headers: { authorization: 'Basic super-secret-cron-value-123' },
        }),
      ),
    ).toBe(false);
    expect(
      verifyCronSecret(
        new Request('https://example.com/api/health', {
          headers: { authorization: 'Bearer   ' },
        }),
      ),
    ).toBe(false);
    expect(
      verifyCronSecret(
        new Request('https://example.com/api/health', {
          headers: { authorization: 'Bearer wrong-secret-different-length' },
        }),
      ),
    ).toBe(false);
    expect(
      verifyCronSecret(
        new Request('https://example.com/api/health', {
          headers: { authorization: 'Bearer super-secret-cron-value-124' },
        }),
      ),
    ).toBe(false);
  });

  it('accepts an exact Bearer CRON_SECRET match', () => {
    process.env.CRON_SECRET = 'super-secret-cron-value-123';

    expect(
      verifyCronSecret(
        new Request('https://example.com/api/health', {
          headers: { authorization: 'Bearer super-secret-cron-value-123' },
        }),
      ),
    ).toBe(true);
    expect(
      verifyCronSecret(
        new Request('https://example.com/api/health', {
          headers: { authorization: 'bearer super-secret-cron-value-123' },
        }),
      ),
    ).toBe(true);
  });
});

describe('verifySameOrigin', () => {
  it('rejects cross-origin Origin on GET and POST (even with Bearer token) with 403 no-store', async () => {
    const getCrossOrigin = new Request('https://app.example.com/api/data', {
      method: 'GET',
      headers: {
        host: 'app.example.com',
        origin: 'https://evil.example',
      },
    });
    const getRes = verifySameOrigin(getCrossOrigin);
    expect(getRes?.status).toBe(403);
    expect(getRes?.headers.get('cache-control')).toBe('no-store, private');

    const postCrossOriginWithBearer = new Request('https://app.example.com/api/admin/revoke-user', {
      method: 'POST',
      headers: {
        host: 'app.example.com',
        origin: 'https://evil.example',
        authorization: 'Bearer valid.jwt.token',
      },
    });
    const postRes = verifySameOrigin(postCrossOriginWithBearer);
    expect(postRes?.status).toBe(403);
  });

  it('rejects opaque Origin: null, malformed Origin, and Sec-Fetch-Site: cross-site', () => {
    expect(
      verifySameOrigin(
        new Request('https://app.example.com/api/x', {
          method: 'POST',
          headers: { host: 'app.example.com', origin: 'null' },
        }),
      )?.status,
    ).toBe(403);

    expect(
      verifySameOrigin(
        new Request('https://app.example.com/api/x', {
          method: 'POST',
          headers: { host: 'app.example.com', origin: 'not-a-url' },
        }),
      )?.status,
    ).toBe(403);

    expect(
      verifySameOrigin(
        new Request('https://app.example.com/api/x', {
          method: 'GET',
          headers: { host: 'app.example.com', 'sec-fetch-site': 'cross-site' },
        }),
      )?.status,
    ).toBe(403);
  });

  it('requires matching Origin on state-changing cookie requests', () => {
    const cookiePostMissingOrigin = new Request('https://app.example.com/api/admin/revoke-user', {
      method: 'POST',
      headers: {
        host: 'app.example.com',
        cookie: 'sb-project-auth-token=abc',
      },
    });
    expect(verifySameOrigin(cookiePostMissingOrigin)?.status).toBe(403);

    const cookiePostSameOrigin = new Request('https://app.example.com/api/admin/revoke-user', {
      method: 'POST',
      headers: {
        'x-forwarded-host': 'app.example.com',
        'x-forwarded-proto': 'https',
        origin: 'https://app.example.com',
        cookie: 'sb-project-auth-token=abc',
      },
    });
    expect(verifySameOrigin(cookiePostSameOrigin)).toBeNull();
  });

  it('allows GET with cookie without Origin and POST with Bearer without Origin', () => {
    expect(
      verifySameOrigin(
        new Request('https://app.example.com/api/me', {
          method: 'GET',
          headers: { host: 'app.example.com', cookie: 'sb-project-auth-token=abc' },
        }),
      ),
    ).toBeNull();

    expect(
      verifySameOrigin(
        new Request('https://app.example.com/api/admin/revoke-user', {
          method: 'POST',
          headers: { host: 'app.example.com', authorization: 'Bearer jwt.token.here' },
        }),
      ),
    ).toBeNull();
  });

  it('rejects subdomain spoofs, scheme mismatches, path/userinfo Origins, and unsafe host characters', () => {
    // Subdomain spoof
    expect(
      verifySameOrigin(
        new Request('https://app.example.com/api/admin/revoke-user', {
          method: 'POST',
          headers: {
            host: 'app.example.com',
            origin: 'https://app.example.com.evil.com',
          },
        }),
      )?.status,
    ).toBe(403);

    // Scheme mismatch (http Origin against https forwarded proto, and https Origin against http Host)
    expect(
      verifySameOrigin(
        new Request('https://app.example.com/api/admin/revoke-user', {
          method: 'POST',
          headers: {
            'x-forwarded-host': 'app.example.com',
            'x-forwarded-proto': 'https',
            origin: 'http://app.example.com',
          },
        }),
      )?.status,
    ).toBe(403);
    expect(
      verifySameOrigin(
        new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:3000',
            origin: 'https://127.0.0.1:3000',
          },
        }),
      )?.status,
    ).toBe(403);

    // Malformed Origin with path, trailing slash, or userinfo
    for (const badOrigin of [
      'https://app.example.com/path',
      'https://app.example.com/',
      'https://user:pass@app.example.com',
      'https://user@app.example.com',
    ]) {
      expect(
        verifySameOrigin(
          new Request('https://app.example.com/api/admin/revoke-user', {
            method: 'POST',
            headers: {
              host: 'app.example.com',
              origin: badOrigin,
            },
          }),
        )?.status,
      ).toBe(403);
    }

    // Host / x-forwarded-host containing \, @, /, ?, #, or whitespace
    for (const badHost of [
      '127.0.0.1\\evil',
      'evil.com\\127.0.0.1:3000',
      'user@app.example.com',
      'app.example.com/evil',
      'app.example.com?x=1',
      'app.example.com#frag',
      'app.example.com evil.com',
    ]) {
      expect(
        verifySameOrigin(
          new Request('https://app.example.com/api/admin/revoke-user', {
            method: 'POST',
            headers: {
              host: badHost,
              origin: 'https://app.example.com',
            },
          }),
        )?.status,
      ).toBe(403);
      expect(
        verifySameOrigin(
          new Request('https://app.example.com/api/admin/revoke-user', {
            method: 'POST',
            headers: {
              'x-forwarded-host': badHost,
              'x-forwarded-proto': 'https',
              origin: 'https://app.example.com',
            },
          }),
        )?.status,
      ).toBe(403);
    }
  });

  it('handles multi-value x-forwarded-host, Sec-Fetch-Site on cookie mutations, and HEAD cookies', () => {
    // Multi-value x-forwarded-host: first hop wins cleanly, second hop cannot be spoofed
    expect(
      verifySameOrigin(
        new Request('https://app.example.com/api/admin/revoke-user', {
          method: 'POST',
          headers: {
            'x-forwarded-host': 'app.example.com, evil.com',
            'x-forwarded-proto': 'https',
            origin: 'https://app.example.com',
            cookie: 'sb-auth=1',
          },
        }),
      ),
    ).toBeNull();

    expect(
      verifySameOrigin(
        new Request('https://app.example.com/api/admin/revoke-user', {
          method: 'POST',
          headers: {
            'x-forwarded-host': 'app.example.com, evil.com',
            'x-forwarded-proto': 'https',
            origin: 'https://evil.com',
            cookie: 'sb-auth=1',
          },
        }),
      )?.status,
    ).toBe(403);

    expect(
      verifySameOrigin(
        new Request('https://app.example.com/api/admin/revoke-user', {
          method: 'POST',
          headers: {
            'x-forwarded-host': 'evil.com, app.example.com',
            'x-forwarded-proto': 'https',
            origin: 'https://app.example.com',
            cookie: 'sb-auth=1',
          },
        }),
      )?.status,
    ).toBe(403);

    // Sec-Fetch-Site: cross-site and same-site rejected on cookie-auth POST
    expect(
      verifySameOrigin(
        new Request('https://app.example.com/api/admin/revoke-user', {
          method: 'POST',
          headers: {
            host: 'app.example.com',
            origin: 'https://app.example.com',
            cookie: 'sb-auth=1',
            'sec-fetch-site': 'cross-site',
          },
        }),
      )?.status,
    ).toBe(403);

    expect(
      verifySameOrigin(
        new Request('https://app.example.com/api/admin/revoke-user', {
          method: 'POST',
          headers: {
            host: 'app.example.com',
            origin: 'https://app.example.com',
            cookie: 'sb-auth=1',
            'sec-fetch-site': 'same-site',
          },
        }),
      )?.status,
    ).toBe(403);

    // HEAD cookie behavior mirrors GET (safe read without Origin allowed; cross-origin rejected)
    expect(
      verifySameOrigin(
        new Request('https://app.example.com/api/me', {
          method: 'HEAD',
          headers: {
            host: 'app.example.com',
            cookie: 'sb-auth=1',
          },
        }),
      ),
    ).toBeNull();

    expect(
      verifySameOrigin(
        new Request('https://app.example.com/api/me', {
          method: 'HEAD',
          headers: {
            host: 'app.example.com',
            origin: 'https://evil.com',
            cookie: 'sb-auth=1',
          },
        }),
      )?.status,
    ).toBe(403);
  });

  it('rejects backslash authority-splitting Host and X-Forwarded-Host headers even when Origin matches split prefix', () => {
    const cases = [
      {
        label: 'Host: 127.0.0.1\\evil',
        requestUrl: 'http://127.0.0.1:3000/api/admin/revoke-user',
        headers: {
          host: '127.0.0.1\\evil',
          origin: 'http://127.0.0.1',
        },
      },
      {
        label: 'Host: evil.com\\127.0.0.1:3000',
        requestUrl: 'http://127.0.0.1:3000/api/admin/revoke-user',
        headers: {
          host: 'evil.com\\127.0.0.1:3000',
          origin: 'http://evil.com',
        },
      },
      {
        label: 'X-Forwarded-Host: 127.0.0.1\\evil (https)',
        requestUrl: 'http://127.0.0.1:3000/api/admin/revoke-user',
        headers: {
          'x-forwarded-host': '127.0.0.1\\evil',
          'x-forwarded-proto': 'https',
          origin: 'https://127.0.0.1',
        },
      },
      {
        label: 'X-Forwarded-Host: 127.0.0.1\\evil (http)',
        requestUrl: 'http://127.0.0.1:3000/api/admin/revoke-user',
        headers: {
          'x-forwarded-host': '127.0.0.1\\evil',
          origin: 'http://127.0.0.1',
        },
      },
    ];

    for (const testCase of cases) {
      const req = new Request(testCase.requestUrl, {
        method: 'POST',
        headers: testCase.headers,
      });
      expect(resolveExpectedOrigin(req), testCase.label).toBeNull();
      const res = verifySameOrigin(req);
      expect(res?.status, testCase.label).toBe(403);
      expect(res?.headers.get('cache-control'), testCase.label).toBe('no-store, private');
    }

    // Valid host[:port] and IPv6 host headers continue to resolve cleanly
    expect(
      resolveExpectedOrigin(
        new Request('http://localhost:3000/api/me', {
          headers: { host: '127.0.0.1:3000' },
        }),
      ),
    ).toBe('http://127.0.0.1:3000');
    expect(
      resolveExpectedOrigin(
        new Request('http://localhost:3000/api/me', {
          headers: { host: '[::1]:3000' },
        }),
      ),
    ).toBe('http://[::1]:3000');
  });
});

describe('requireApiRole', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function makeMockSupabase({
    authUser = { id: '11111111-1111-1111-1111-111111111111', email: 'user@example.com' } as {
      id: string;
      email: string;
    } | null,
    authError = null as { message: string } | null,
    userRow = null as Record<string, unknown> | null,
    userError = null as { code?: string; message: string } | null,
  }) {
    const maybeSingle = vi.fn().mockResolvedValue({ data: userRow, error: userError });
    const eq = vi.fn().mockReturnValue({ maybeSingle });
    const select = vi.fn().mockReturnValue({ eq });
    const from = vi.fn().mockReturnValue({ select });
    const getUser = vi.fn().mockResolvedValue({
      data: { user: authUser },
      error: authError,
    });
    return {
      client: { auth: { getUser }, from },
      spies: { getUser, from, select, eq, maybeSingle },
    };
  }

  it('returns 401 when neither Bearer token nor valid cookie session exists', async () => {
    const { client } = makeMockSupabase({ authUser: null, authError: { message: 'No session' } });
    mockCreateServerCookieClient.mockResolvedValue(client);

    const req = new Request('http://127.0.0.1:3000/api/admin/revoke-user', { method: 'POST' });
    const result = await requireApiRole(req, ['admin']);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(401);
      expect(result.response.headers.get('cache-control')).toBe('no-store, private');
    }
  });

  it('returns 401 for malformed or invalid Bearer tokens without falling back to cookies', async () => {
    const malformedReq = new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
      method: 'POST',
      headers: { authorization: 'Basic abc' },
    });
    const malformedRes = await requireApiRole(malformedReq, ['admin']);
    expect(malformedRes.ok).toBe(false);
    if (!malformedRes.ok) {
      expect(malformedRes.response.status).toBe(401);
    }
    expect(mockCreateServerCookieClient).not.toHaveBeenCalled();

    const { client } = makeMockSupabase({ authUser: null, authError: { message: 'Invalid JWT' } });
    mockCreateCallerBearerClient.mockReturnValue(client);
    const badJwtReq = new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
      method: 'POST',
      headers: { authorization: 'Bearer expired.jwt' },
    });
    const badJwtRes = await requireApiRole(badJwtReq, ['admin']);
    expect(badJwtRes.ok).toBe(false);
    if (!badJwtRes.ok) {
      expect(badJwtRes.response.status).toBe(401);
    }
  });

  it('returns 403 when public.users row is missing, revoked, or has a disallowed role', async () => {
    for (const userRow of [
      null,
      {
        id: '11111111-1111-1111-1111-111111111111',
        email: 'u@example.com',
        full_name: 'Pending',
        role: 'pending',
        flat_id: null,
        revoked_at: null,
      },
      {
        id: '11111111-1111-1111-1111-111111111111',
        email: 'u@example.com',
        full_name: 'Member',
        role: 'member',
        flat_id: '22222222-2222-2222-2222-222222222222',
        revoked_at: null,
      },
      {
        id: '11111111-1111-1111-1111-111111111111',
        email: 'u@example.com',
        full_name: 'Treasurer',
        role: 'treasurer',
        flat_id: '22222222-2222-2222-2222-222222222222',
        revoked_at: null,
      },
      {
        id: '11111111-1111-1111-1111-111111111111',
        email: 'u@example.com',
        full_name: 'Revoked',
        role: 'revoked',
        flat_id: null,
        revoked_at: '2026-12-01T00:00:00Z',
      },
    ]) {
      const { client } = makeMockSupabase({ userRow });
      mockCreateCallerBearerClient.mockReturnValue(client);

      const req = new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
        method: 'POST',
        headers: { authorization: 'Bearer valid.jwt' },
      });
      const res = await requireApiRole(req, ['admin']);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.response.status).toBe(403);
        expect(res.response.headers.get('cache-control')).toBe('no-store, private');
      }
    }
  });

  it('returns 200 ok:true for valid Bearer admin and validates token via auth.getUser(token)', async () => {
    const adminRow = {
      id: '11111111-1111-1111-1111-111111111111',
      email: 'admin@example.com',
      full_name: 'Admin User',
      role: 'admin',
      flat_id: null,
      revoked_at: null,
    };
    const { client, spies } = makeMockSupabase({ userRow: adminRow });
    mockCreateCallerBearerClient.mockReturnValue(client);

    const req = new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
      method: 'POST',
      headers: { authorization: 'Bearer valid.admin.jwt' },
    });
    const res = await requireApiRole(req, ['admin']);

    expect(spies.getUser).toHaveBeenCalledWith('valid.admin.jwt');
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.authMethod).toBe('bearer');
      expect(res.user).toEqual(adminRow);
    }
  });

  it('rejects cookie-authenticated POST without Origin even if Cookie header is omitted, and accepts matching Origin', async () => {
    const adminRow = {
      id: '11111111-1111-1111-1111-111111111111',
      email: 'admin@example.com',
      full_name: 'Admin User',
      role: 'admin',
      flat_id: null,
      revoked_at: null,
    };
    const { client } = makeMockSupabase({ userRow: adminRow });
    mockCreateServerCookieClient.mockResolvedValue(client);

    const noOriginReq = new Request('https://app.example.com/api/admin/revoke-user', {
      method: 'POST',
      headers: { host: 'app.example.com' },
    });
    const noOriginRes = await requireApiRole(noOriginReq, ['admin']);
    expect(noOriginRes.ok).toBe(false);
    if (!noOriginRes.ok) {
      expect(noOriginRes.response.status).toBe(403);
    }

    const sameOriginReq = new Request('https://app.example.com/api/admin/revoke-user', {
      method: 'POST',
      headers: {
        host: 'app.example.com',
        origin: 'https://app.example.com',
        cookie: 'sb-auth=1',
      },
    });
    const sameOriginRes = await requireApiRole(sameOriginReq, ['admin']);
    expect(sameOriginRes.ok).toBe(true);
    if (sameOriginRes.ok) {
      expect(sameOriginRes.authMethod).toBe('cookie');
    }
  });

  it('maps unexpected public.users DB query errors to 500 and SQLSTATE 42501 to 403', async () => {
    const { client: dbErrorClient } = makeMockSupabase({
      userError: { code: '08006', message: 'connection failure' },
    });
    mockCreateCallerBearerClient.mockReturnValue(dbErrorClient);

    const dbErrRes = await requireApiRole(
      new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
        method: 'POST',
        headers: { authorization: 'Bearer valid.jwt' },
      }),
      ['admin'],
    );
    expect(dbErrRes.ok).toBe(false);
    if (!dbErrRes.ok) {
      expect(dbErrRes.response.status).toBe(500);
      expect(dbErrRes.response.headers.get('cache-control')).toBe('no-store, private');
    }

    const { client: rlsErrorClient } = makeMockSupabase({
      userError: { code: '42501', message: 'permission denied' },
    });
    mockCreateCallerBearerClient.mockReturnValue(rlsErrorClient);

    const rlsErrRes = await requireApiRole(
      new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
        method: 'POST',
        headers: { authorization: 'Bearer valid.jwt' },
      }),
      ['admin'],
    );
    expect(rlsErrRes.ok).toBe(false);
    if (!rlsErrRes.ok) {
      expect(rlsErrRes.response.status).toBe(403);
      expect(rlsErrRes.response.headers.get('cache-control')).toBe('no-store, private');
    }
  });
});
