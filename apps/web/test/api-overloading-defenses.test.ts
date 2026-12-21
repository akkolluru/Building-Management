import { APK_RELEASES_URL_PREFIX, getTodayIst } from '@repo/shared';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiAuthModule from '@/lib/api-auth';
import type * as SupabaseClientsModule from '@/lib/supabase/clients';

const {
  mockRequireApiRole,
  mockParseWithGeminiFlash,
  mockCreateAiParseLogViaServiceRole,
  mockAdminRevokeGlobalSignOut,
  mockCreateAnonClient,
  mockCleanupOrphanedStorageObjects,
} = vi.hoisted(() => ({
  mockRequireApiRole: vi.fn(),
  mockParseWithGeminiFlash: vi.fn(),
  mockCreateAiParseLogViaServiceRole: vi.fn(),
  mockAdminRevokeGlobalSignOut: vi.fn(),
  mockCreateAnonClient: vi.fn(),
  mockCleanupOrphanedStorageObjects: vi.fn(),
}));

vi.mock('@/lib/api-auth', async () => {
  const actual = await vi.importActual<typeof ApiAuthModule>('@/lib/api-auth');
  return {
    ...actual,
    requireApiRole: mockRequireApiRole,
  };
});

vi.mock('@/lib/ai/gemini-parser', () => ({
  parseWithGeminiFlash: mockParseWithGeminiFlash,
}));

vi.mock('@/lib/supabase/service-role', () => ({
  createAiParseLogViaServiceRole: mockCreateAiParseLogViaServiceRole,
  adminRevokeGlobalSignOut: mockAdminRevokeGlobalSignOut,
  cleanupOrphanedStorageObjects: mockCleanupOrphanedStorageObjects,
}));

vi.mock('@/lib/supabase/clients', async () => {
  const actual = await vi.importActual<typeof SupabaseClientsModule>('@/lib/supabase/clients');
  return {
    ...actual,
    createAnonClient: mockCreateAnonClient,
  };
});

import {
  maxDuration as revokeUserMaxDuration,
  POST as revokeUserPost,
  resetRevokeUserRateLimitForTest,
} from '@/app/api/admin/revoke-user/route';
import { GET as appVersionGet, resetAppVersionGuardForTest } from '@/app/api/app-version/route';
import { maxDuration as cleanupOrphansMaxDuration } from '@/app/api/cron/cleanup-orphans/route';
import { POST as parseEntryPost } from '@/app/api/parse-entry/route';
import { resetParseEntryGuardsForTest } from '@/lib/ai/parse-entry-orchestrator';
import {
  createConcurrencyGate,
  createSlidingWindowRateLimiter,
  readJsonWithByteLimit,
  resolveExpectedOrigin,
} from '@/lib/api-auth';
import { MAX_SCANNED_OBJECTS_PER_RUN, runOrphanStorageCleanup } from '@/lib/cron/cleanup-orphans';
import { noStoreFetch } from '@/lib/supabase/clients';

const ADMIN_ID = '11111111-1111-4111-8111-111111111111';
const TARGET_USER_ID = '22222222-2222-4222-8222-222222222222';
const TREASURER_ID = '33333333-3333-4333-8333-333333333333';
const TODAY_IST = getTodayIst();

function makeUuid(n: number): string {
  const hex = n.toString(16).padStart(12, '0');
  return `44444444-4444-4444-8444-${hex}`;
}

function makeStreamingRequest(chunks: string[], headers?: HeadersInit): Request {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });

  return new Request('https://app.example.com/api/test', {
    method: 'POST',
    headers,
    body: stream,
    duplex: 'half',
  } as RequestInit);
}

describe('readJsonWithByteLimit', () => {
  it('returns 413 immediately when Content-Length exceeds maxBytes', async () => {
    const req = new Request('https://app.example.com/api/test', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': '2048',
      },
      body: JSON.stringify({ ok: true }),
    });

    const result = await readJsonWithByteLimit(req, 1024);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(413);
      expect(result.response.headers.get('cache-control')).toBe('no-store, private');
      expect(await result.response.json()).toEqual({ error: 'Request body too large.' });
    }
  });

  it('returns 413 when streamed body without Content-Length exceeds maxBytes', async () => {
    const req = makeStreamingRequest(['{"data":"', 'a'.repeat(200), 'b'.repeat(200), '"}'], {
      'content-type': 'application/json',
    });
    expect(req.headers.get('content-length')).toBeNull();

    const result = await readJsonWithByteLimit(req, 128);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(413);
      expect(result.response.headers.get('cache-control')).toBe('no-store, private');
    }
  });

  it('returns 400 on invalid JSON within byte limit', async () => {
    const req = new Request('https://app.example.com/api/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid-json',
    });

    const result = await readJsonWithByteLimit(req, 1024);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(400);
      expect(result.response.headers.get('cache-control')).toBe('no-store, private');
    }
  });

  it('returns 400 on malformed UTF-8 bytes within byte limit', async () => {
    const invalidUtf8 = new Uint8Array([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d]);
    const req = new Request('https://app.example.com/api/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: invalidUtf8,
    });

    const result = await readJsonWithByteLimit(req, 1024);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(400);
      expect(result.response.headers.get('cache-control')).toBe('no-store, private');
      expect(await result.response.json()).toEqual({ error: 'Invalid JSON request body.' });
    }
  });

  it('parses valid JSON within byte limit', async () => {
    const payload = { hello: 'world', count: 42 };
    const serialized = JSON.stringify(payload);
    const req = new Request('https://app.example.com/api/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: serialized,
    });

    const result = await readJsonWithByteLimit<typeof payload>(req, Buffer.byteLength(serialized));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toEqual(payload);
    }
  });
});

describe('createSlidingWindowRateLimiter', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('allows up to maxRequests, blocks with Retry-After, and resets after window elapses', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T00:00:00.000Z'));

    const limiter = createSlidingWindowRateLimiter({
      maxRequests: 3,
      windowMs: 60_000,
      maxKeys: 100,
    });

    expect(limiter.check('user-1')).toEqual({ allowed: true, retryAfterSec: 0 });
    expect(limiter.check('user-1')).toEqual({ allowed: true, retryAfterSec: 0 });
    expect(limiter.check('user-1')).toEqual({ allowed: true, retryAfterSec: 0 });

    const blocked = limiter.check('user-1');
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBeGreaterThanOrEqual(1);
    expect(blocked.retryAfterSec).toBeLessThanOrEqual(60);

    // Different key is unaffected
    expect(limiter.check('user-2')).toEqual({ allowed: true, retryAfterSec: 0 });

    // Advance past window
    vi.advanceTimersByTime(60_001);
    expect(limiter.check('user-1')).toEqual({ allowed: true, retryAfterSec: 0 });
  });

  it('evicts oldest keys when maxKeys bound is reached', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T00:00:00.000Z'));

    const limiter = createSlidingWindowRateLimiter({
      maxRequests: 1,
      windowMs: 60_000,
      maxKeys: 2,
    });

    // Exhaust key-1 and key-2
    expect(limiter.check('key-1').allowed).toBe(true);
    expect(limiter.check('key-1').allowed).toBe(false);
    expect(limiter.check('key-2').allowed).toBe(true);

    // Adding key-3 must evict key-1 (LRU / oldest) to keep map size <= maxKeys
    expect(limiter.check('key-3').allowed).toBe(true);
    // Because key-1 was evicted, checking key-1 again is allowed
    expect(limiter.check('key-1').allowed).toBe(true);
  });
});

describe('createConcurrencyGate', () => {
  it('blocks when maxConcurrentPerKey is exceeded and releases cleanly on cleanup', () => {
    const gate = createConcurrencyGate(2);

    const release1 = gate.tryAcquire('user-1');
    const release2 = gate.tryAcquire('user-1');
    expect(release1).not.toBeNull();
    expect(release2).not.toBeNull();

    // 3rd concurrent acquire for same key is rejected
    expect(gate.tryAcquire('user-1')).toBeNull();

    // Another key is unaffected
    const otherRelease = gate.tryAcquire('user-2');
    expect(otherRelease).not.toBeNull();

    // Releasing once frees a slot; double-calling release is idempotent
    release1?.();
    release1?.();
    const release3 = gate.tryAcquire('user-1');
    expect(release3).not.toBeNull();
    expect(gate.tryAcquire('user-1')).toBeNull();

    release2?.();
    release3?.();
    otherRelease?.();
    expect(gate.tryAcquire('user-1')).not.toBeNull();
  });
});

describe('resolveExpectedOrigin X-Forwarded-Host hardening', () => {
  const originalAppOrigin = process.env.APP_ORIGIN;
  const originalVercelUrl = process.env.VERCEL_URL;

  afterEach(() => {
    if (originalAppOrigin === undefined) {
      delete process.env.APP_ORIGIN;
    } else {
      process.env.APP_ORIGIN = originalAppOrigin;
    }
    if (originalVercelUrl === undefined) {
      delete process.env.VERCEL_URL;
    } else {
      process.env.VERCEL_URL = originalVercelUrl;
    }
  });

  it('rejects arbitrary attacker-spoofed X-Forwarded-Host values', () => {
    delete process.env.APP_ORIGIN;
    delete process.env.VERCEL_URL;

    // Non-loopback request URL with spoofed X-Forwarded-Host
    expect(
      resolveExpectedOrigin(
        new Request('https://ledger.example.com/api/admin/revoke-user', {
          headers: {
            'x-forwarded-host': 'evil.attacker.com',
            'x-forwarded-proto': 'https',
          },
        }),
      ),
    ).toBeNull();

    // Loopback request URL with explicit Host header + spoofed X-Forwarded-Host
    expect(
      resolveExpectedOrigin(
        new Request('http://localhost:3000/api/admin/revoke-user', {
          headers: {
            host: 'localhost:3000',
            'x-forwarded-host': 'evil.attacker.com',
            'x-forwarded-proto': 'https',
          },
        }),
      ),
    ).toBeNull();

    // APP_ORIGIN configured: spoofed host rejected, matching host accepted
    process.env.APP_ORIGIN = 'https://portal.society.in';
    expect(
      resolveExpectedOrigin(
        new Request('http://localhost:3000/auth/callback', {
          headers: {
            'x-forwarded-host': 'evil.attacker.com',
            'x-forwarded-proto': 'https',
          },
        }),
      ),
    ).toBeNull();
    expect(
      resolveExpectedOrigin(
        new Request('http://localhost:3000/auth/callback', {
          headers: {
            'x-forwarded-host': 'portal.society.in',
            'x-forwarded-proto': 'https',
          },
        }),
      ),
    ).toBe('https://portal.society.in');

    // VERCEL_URL configured: matching host accepted
    delete process.env.APP_ORIGIN;
    process.env.VERCEL_URL = 'apt-ledger-preview.vercel.app';
    expect(
      resolveExpectedOrigin(
        new Request('http://localhost:3000/auth/callback', {
          headers: {
            'x-forwarded-host': 'apt-ledger-preview.vercel.app',
            'x-forwarded-proto': 'https',
          },
        }),
      ),
    ).toBe('https://apt-ledger-preview.vercel.app');
  });

  it('rejects loopback X-Forwarded-Host, http downgrade, and spoofed Host in NODE_ENV=production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    try {
      process.env.APP_ORIGIN = 'https://portal.society.in';
      delete process.env.VERCEL_URL;

      // Loopback X-Forwarded-Host must be rejected in production even when request.url is localhost
      expect(
        resolveExpectedOrigin(
          new Request('http://localhost:3000/auth/callback', {
            headers: {
              'x-forwarded-host': 'localhost:9999',
              'x-forwarded-proto': 'https',
            },
          }),
        ),
      ).toBeNull();

      // Protocol downgrade via X-Forwarded-Proto: http must be rejected in production
      expect(
        resolveExpectedOrigin(
          new Request('http://localhost:3000/auth/callback', {
            headers: {
              'x-forwarded-host': 'portal.society.in',
              'x-forwarded-proto': 'http',
            },
          }),
        ),
      ).toBeNull();

      // Spoofed Host header must be rejected when APP_ORIGIN is configured
      expect(
        resolveExpectedOrigin(
          new Request('https://portal.society.in/api/admin/revoke-user', {
            headers: {
              host: 'evil.attacker.com',
            },
          }),
        ),
      ).toBeNull();

      // Legitimate HTTPS production Host / X-Forwarded-Host still succeeds
      expect(
        resolveExpectedOrigin(
          new Request('http://localhost:3000/auth/callback', {
            headers: {
              'x-forwarded-host': 'portal.society.in',
              'x-forwarded-proto': 'https',
            },
          }),
        ),
      ).toBe('https://portal.society.in');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('noStoreFetch timeout wrapper', () => {
  it('attaches cache: no-store and an AbortSignal timeout while honoring caller signal', async () => {
    const capturedInits: RequestInit[] = [];
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (_input, init?: RequestInit) => {
        capturedInits.push(init ?? {});
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });

    try {
      await noStoreFetch('https://supabase.example.com/rest/v1/flats');
      expect(capturedInits[0]?.cache).toBe('no-store');
      expect(capturedInits[0]?.signal).toBeInstanceOf(AbortSignal);
      expect(capturedInits[0]?.signal?.aborted).toBe(false);

      const callerController = new AbortController();
      callerController.abort(new Error('caller cancelled'));
      await noStoreFetch('https://supabase.example.com/rest/v1/flats', {
        signal: callerController.signal,
      });
      expect(capturedInits[1]?.cache).toBe('no-store');
      expect(capturedInits[1]?.signal?.aborted).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('POST /api/parse-entry overloading defenses', () => {
  function createParseEntryMockSupabase() {
    const from = vi.fn((table: string) => {
      if (table === 'app_settings') {
        return {
          select: () => ({
            limit: () => ({
              maybeSingle: vi.fn().mockResolvedValue({
                data: { opening_balance_date: '2026-01-01' },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'ai_parse_logs') {
        return {
          select: (_cols: string, opts?: { head?: boolean }) => {
            if (opts?.head) {
              const chain = {
                eq: () => chain,
                gte: () => chain,
                lt: () => chain,
                then: (resolve: (v: { count: number; error: null }) => unknown) =>
                  Promise.resolve({ count: 0, error: null }).then(resolve),
              };
              return chain;
            }
            return {
              eq: () => ({
                eq: () => ({
                  maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
                }),
              }),
            };
          },
        };
      }
      if (table === 'flats') {
        return {
          select: () => ({
            order: () => ({
              returns: vi.fn().mockResolvedValue({
                data: [{ flat_number: '101' }],
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'categories') {
        return {
          select: () => ({
            eq: () => ({
              neq: () => ({
                order: () => ({
                  returns: vi.fn().mockResolvedValue({
                    data: [{ slug: 'monthly_maintenance', kind: 'credit' }],
                    error: null,
                  }),
                }),
              }),
            }),
          }),
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    });

    return { from };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    resetParseEntryGuardsForTest({ enableBurstLimiterInTest: true });
    mockRequireApiRole.mockResolvedValue({
      ok: true,
      authMethod: 'bearer',
      authUser: { id: TREASURER_ID },
      user: {
        id: TREASURER_ID,
        email: 'treasurer@example.com',
        full_name: 'Treasurer',
        role: 'treasurer',
        flat_id: null,
        revoked_at: null,
      },
      supabase: createParseEntryMockSupabase(),
    });
  });

  afterEach(() => {
    resetParseEntryGuardsForTest();
  });

  it('rejects >16 KB request body with 413 without calling Gemini', async () => {
    const oversizedPayload = JSON.stringify({
      client_request_id: makeUuid(1),
      input_mode: 'text',
      raw_text_input: 'x'.repeat(17 * 1024),
      reference_date_ist: TODAY_IST,
    });

    const res = await parseEntryPost(
      new Request('https://app.example.com/api/parse-entry', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: oversizedPayload,
      }),
    );

    expect(res.status).toBe(413);
    expect(res.headers.get('cache-control')).toBe('no-store, private');
    expect(mockParseWithGeminiFlash).not.toHaveBeenCalled();
  });

  it('blocks concurrent TOCTOU bursts (>2 in-flight per user) with 429 and Retry-After', async () => {
    const resolvers: Array<() => void> = [];
    mockParseWithGeminiFlash.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(() =>
            resolve({
              transcript: 'Flat 101 paid 3500',
              parse_warnings: [],
              entries: [
                {
                  entry_index: 0,
                  type: 'credit',
                  transfer_direction: null,
                  amount_inr: '3500.00',
                  payment_mode: 'upi_bank',
                  category_slug: 'monthly_maintenance',
                  description: 'Flat 101 maintenance',
                  transaction_date: TODAY_IST,
                  flat_number: '101',
                  maintenance_months: [TODAY_IST.slice(0, 7)],
                  confidence: 0.95,
                  ambiguity_notes: null,
                },
              ],
              raw_ai_response: {},
              model_name: 'gemini-2.5-flash',
              latency_ms: 100,
            }),
          );
        }),
    );
    mockCreateAiParseLogViaServiceRole.mockResolvedValue({ id: makeUuid(99) });

    const makeParseReq = (idx: number) =>
      parseEntryPost(
        new Request('https://app.example.com/api/parse-entry', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            client_request_id: makeUuid(idx),
            input_mode: 'text',
            raw_text_input: `Flat 101 paid 3500 #${idx}`,
            reference_date_ist: TODAY_IST,
          }),
        }),
      );

    const p1 = makeParseReq(1);
    const p2 = makeParseReq(2);

    // Wait until both concurrent calls reach Gemini
    await vi.waitFor(() => {
      expect(resolvers).toHaveLength(2);
    });

    // 3rd concurrent request for the same user must be rejected immediately with 429
    const res3 = await makeParseReq(3);
    expect(res3.status).toBe(429);
    expect(Number(res3.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(mockParseWithGeminiFlash).toHaveBeenCalledTimes(2);

    // Complete in-flight calls and verify cleanup releases slots
    for (const resolve of resolvers) {
      resolve();
    }
    const [res1, res2] = await Promise.all([p1, p2]);
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
  });

  it('blocks pre-Gemini burst floods (>10 req/60s per user) with 429 and Retry-After', async () => {
    mockParseWithGeminiFlash.mockResolvedValue({
      transcript: 'Flat 101 paid 3500',
      parse_warnings: [],
      entries: [
        {
          entry_index: 0,
          type: 'credit',
          transfer_direction: null,
          amount_inr: '3500.00',
          payment_mode: 'upi_bank',
          category_slug: 'monthly_maintenance',
          description: 'Flat 101 maintenance',
          transaction_date: TODAY_IST,
          flat_number: '101',
          maintenance_months: [TODAY_IST.slice(0, 7)],
          confidence: 0.95,
          ambiguity_notes: null,
        },
      ],
      raw_ai_response: {},
      model_name: 'gemini-2.5-flash',
      latency_ms: 50,
    });
    mockCreateAiParseLogViaServiceRole.mockResolvedValue({ id: makeUuid(500) });

    for (let i = 1; i <= 10; i += 1) {
      const res = await parseEntryPost(
        new Request('https://app.example.com/api/parse-entry', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            client_request_id: makeUuid(100 + i),
            input_mode: 'text',
            raw_text_input: `Flat 101 paid 3500 #${i}`,
            reference_date_ist: TODAY_IST,
          }),
        }),
      );
      expect(res.status).toBe(200);
    }

    const res11 = await parseEntryPost(
      new Request('https://app.example.com/api/parse-entry', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_request_id: makeUuid(111),
          input_mode: 'text',
          raw_text_input: 'Flat 101 paid 3500 #11',
          reference_date_ist: TODAY_IST,
        }),
      }),
    );
    expect(res11.status).toBe(429);
    expect(Number(res11.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(mockParseWithGeminiFlash).toHaveBeenCalledTimes(10);
  });
});

describe('POST /api/admin/revoke-user overloading defenses', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRevokeUserRateLimitForTest();

    const returns = vi.fn().mockResolvedValue({
      data: {
        id: TARGET_USER_ID,
        email: 'resident@example.com',
        full_name: 'Resident',
        requested_name: null,
        requested_flat_number: null,
        role: 'revoked',
        flat_id: null,
        revoked_at: '2026-12-21T00:00:00Z',
        created_at: '2026-12-01T00:00:00Z',
      },
      error: null,
    });
    const rpc = vi.fn().mockReturnValue({ returns });

    mockRequireApiRole.mockResolvedValue({
      ok: true,
      authMethod: 'bearer',
      authUser: { id: ADMIN_ID },
      user: {
        id: ADMIN_ID,
        email: 'admin@example.com',
        full_name: 'Admin',
        role: 'admin',
        flat_id: null,
        revoked_at: null,
      },
      supabase: { rpc },
    });
    mockAdminRevokeGlobalSignOut.mockResolvedValue(undefined);
  });

  afterEach(() => {
    resetRevokeUserRateLimitForTest();
  });

  it('exports maxDuration = 15', () => {
    expect(revokeUserMaxDuration).toBe(15);
  });

  it('rejects >4 KB body with 413 without calling RPC or signOut', async () => {
    const res = await revokeUserPost(
      new Request('https://app.example.com/api/admin/revoke-user', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          target_user_id: TARGET_USER_ID,
          reason: 'x'.repeat(5 * 1024),
        }),
      }),
    );

    expect(res.status).toBe(413);
    expect(res.headers.get('cache-control')).toBe('no-store, private');
    expect(mockAdminRevokeGlobalSignOut).not.toHaveBeenCalled();
  });

  it('blocks per-admin bursts (>10 req/60s) with 429 and Retry-After', async () => {
    for (let i = 0; i < 10; i += 1) {
      const res = await revokeUserPost(
        new Request('https://app.example.com/api/admin/revoke-user', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            target_user_id: TARGET_USER_ID,
            reason: `Moved out #${i}`,
          }),
        }),
      );
      expect(res.status).toBe(200);
    }

    const res11 = await revokeUserPost(
      new Request('https://app.example.com/api/admin/revoke-user', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          target_user_id: TARGET_USER_ID,
          reason: 'Burst 11',
        }),
      }),
    );

    expect(res11.status).toBe(429);
    expect(Number(res11.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(res11.headers.get('cache-control')).toBe('no-store, private');
    expect(mockAdminRevokeGlobalSignOut).toHaveBeenCalledTimes(10);
  });
});

describe('GET /api/app-version cache & per-IP rate limiting', () => {
  const VALID_RELEASE = {
    latest_apk_version_code: 3,
    latest_apk_version_name: '1.2.0',
    latest_apk_url: `${APK_RELEASES_URL_PREFIX}v1.2.0/apt-ledger-v1.2.0.apk`,
    latest_apk_sha256: 'a'.repeat(64),
    release_notes: 'Release notes',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetAppVersionGuardForTest({ enableCacheInTest: true });

    const maybeSingle = vi.fn().mockResolvedValue({ data: VALID_RELEASE, error: null });
    const eq = vi.fn().mockReturnValue({ maybeSingle });
    const select = vi.fn().mockReturnValue({ eq });
    const from = vi.fn().mockReturnValue({ select });
    mockCreateAnonClient.mockReturnValue({ from });
  });

  afterEach(() => {
    resetAppVersionGuardForTest();
  });

  it('absorbs repeated cache-busting calls via 60s in-memory cache and rate-limits floods per IP', async () => {
    for (let i = 1; i <= 60; i += 1) {
      const res = await appVersionGet(
        new Request(`https://app.example.com/api/app-version?_=${i}`, {
          headers: { 'x-forwarded-for': '203.0.113.10' },
        }),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(VALID_RELEASE);
    }

    // All 60 requests were served from the 1 initial DB read
    expect(mockCreateAnonClient).toHaveBeenCalledTimes(1);

    // 61st request from the same IP is rate-limited with 429 + Retry-After
    const blocked = await appVersionGet(
      new Request('https://app.example.com/api/app-version?_=61', {
        headers: { 'x-forwarded-for': '203.0.113.10' },
      }),
    );
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(blocked.headers.get('cache-control')).toBe('no-store, private');

    // A different IP is still allowed and still hits the warm cache
    const otherIp = await appVersionGet(
      new Request('https://app.example.com/api/app-version?_=1', {
        headers: { 'x-forwarded-for': '203.0.113.11' },
      }),
    );
    expect(otherIp.status).toBe(200);
    expect(mockCreateAnonClient).toHaveBeenCalledTimes(1);
  });

  it('prefers x-vercel-forwarded-for and x-real-ip over spoofed leftmost x-forwarded-for', async () => {
    // Exhaust 60 requests with rotating spoofed leftmost X-Forwarded-For but fixed x-real-ip
    for (let i = 1; i <= 60; i += 1) {
      const res = await appVersionGet(
        new Request(`https://app.example.com/api/app-version?_=real-${i}`, {
          headers: {
            'x-forwarded-for': `198.51.100.${i}, 203.0.113.50`,
            'x-real-ip': '203.0.113.50',
          },
        }),
      );
      expect(res.status).toBe(200);
    }

    // 61st request with a different spoofed leftmost XFF is still blocked under x-real-ip
    const blockedRealIp = await appVersionGet(
      new Request('https://app.example.com/api/app-version?_=real-61', {
        headers: {
          'x-forwarded-for': '198.51.100.250, 203.0.113.50',
          'x-real-ip': '203.0.113.50',
        },
      }),
    );
    expect(blockedRealIp.status).toBe(429);

    // x-vercel-forwarded-for takes precedence over both x-real-ip and x-forwarded-for
    for (let i = 1; i <= 60; i += 1) {
      const res = await appVersionGet(
        new Request(`https://app.example.com/api/app-version?_=vercel-${i}`, {
          headers: {
            'x-forwarded-for': `192.0.2.${i}`,
            'x-real-ip': `198.51.100.${i}`,
            'x-vercel-forwarded-for': '203.0.113.77',
          },
        }),
      );
      expect(res.status).toBe(200);
    }

    const blockedVercelIp = await appVersionGet(
      new Request('https://app.example.com/api/app-version?_=vercel-61', {
        headers: {
          'x-forwarded-for': '192.0.2.250',
          'x-real-ip': '198.51.100.250',
          'x-vercel-forwarded-for': '203.0.113.77',
        },
      }),
    );
    expect(blockedVercelIp.status).toBe(429);

    // Arbitrary non-IP spoofed strings collapse to a single 'unknown' bucket
    for (let i = 1; i <= 60; i += 1) {
      const res = await appVersionGet(
        new Request(`https://app.example.com/api/app-version?_=spoof-${i}`, {
          headers: {
            'x-forwarded-for': `not-an-ip-${i}`,
          },
        }),
      );
      expect(res.status).toBe(200);
    }

    const blockedSpoof = await appVersionGet(
      new Request('https://app.example.com/api/app-version?_=spoof-61', {
        headers: {
          'x-forwarded-for': 'totally-different-invalid-string',
        },
      }),
    );
    expect(blockedSpoof.status).toBe(429);
  });
});

describe('cleanup-orphans maxDuration and scan cap', () => {
  it('exports maxDuration = 30 on the cron route and enforces MAX_SCANNED_OBJECTS_PER_RUN = 1000', async () => {
    expect(cleanupOrphansMaxDuration).toBe(30);
    expect(MAX_SCANNED_OBJECTS_PER_RUN).toBe(1000);

    const now = new Date('2026-12-21T00:00:00.000Z');
    const recentIso = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
    let listCalls = 0;

    const fakeAdminClient = {
      rpc: vi.fn().mockResolvedValue({ data: [], error: null }),
      storage: {
        from: vi.fn(() => ({
          list: vi.fn(async (_prefix: string, opts?: { limit?: number; offset?: number }) => {
            listCalls += 1;
            const limit = opts?.limit ?? 100;
            const offset = opts?.offset ?? 0;
            // Simulate a huge bucket with 5,000 recent objects
            if (offset >= 5_000) {
              return { data: [], error: null };
            }
            const items = Array.from({ length: limit }, (_, idx) => ({
              name: `file-${offset + idx}.jpg`,
              id: `id-${offset + idx}`,
              created_at: recentIso,
            }));
            return { data: items, error: null };
          }),
          remove: vi.fn().mockResolvedValue({ data: [], error: null }),
        })),
      },
    } as unknown as SupabaseClient;

    const summary = await runOrphanStorageCleanup(fakeAdminClient, { now });
    expect(summary.capReached).toBe(true);
    // 1000 scanned objects / 100 per page = exactly 10 list calls (never scans all 5,000)
    expect(listCalls).toBe(10);
  });
});
