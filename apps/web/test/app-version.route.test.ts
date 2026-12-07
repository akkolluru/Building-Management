import { APK_RELEASES_URL_PREFIX } from '@repo/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockCreateAnonClient } = vi.hoisted(() => ({
  mockCreateAnonClient: vi.fn(),
}));

vi.mock('@/lib/supabase/clients', () => ({
  createAnonClient: mockCreateAnonClient,
}));

import { GET } from '@/app/api/app-version/route';

const VALID_SHA256 = 'a'.repeat(64);
const VALID_RELEASE_CONFIG = {
  latest_apk_version_code: 3,
  latest_apk_version_name: '1.2.0',
  latest_apk_url: `${APK_RELEASES_URL_PREFIX}v1.2.0/apt-ledger-v1.2.0.apk`,
  latest_apk_sha256: VALID_SHA256,
  release_notes: 'Bug fixes and voice capture improvements.',
};

function setupAnonClientMock(result: { data: unknown; error: unknown }) {
  const maybeSingle = vi.fn().mockResolvedValue(result);
  const eq = vi.fn().mockReturnValue({ maybeSingle });
  const select = vi.fn().mockReturnValue({ eq });
  const from = vi.fn().mockReturnValue({ select });

  mockCreateAnonClient.mockReturnValue({ from });

  return { from, select, eq, maybeSingle };
}

describe('GET /api/app-version route unit tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 200 with validated AppVersionResponseSchema payload and Cache-Control: public, max-age=300 via anon client', async () => {
    const spies = setupAnonClientMock({ data: VALID_RELEASE_CONFIG, error: null });

    const res = await GET();

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    expect(await res.json()).toEqual(VALID_RELEASE_CONFIG);

    expect(mockCreateAnonClient).toHaveBeenCalledTimes(1);
    expect(spies.from).toHaveBeenCalledWith('app_release_config');
    expect(spies.select).toHaveBeenCalledWith(
      'latest_apk_version_code, latest_apk_version_name, latest_apk_url, latest_apk_sha256, release_notes',
    );
    expect(spies.eq).toHaveBeenCalledWith('id', 1);
    expect(spies.maybeSingle).toHaveBeenCalledTimes(1);
  });

  it('fails closed with 500 and Cache-Control no-store on database error without leaking details', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      setupAnonClientMock({
        data: null,
        error: { code: '08006', message: 'secret postgres connection string leaked' },
      });

      const res = await GET();
      const body = await res.json();

      expect(res.status).toBe(500);
      expect(res.headers.get('cache-control')).toContain('no-store');
      expect(body).toEqual({ error: 'Unable to load app release metadata.' });
      expect(JSON.stringify(body)).not.toContain('postgres');
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('fails closed with 500 and Cache-Control no-store when singleton row is missing', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      setupAnonClientMock({ data: null, error: null });

      const res = await GET();

      expect(res.status).toBe(500);
      expect(res.headers.get('cache-control')).toContain('no-store');
      expect(await res.json()).toEqual({ error: 'Unable to load app release metadata.' });
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('fails closed with 500 and Cache-Control no-store when client creation or query throws', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mockCreateAnonClient.mockImplementation(() => {
        throw new Error('Missing NEXT_PUBLIC_SUPABASE_ANON_KEY=super-secret');
      });

      const res = await GET();
      const body = await res.json();

      expect(res.status).toBe(500);
      expect(res.headers.get('cache-control')).toContain('no-store');
      expect(body).toEqual({ error: 'Unable to load app release metadata.' });
      expect(JSON.stringify(body)).not.toContain('super-secret');
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('fails closed with 500 and Cache-Control no-store when DB row fails AppVersionResponseSchema validation', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const invalidRow of [
        {
          ...VALID_RELEASE_CONFIG,
          latest_apk_url: 'https://evil.example/malicious.apk',
        },
        {
          ...VALID_RELEASE_CONFIG,
          latest_apk_sha256: 'not-a-sha256',
        },
        {
          ...VALID_RELEASE_CONFIG,
          latest_apk_version_code: 0,
        },
      ]) {
        setupAnonClientMock({ data: invalidRow, error: null });

        const res = await GET();

        expect(res.status).toBe(500);
        expect(res.headers.get('cache-control')).toContain('no-store');
        expect(await res.json()).toEqual({ error: 'Invalid app release metadata.' });
      }
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
