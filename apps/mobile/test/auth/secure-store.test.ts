import { describe, expect, it } from 'vitest';
import type { CachedUserProfile } from '../../src/contracts/index.js';
import {
  CACHED_USER_PROFILE_KEY,
  SUPABASE_KEYS_INDEX_KEY,
  SecureStoreAdapter,
  createInMemorySecureStoreDriver,
  sanitizeSecureStoreKey,
} from '../../src/auth/secure-store.js';

const SAMPLE_PROFILE: CachedUserProfile = {
  user_id: '11111111-1111-4111-8111-111111111111',
  email: 'treasurer@example.com',
  full_name: 'Ramesh Sharma',
  role: 'treasurer',
  flat_id: '22222222-2222-4222-8222-222222222222',
  cached_at_iso: '2026-12-21T00:00:00.000Z',
};

describe('SecureStoreAdapter', () => {
  it('sanitizes keys to expo-secure-store allowed characters and rejects empty keys', () => {
    expect(sanitizeSecureStoreKey('sb-proj-auth-token')).toBe('sb-proj-auth-token');
    expect(sanitizeSecureStoreKey('sb:proj/auth token')).toBe('sb_proj_auth_token');
    expect(() => sanitizeSecureStoreKey('   ')).toThrow();
  });

  it('implements Supabase auth.storage getItem/setItem/removeItem', async () => {
    const driver = createInMemorySecureStoreDriver();
    const adapter = new SecureStoreAdapter(driver);

    expect(await adapter.getItem('sb-ref-auth-token')).toBeNull();
    await adapter.setItem('sb-ref-auth-token', '{"access_token":"abc"}');
    expect(await adapter.getItem('sb-ref-auth-token')).toBe('{"access_token":"abc"}');

    await adapter.removeItem('sb-ref-auth-token');
    expect(await adapter.getItem('sb-ref-auth-token')).toBeNull();
  });

  it('persists and validates CachedUserProfile and ignores corrupted payloads', async () => {
    const driver = createInMemorySecureStoreDriver();
    const adapter = new SecureStoreAdapter(driver);

    expect(await adapter.getCachedUserProfile()).toBeNull();

    await adapter.setCachedUserProfile(SAMPLE_PROFILE);
    expect(await adapter.getCachedUserProfile()).toEqual(SAMPLE_PROFILE);

    await driver.setItemAsync(CACHED_USER_PROFILE_KEY, '{not-json');
    expect(await adapter.getCachedUserProfile()).toBeNull();

    await driver.setItemAsync(
      CACHED_USER_PROFILE_KEY,
      JSON.stringify({ ...SAMPLE_PROFILE, role: 'superadmin' }),
    );
    expect(await adapter.getCachedUserProfile()).toBeNull();
  });

  it('clearAllAuthSecrets removes all tracked Supabase keys and cached user profile', async () => {
    const driver = createInMemorySecureStoreDriver();
    const adapter = new SecureStoreAdapter(driver);

    await adapter.setItem('sb-ref-auth-token', '{"access_token":"tok"}');
    await adapter.setItem('sb-ref-auth-token-code-verifier', 'verifier-123');
    await adapter.setCachedUserProfile(SAMPLE_PROFILE);

    expect(Object.keys(driver.dump()).length).toBeGreaterThanOrEqual(3);

    await adapter.clearAllAuthSecrets();

    expect(await adapter.getItem('sb-ref-auth-token')).toBeNull();
    expect(await adapter.getItem('sb-ref-auth-token-code-verifier')).toBeNull();
    expect(await adapter.getCachedUserProfile()).toBeNull();
    expect(await driver.getItemAsync(SUPABASE_KEYS_INDEX_KEY)).toBeNull();
    expect(driver.dump()).toEqual({});
  });
});
