import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockProbeDatabaseHealth } = vi.hoisted(() => ({
  mockProbeDatabaseHealth: vi.fn(),
}));

vi.mock('@/lib/supabase/service-role', () => ({
  probeDatabaseHealth: mockProbeDatabaseHealth,
}));

import { dynamic, GET } from '@/app/api/health/route';

describe('GET /api/health route unit tests', () => {
  const originalCronSecret = process.env.CRON_SECRET;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = 'test-cron-secret-value-2026';
  });

  afterEach(() => {
    if (originalCronSecret === undefined) {
      delete process.env.CRON_SECRET;
    } else {
      process.env.CRON_SECRET = originalCronSecret;
    }
  });

  it('declares dynamic = force-dynamic', () => {
    expect(dynamic).toBe('force-dynamic');
  });

  it('returns 401 with Cache-Control no-store on missing, malformed, or wrong Bearer secret without probing DB', async () => {
    const unauthorizedRequests = [
      new Request('https://example.com/api/health'),
      new Request('https://example.com/api/health', {
        headers: { authorization: 'Basic test-cron-secret-value-2026' },
      }),
      new Request('https://example.com/api/health', {
        headers: { authorization: 'Bearer   ' },
      }),
      new Request('https://example.com/api/health', {
        headers: { authorization: 'Bearer wrong-secret' },
      }),
      new Request('https://example.com/api/health', {
        headers: { authorization: 'Bearer test-cron-secret-value-2027' },
      }),
    ];

    for (const req of unauthorizedRequests) {
      const res = await GET(req);
      expect(res.status).toBe(401);
      expect(res.headers.get('cache-control')).toContain('no-store');
      expect(await res.json()).toEqual({ ok: false, error: 'Unauthorized' });
    }

    expect(mockProbeDatabaseHealth).not.toHaveBeenCalled();
  });

  it('fails closed with 401 when CRON_SECRET env var is unset', async () => {
    delete process.env.CRON_SECRET;

    const res = await GET(
      new Request('https://example.com/api/health', {
        headers: { authorization: 'Bearer anything' },
      }),
    );

    expect(res.status).toBe(401);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(mockProbeDatabaseHealth).not.toHaveBeenCalled();
  });

  it('returns 200 { ok: true } with Cache-Control no-store when Bearer secret is valid and DB probe succeeds', async () => {
    mockProbeDatabaseHealth.mockResolvedValue(undefined);

    const res = await GET(
      new Request('https://example.com/api/health', {
        headers: { authorization: 'Bearer test-cron-secret-value-2026' },
      }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(await res.json()).toEqual({ ok: true });
    expect(mockProbeDatabaseHealth).toHaveBeenCalledTimes(1);
  });

  it('returns 500 { ok: false, error } with Cache-Control no-store on DB probe failure without leaking internals', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mockProbeDatabaseHealth.mockRejectedValue(
        new Error('Database health probe failed: password auth failed for postgres://secret'),
      );

      const res = await GET(
        new Request('https://example.com/api/health', {
          headers: { authorization: 'Bearer test-cron-secret-value-2026' },
        }),
      );
      const body = await res.json();

      expect(res.status).toBe(500);
      expect(res.headers.get('cache-control')).toContain('no-store');
      expect(body).toEqual({ ok: false, error: 'Database health check failed.' });
      expect(JSON.stringify(body)).not.toContain('postgres://');
      expect(mockProbeDatabaseHealth).toHaveBeenCalledTimes(1);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
