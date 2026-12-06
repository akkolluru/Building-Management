import { afterEach, describe, expect, it } from 'vitest';
import { getPublicSupabaseEnv } from '@/lib/env';
import { getCronSecret, getServiceRoleKey } from '@/lib/server-env';

describe('env and server-env helpers', () => {
  const saved = {
    NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    CRON_SECRET: process.env.CRON_SECRET,
  };

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  });

  it('getPublicSupabaseEnv fails closed on missing, empty, or non-HTTP(S) URLs', () => {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    expect(() => getPublicSupabaseEnv()).toThrow(/NEXT_PUBLIC_SUPABASE_URL/);

    process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = '   ';
    expect(() => getPublicSupabaseEnv()).toThrow(/NEXT_PUBLIC_SUPABASE_ANON_KEY/);

    process.env.NEXT_PUBLIC_SUPABASE_URL = 'ftp://invalid.example';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
    expect(() => getPublicSupabaseEnv()).toThrow(/http: or https:/);

    process.env.NEXT_PUBLIC_SUPABASE_URL = '  http://127.0.0.1:54321  ';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = '  anon-key  ';
    expect(getPublicSupabaseEnv()).toEqual({
      url: 'http://127.0.0.1:54321',
      anonKey: 'anon-key',
    });
  });

  it('getServiceRoleKey and getCronSecret fail closed when missing or whitespace-only', () => {
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.CRON_SECRET;
    expect(() => getServiceRoleKey()).toThrow(/SUPABASE_SERVICE_ROLE_KEY/);
    expect(() => getCronSecret()).toThrow(/CRON_SECRET/);

    process.env.SUPABASE_SERVICE_ROLE_KEY = '   ';
    process.env.CRON_SECRET = '';
    expect(() => getServiceRoleKey()).toThrow(/SUPABASE_SERVICE_ROLE_KEY/);
    expect(() => getCronSecret()).toThrow(/CRON_SECRET/);

    process.env.SUPABASE_SERVICE_ROLE_KEY = ' sr-key ';
    process.env.CRON_SECRET = ' cron-sec ';
    expect(getServiceRoleKey()).toBe('sr-key');
    expect(getCronSecret()).toBe('cron-sec');
  });
});
