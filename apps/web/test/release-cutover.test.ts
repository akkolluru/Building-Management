import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  REQUIRED_PROD_ENV_KEYS,
  normalizeEndpointPath,
  runProductionCutoverChecks,
  validateRequiredEnvChecklist,
  validateVercelConfig,
  verifyAppVersionEndpoint,
  verifyCronEndpoint,
} from '../../../scripts/release/verify-prod-cutover.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../../..');

function createJsonResponse(
  body: unknown,
  init: { status: number; headers?: Record<string, string> },
): Response {
  const headers = new Headers(init.headers);
  if (!headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  return new Response(JSON.stringify(body), {
    status: init.status,
    headers,
  });
}

function buildCompleteEnv(): Record<string, string> {
  return {
    NEXT_PUBLIC_SUPABASE_URL: 'https://prod-mumbai.supabase.co',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key-secret-marker-123',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-secret-marker-456',
    GEMINI_API_KEY: 'gemini-api-secret-marker-789',
    GEMINI_MODEL: 'gemini-3.5-flash-lite',
    GEMINI_FALLBACK_MODEL: 'gemini-flash-lite-latest',
    CRON_SECRET: 'cron-secret-marker-000',
  };
}

const VALID_APP_VERSION_PAYLOAD = {
  latest_apk_version_code: 2,
  latest_apk_version_name: '1.1.0',
  latest_apk_url:
    'https://github.com/akkolluru/Building-Management/releases/download/v1.1.0/apt-ledger-v1.1.0.apk',
  latest_apk_sha256: 'a'.repeat(64),
  release_notes: 'Production release build.',
};

describe('REL-01 production cutover verification', () => {
  describe('validateVercelConfig', () => {
    it('passes against the real repository vercel.json', () => {
      const raw = readFileSync(path.join(REPO_ROOT, 'vercel.json'), 'utf8');
      const repoVercelJson: unknown = JSON.parse(raw);

      const result = validateVercelConfig(repoVercelJson);

      expect(result.ok).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.regions).toContain('bom1');
      expect(result.cronPaths).toContain('/api/health');
      expect(result.cronPaths).toContain('/api/cron/cleanup-orphans');
    });

    it('fails when bom1 region is missing', () => {
      const result = validateVercelConfig({
        regions: ['iad1'],
        crons: [
          { path: '/api/health', schedule: '0 4 */3 * *' },
          { path: '/api/cron/cleanup-orphans', schedule: '0 3 */3 * *' },
        ],
      });

      expect(result.ok).toBe(false);
      expect(result.errors).toContain('vercel.json "regions" must include "bom1".');
    });

    it('fails when /api/health or /api/cron/cleanup-orphans cron slot is missing', () => {
      const missingCleanup = validateVercelConfig({
        regions: ['bom1'],
        crons: [{ path: '/api/health', schedule: '0 4 */3 * *' }],
      });
      expect(missingCleanup.ok).toBe(false);
      expect(missingCleanup.errors).toContain(
        'vercel.json "crons" must include "/api/cron/cleanup-orphans".',
      );

      const missingHealth = validateVercelConfig({
        regions: ['bom1'],
        crons: [{ path: '/api/cron/cleanup-orphans', schedule: '0 3 */3 * *' }],
      });
      expect(missingHealth.ok).toBe(false);
      expect(missingHealth.errors).toContain('vercel.json "crons" must include "/api/health".');
    });

    it('fails on malformed non-object vercel.json input', () => {
      expect(validateVercelConfig(null).ok).toBe(false);
      expect(validateVercelConfig([]).ok).toBe(false);
    });
  });

  describe('validateRequiredEnvChecklist', () => {
    it('passes when all 7 required env vars are present and never exposes secret values', () => {
      const env = buildCompleteEnv();
      const result = validateRequiredEnvChecklist(env);

      expect(result.ok).toBe(true);
      expect(result.missing).toEqual([]);
      expect(result.present).toEqual([...REQUIRED_PROD_ENV_KEYS]);

      const serialized = JSON.stringify(result);
      for (const value of Object.values(env)) {
        expect(serialized).not.toContain(value);
      }
    });

    it('reports missing or whitespace-only keys without exposing present secret values', () => {
      const env: Record<string, string | undefined> = {
        NEXT_PUBLIC_SUPABASE_URL: 'https://prod-mumbai.supabase.co',
        NEXT_PUBLIC_SUPABASE_ANON_KEY: 'super-secret-anon-value',
        SUPABASE_SERVICE_ROLE_KEY: '   ',
        GEMINI_API_KEY: 'super-secret-gemini-value',
        GEMINI_MODEL: 'gemini-3.5-flash-lite',
      };

      const result = validateRequiredEnvChecklist(env);

      expect(result.ok).toBe(false);
      expect(result.present).toEqual([
        'NEXT_PUBLIC_SUPABASE_URL',
        'NEXT_PUBLIC_SUPABASE_ANON_KEY',
        'GEMINI_API_KEY',
        'GEMINI_MODEL',
      ]);
      expect(result.missing).toEqual([
        'SUPABASE_SERVICE_ROLE_KEY',
        'GEMINI_FALLBACK_MODEL',
        'CRON_SECRET',
      ]);

      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain('super-secret-anon-value');
      expect(serialized).not.toContain('super-secret-gemini-value');
      expect(serialized).not.toContain('https://prod-mumbai.supabase.co');
    });
  });

  describe('verifyCronEndpoint', () => {
    it('passes when unauthenticated request returns 401 and Bearer auth request returns 200 { ok: true }', async () => {
      const cronSecret = 'prod-cron-secret-value-2026';
      const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
        const headers = new Headers(init?.headers);
        const auth = headers.get('authorization');
        if (!auth) {
          return createJsonResponse({ ok: false, error: 'Unauthorized' }, { status: 401 });
        }
        if (auth === `Bearer ${cronSecret}`) {
          return createJsonResponse({ ok: true }, { status: 200 });
        }
        return createJsonResponse({ ok: false }, { status: 403 });
      });

      const result = await verifyCronEndpoint({
        baseUrl: 'https://app.example.com',
        path: '/api/health',
        cronSecret,
        fetchImpl: fetchMock,
      });

      expect(result).toEqual({
        ok: true,
        path: '/api/health',
        unauthenticatedStatus: 401,
        authenticatedStatus: 200,
        error: null,
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('fails if unauthenticated request returns 200', async () => {
      const fetchMock = vi.fn<typeof fetch>(async () =>
        createJsonResponse({ ok: true }, { status: 200 }),
      );

      const result = await verifyCronEndpoint({
        baseUrl: 'https://app.example.com',
        path: '/api/cron/cleanup-orphans',
        cronSecret: 'prod-cron-secret-value-2026',
        fetchImpl: fetchMock,
      });

      expect(result.ok).toBe(false);
      expect(result.unauthenticatedStatus).toBe(200);
      expect(result.authenticatedStatus).toBeNull();
      expect(result.error).toContain('Expected unauthenticated GET /api/cron/cleanup-orphans');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('fails if authenticated request returns 500 or ok !== true', async () => {
      const cronSecret = 'prod-cron-secret-value-2026';
      const fetch500 = vi.fn<typeof fetch>(async (_input, init) => {
        const auth = new Headers(init?.headers).get('authorization');
        if (!auth) {
          return createJsonResponse({ ok: false }, { status: 401 });
        }
        return createJsonResponse({ ok: false, error: 'DB down' }, { status: 500 });
      });

      const res500 = await verifyCronEndpoint({
        baseUrl: 'https://app.example.com',
        path: '/api/health',
        cronSecret,
        fetchImpl: fetch500,
      });

      expect(res500.ok).toBe(false);
      expect(res500.unauthenticatedStatus).toBe(401);
      expect(res500.authenticatedStatus).toBe(500);
      expect(JSON.stringify(res500)).not.toContain(cronSecret);

      const fetchOkFalse = vi.fn<typeof fetch>(async (_input, init) => {
        const auth = new Headers(init?.headers).get('authorization');
        if (!auth) {
          return createJsonResponse({ ok: false }, { status: 401 });
        }
        return createJsonResponse({ ok: false }, { status: 200 });
      });

      const resOkFalse = await verifyCronEndpoint({
        baseUrl: 'https://app.example.com',
        path: '/api/health',
        cronSecret,
        fetchImpl: fetchOkFalse,
      });

      expect(resOkFalse.ok).toBe(false);
      expect(resOkFalse.error).toContain('ok: true');
    });

    it('redacts cronSecret if fetch throws an error mentioning the secret', async () => {
      const cronSecret = 'super-sensitive-cron-token';
      const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
        const auth = new Headers(init?.headers).get('authorization');
        if (!auth) {
          return createJsonResponse({ ok: false }, { status: 401 });
        }
        throw new Error(`Request failed with token ${cronSecret}`);
      });

      const result = await verifyCronEndpoint({
        baseUrl: 'https://app.example.com',
        path: '/api/health',
        cronSecret,
        fetchImpl: fetchMock,
      });

      expect(result.ok).toBe(false);
      expect(result.error).toContain('[REDACTED]');
      expect(JSON.stringify(result)).not.toContain(cronSecret);
    });

    it('rejects protocol-relative paths in normalizeEndpointPath and verifyCronEndpoint without calling fetch', async () => {
      expect(() => normalizeEndpointPath('//evil.example.com/steal')).toThrow(/protocol-relative/);
      expect(() => normalizeEndpointPath('///evil.example.com')).toThrow(/protocol-relative/);

      const fetchMock = vi.fn<typeof fetch>();
      const result = await verifyCronEndpoint({
        baseUrl: 'https://app.example.com',
        path: '//evil.example.com/steal',
        cronSecret: 'prod-cron-secret-value-2026',
        fetchImpl: fetchMock,
      });

      expect(result.ok).toBe(false);
      expect(result.error).toContain('protocol-relative');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('passes redirect: manual on authenticated CRON_SECRET requests and fails on redirects', async () => {
      const cronSecret = 'prod-cron-secret-value-2026';
      const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
        const auth = new Headers(init?.headers).get('authorization');
        if (!auth) {
          return createJsonResponse({ ok: false }, { status: 401 });
        }
        expect(init?.redirect).toBe('manual');
        return new Response(null, {
          status: 302,
          headers: { location: 'https://attacker.example.com/collect' },
        });
      });

      const result = await verifyCronEndpoint({
        baseUrl: 'https://app.example.com',
        path: '/api/health',
        cronSecret,
        fetchImpl: fetchMock,
      });

      expect(result.ok).toBe(false);
      expect(result.authenticatedStatus).toBe(302);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  describe('verifyAppVersionEndpoint', () => {
    it('passes on valid release payload with Cache-Control header', async () => {
      const fetchMock = vi.fn<typeof fetch>(async () =>
        createJsonResponse(VALID_APP_VERSION_PAYLOAD, {
          status: 200,
          headers: { 'Cache-Control': 'public, max-age=300' },
        }),
      );

      const result = await verifyAppVersionEndpoint({
        baseUrl: 'https://app.example.com',
        fetchImpl: fetchMock,
      });

      expect(result.ok).toBe(true);
      expect(result.status).toBe(200);
      expect(result.cacheControl).toBe('public, max-age=300');
      expect(result.errors).toEqual([]);
      expect(result.metadata).toEqual(VALID_APP_VERSION_PAYLOAD);
    });

    it('fails on malformed SHA-256 (wrong length, non-hex, or uppercase)', async () => {
      for (const badSha of ['abc123', 'g'.repeat(64), 'A'.repeat(64)]) {
        const fetchMock = vi.fn<typeof fetch>(async () =>
          createJsonResponse(
            {
              ...VALID_APP_VERSION_PAYLOAD,
              latest_apk_sha256: badSha,
            },
            {
              status: 200,
              headers: { 'Cache-Control': 'public, max-age=300' },
            },
          ),
        );

        const result = await verifyAppVersionEndpoint({
          baseUrl: 'https://app.example.com',
          fetchImpl: fetchMock,
        });

        expect(result.ok).toBe(false);
        expect(result.errors).toContain(
          'latest_apk_sha256 must be a 64-character lowercase hexadecimal string.',
        );
        expect(result.metadata).toBeNull();
      }
    });

    it('fails on non-200 status or missing Cache-Control header or invalid URL', async () => {
      const non200Fetch = vi.fn<typeof fetch>(async () =>
        createJsonResponse({ error: 'Internal Server Error' }, { status: 500 }),
      );
      const non200Result = await verifyAppVersionEndpoint({
        baseUrl: 'https://app.example.com',
        fetchImpl: non200Fetch,
      });
      expect(non200Result.ok).toBe(false);
      expect(non200Result.status).toBe(500);
      expect(non200Result.errors).toContain(
        'Expected GET /api/app-version to return HTTP 200, got 500.',
      );

      const noCacheFetch = vi.fn<typeof fetch>(async () =>
        createJsonResponse(VALID_APP_VERSION_PAYLOAD, { status: 200 }),
      );
      const noCacheResult = await verifyAppVersionEndpoint({
        baseUrl: 'https://app.example.com',
        fetchImpl: noCacheFetch,
      });
      expect(noCacheResult.ok).toBe(false);
      expect(noCacheResult.errors).toContain(
        'GET /api/app-version response is missing Cache-Control header.',
      );

      const httpUrlFetch = vi.fn<typeof fetch>(async () =>
        createJsonResponse(
          {
            ...VALID_APP_VERSION_PAYLOAD,
            latest_apk_url: 'http://insecure.example.com/app.apk',
          },
          {
            status: 200,
            headers: { 'Cache-Control': 'public, max-age=300' },
          },
        ),
      );
      const httpUrlResult = await verifyAppVersionEndpoint({
        baseUrl: 'https://app.example.com',
        fetchImpl: httpUrlFetch,
      });
      expect(httpUrlResult.ok).toBe(false);
      expect(httpUrlResult.errors).toContain(
        'latest_apk_url must use https:// protocol with a valid host.',
      );
    });
  });

  describe('runProductionCutoverChecks', () => {
    it('aggregates all checks and passes when repo vercel.json, env, crons, and app-version pass', async () => {
      const env = buildCompleteEnv();
      const raw = readFileSync(path.join(REPO_ROOT, 'vercel.json'), 'utf8');
      const repoVercelJson: unknown = JSON.parse(raw);

      const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        if (url.pathname === '/api/app-version') {
          return createJsonResponse(VALID_APP_VERSION_PAYLOAD, {
            status: 200,
            headers: { 'Cache-Control': 'public, max-age=300' },
          });
        }
        const auth = new Headers(init?.headers).get('authorization');
        if (auth !== `Bearer ${env.CRON_SECRET}`) {
          return createJsonResponse({ ok: false, error: 'Unauthorized' }, { status: 401 });
        }
        return createJsonResponse({ ok: true }, { status: 200 });
      });

      const result = await runProductionCutoverChecks({
        baseUrl: 'https://apt-ledger.vercel.app',
        cronSecret: env.CRON_SECRET,
        vercelJson: repoVercelJson,
        env,
        fetchImpl: fetchMock,
      });

      expect(result.ok).toBe(true);
      expect(result.vercelConfig.ok).toBe(true);
      expect(result.envChecklist.ok).toBe(true);
      expect(result.healthCron.ok).toBe(true);
      expect(result.cleanupCron.ok).toBe(true);
      expect(result.appVersion.ok).toBe(true);

      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(env.CRON_SECRET);
      expect(serialized).not.toContain(env.SUPABASE_SERVICE_ROLE_KEY);
      expect(serialized).not.toContain(env.GEMINI_API_KEY);
    });
  });
});
