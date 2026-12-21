import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { CachedUserProfile, MobileStoragePort } from '../../src/contracts/index.js';
import {
  AccessRequestValidationError,
  AuthController,
  type AuthSnapshot,
} from '../../src/auth/auth-controller.js';
import type { GoogleSignInPort } from '../../src/auth/google-signin.js';
import {
  SecureStoreAdapter,
  createInMemorySecureStoreDriver,
} from '../../src/auth/secure-store.js';
import {
  adaptSupabaseClient,
  createMobileSupabaseClient,
  type MobileSupabaseAuthPort,
} from '../../src/auth/supabase-client.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const FLAT_ID = '22222222-2222-4222-8222-222222222222';
const NOW_MS = Date.parse('2026-12-21T06:00:00.000Z');
const NOW_EPOCH_S = Math.floor(NOW_MS / 1000);

const CACHED_TREASURER: CachedUserProfile = {
  user_id: USER_ID,
  email: 'treasurer@building.org',
  full_name: 'Ramesh Sharma',
  role: 'treasurer',
  flat_id: FLAT_ID,
  cached_at_iso: '2026-12-20T18:00:00.000Z',
};

function createMockStorage() {
  return {
    async getReadCache<T>() {
      return null as (Awaited<ReturnType<MobileStoragePort['getReadCache']>> & T) | null;
    },
    async setReadCache<T>(userId: string, key: string, payload: T, updatedAtIso?: string) {
      return {
        key,
        user_id: userId,
        payload,
        updated_at_iso: updatedAtIso ?? new Date(NOW_MS).toISOString(),
      };
    },
    clearUserDrafts: vi.fn(async (_userId: string) => {}),
    wipeUserData: vi.fn(async (_userId: string) => {}),
  } satisfies MobileStoragePort;
}

function createMockGoogleSignIn() {
  return {
    configure: vi.fn((_config: { webClientId: string }) => {}),
    signIn: vi.fn(async () => ({ idToken: 'google-id-token-xyz' })),
    signOut: vi.fn(async () => {}),
  } satisfies GoogleSignInPort;
}

function createMockSupabase(
  overrides: Partial<MobileSupabaseAuthPort> = {},
): MobileSupabaseAuthPort {
  return {
    getSession: vi.fn(async () => ({
      session: {
        userId: USER_ID,
        accessToken: 'fresh-jwt',
        expiresAtEpochSeconds: NOW_EPOCH_S + 3600,
      },
      error: null,
    })),
    refreshSession: vi.fn(async () => ({
      session: {
        userId: USER_ID,
        accessToken: 'refreshed-jwt',
        expiresAtEpochSeconds: NOW_EPOCH_S + 3600,
      },
      error: null,
    })),
    signInWithGoogleIdToken: vi.fn(async () => ({
      session: {
        userId: USER_ID,
        accessToken: 'google-exchanged-jwt',
        expiresAtEpochSeconds: NOW_EPOCH_S + 3600,
      },
      error: null,
    })),
    signOut: vi.fn(async () => ({ error: null })),
    fetchUserProfile: vi.fn(async () => ({
      data: {
        id: USER_ID,
        email: 'treasurer@building.org',
        full_name: 'Ramesh Sharma',
        role: 'treasurer' as const,
        flat_id: FLAT_ID,
      },
      error: null,
    })),
    submitAccessRequest: vi.fn(async () => ({ error: null })),
    ...overrides,
  };
}

describe('AuthController', () => {
  it('cold-starts online, validates session, fetches public.users, and caches profile', async () => {
    const driver = createInMemorySecureStoreDriver();
    const secretStore = new SecureStoreAdapter(driver);
    const storage = createMockStorage();
    const googleSignIn = createMockGoogleSignIn();
    const supabase = createMockSupabase();

    const controller = new AuthController({
      supabase,
      googleSignIn,
      secretStore,
      storage,
      nowMs: () => NOW_MS,
    });

    const snapshot = await controller.initialize();

    expect(snapshot.status).toBe('authenticated');
    expect(snapshot.isOfflineSession).toBe(false);
    expect(snapshot.accessToken).toBe('fresh-jwt');
    expect(snapshot.profile).toEqual({
      user_id: USER_ID,
      email: 'treasurer@building.org',
      full_name: 'Ramesh Sharma',
      role: 'treasurer',
      flat_id: FLAT_ID,
      cached_at_iso: '2026-12-21T06:00:00.000Z',
    });
    expect(await secretStore.getCachedUserProfile()).toEqual(snapshot.profile);
    expect(storage.wipeUserData).not.toHaveBeenCalled();
    expect(storage.clearUserDrafts).not.toHaveBeenCalled();
  });

  it('retains cached Treasurer as authenticated (isOfflineSession=true) when 1h JWT expired offline', async () => {
    const driver = createInMemorySecureStoreDriver();
    const secretStore = new SecureStoreAdapter(driver);
    await secretStore.setItem('sb-proj-auth-token', '{"refresh_token":"rt-1"}');
    await secretStore.setCachedUserProfile(CACHED_TREASURER);

    const storage = createMockStorage();
    const googleSignIn = createMockGoogleSignIn();
    const supabase = createMockSupabase({
      // Expired 1-hour JWT (2 hours ago)
      getSession: vi.fn(async () => ({
        session: {
          userId: USER_ID,
          accessToken: 'expired-jwt',
          expiresAtEpochSeconds: NOW_EPOCH_S - 7200,
        },
        error: null,
      })),
      // Network unreachable during refresh
      refreshSession: vi.fn(async () => ({
        session: null,
        error: { message: 'TypeError: Network request failed', status: 0 },
      })),
    });

    const controller = new AuthController({
      supabase,
      googleSignIn,
      secretStore,
      storage,
      nowMs: () => NOW_MS,
    });

    const snapshot = await controller.initialize();

    expect(snapshot.status).toBe('authenticated');
    expect(snapshot.isOfflineSession).toBe(true);
    expect(snapshot.profile).toEqual(CACHED_TREASURER);
    expect(storage.wipeUserData).not.toHaveBeenCalled();
    expect(googleSignIn.signOut).not.toHaveBeenCalled();
    // Cached profile & session remain intact for reconnect refresh
    expect(await secretStore.getCachedUserProfile()).toEqual(CACHED_TREASURER);
  });

  it('immediately wipes user data, SecureStore, and Google account on invalid_grant refresh error', async () => {
    const driver = createInMemorySecureStoreDriver();
    const secretStore = new SecureStoreAdapter(driver);
    await secretStore.setItem('sb-proj-auth-token', '{"refresh_token":"revoked-rt"}');
    await secretStore.setCachedUserProfile(CACHED_TREASURER);

    const storage = createMockStorage();
    const googleSignIn = createMockGoogleSignIn();
    const supabase = createMockSupabase({
      getSession: vi.fn(async () => ({
        session: {
          userId: USER_ID,
          accessToken: 'expired-jwt',
          expiresAtEpochSeconds: NOW_EPOCH_S - 60,
        },
        error: null,
      })),
      refreshSession: vi.fn(async () => ({
        session: null,
        error: { code: 'invalid_grant', message: 'Invalid Refresh Token: Refresh Token Not Found' },
      })),
    });

    const controller = new AuthController({
      supabase,
      googleSignIn,
      secretStore,
      storage,
      nowMs: () => NOW_MS,
    });

    const snapshot = await controller.initialize();

    expect(snapshot.status).toBe('revoked');
    expect(snapshot.profile).toBeNull();
    expect(snapshot.accessToken).toBeNull();
    expect(snapshot.isOfflineSession).toBe(false);
    expect(storage.wipeUserData).toHaveBeenCalledWith(USER_ID);
    expect(googleSignIn.signOut).toHaveBeenCalledTimes(1);
    expect(await secretStore.getCachedUserProfile()).toBeNull();
    expect(await secretStore.getItem('sb-proj-auth-token')).toBeNull();
  });

  it('immediately wipes user data, SecureStore, and Google account when live role === revoked', async () => {
    const driver = createInMemorySecureStoreDriver();
    const secretStore = new SecureStoreAdapter(driver);
    await secretStore.setItem('sb-proj-auth-token', '{"access_token":"tok"}');
    await secretStore.setCachedUserProfile(CACHED_TREASURER);

    const storage = createMockStorage();
    const googleSignIn = createMockGoogleSignIn();
    const supabase = createMockSupabase({
      fetchUserProfile: vi.fn(async () => ({
        data: {
          id: USER_ID,
          email: 'treasurer@building.org',
          full_name: 'Ramesh Sharma',
          role: 'revoked' as const,
          flat_id: null,
        },
        error: null,
      })),
    });

    const controller = new AuthController({
      supabase,
      googleSignIn,
      secretStore,
      storage,
      nowMs: () => NOW_MS,
    });

    const snapshot = await controller.refreshProfile();

    expect(snapshot.status).toBe('revoked');
    expect(snapshot.profile).toBeNull();
    expect(storage.wipeUserData).toHaveBeenCalledWith(USER_ID);
    expect(googleSignIn.signOut).toHaveBeenCalledTimes(1);
    expect(await secretStore.getCachedUserProfile()).toBeNull();
    expect(await secretStore.getItem('sb-proj-auth-token')).toBeNull();
  });

  it('purges local drafts (clearUserDrafts, NOT wipeUserData) on treasurer -> member demotion', async () => {
    const driver = createInMemorySecureStoreDriver();
    const secretStore = new SecureStoreAdapter(driver);
    await secretStore.setCachedUserProfile(CACHED_TREASURER);

    const storage = createMockStorage();
    const googleSignIn = createMockGoogleSignIn();
    const supabase = createMockSupabase({
      fetchUserProfile: vi.fn(async () => ({
        data: {
          id: USER_ID,
          email: 'treasurer@building.org',
          full_name: 'Ramesh Sharma',
          role: 'member' as const,
          flat_id: FLAT_ID,
        },
        error: null,
      })),
    });

    const controller = new AuthController({
      supabase,
      googleSignIn,
      secretStore,
      storage,
      nowMs: () => NOW_MS,
    });

    const observed: AuthSnapshot[] = [];
    controller.subscribe((s) => observed.push(s));

    const snapshot = await controller.refreshProfile();

    expect(snapshot.status).toBe('authenticated');
    expect(snapshot.profile?.role).toBe('member');
    expect(storage.clearUserDrafts).toHaveBeenCalledTimes(1);
    expect(storage.clearUserDrafts).toHaveBeenCalledWith(USER_ID);
    expect(storage.wipeUserData).not.toHaveBeenCalled();
    expect(googleSignIn.signOut).not.toHaveBeenCalled();
    expect((await secretStore.getCachedUserProfile())?.role).toBe('member');
    expect(observed.at(-1)?.profile?.role).toBe('member');
  });

  it('signOut wipes user data, signs out Supabase & GoogleSignIn, and clears SecureStore', async () => {
    const driver = createInMemorySecureStoreDriver();
    const secretStore = new SecureStoreAdapter(driver);
    await secretStore.setItem('sb-proj-auth-token', '{"access_token":"tok"}');
    await secretStore.setCachedUserProfile(CACHED_TREASURER);

    const storage = createMockStorage();
    const googleSignIn = createMockGoogleSignIn();
    const supabase = createMockSupabase();

    const controller = new AuthController({
      supabase,
      googleSignIn,
      secretStore,
      storage,
      nowMs: () => NOW_MS,
    });

    await controller.initialize();
    await controller.signOut();

    expect(controller.getSnapshot()).toEqual({
      status: 'unauthenticated',
      profile: null,
      accessToken: null,
      isOfflineSession: false,
      revocationMessage: null,
    });
    expect(storage.wipeUserData).toHaveBeenCalledWith(USER_ID);
    expect(supabase.signOut).toHaveBeenCalledTimes(1);
    expect(googleSignIn.signOut).toHaveBeenCalledTimes(1);
    expect(await secretStore.getCachedUserProfile()).toBeNull();
    expect(await secretStore.getItem('sb-proj-auth-token')).toBeNull();
  });

  it('signInWithGoogle exchanges native idToken with Supabase and loads live profile', async () => {
    const driver = createInMemorySecureStoreDriver();
    const secretStore = new SecureStoreAdapter(driver);
    const storage = createMockStorage();
    const googleSignIn = createMockGoogleSignIn();
    const supabase = createMockSupabase({
      fetchUserProfile: vi.fn(async () => ({
        data: {
          id: USER_ID,
          email: 'pending@building.org',
          full_name: 'New Resident',
          role: 'pending' as const,
          flat_id: null,
        },
        error: null,
      })),
    });

    const controller = new AuthController({
      supabase,
      googleSignIn,
      secretStore,
      storage,
      nowMs: () => NOW_MS,
    });

    await controller.signInWithGoogle();

    expect(googleSignIn.signIn).toHaveBeenCalledTimes(1);
    expect(supabase.signInWithGoogleIdToken).toHaveBeenCalledWith('google-id-token-xyz');
    expect(controller.getSnapshot().status).toBe('pending');
    expect(controller.getSnapshot().profile?.email).toBe('pending@building.org');
  });

  it('submitAccessRequest enforces 100/20 char limits, calls submit_access_request RPC, and never touches flats', async () => {
    const fromSpy = vi.fn(() => {
      throw new Error('Unexpected table query during submitAccessRequest');
    });
    const rpcSpy = vi.fn(async () => ({ data: null, error: null }));

    const fakeSupabaseClient = {
      from: fromSpy,
      rpc: rpcSpy,
      auth: {
        getSession: vi.fn(async () => ({ data: { session: null }, error: null })),
        refreshSession: vi.fn(async () => ({ data: { session: null }, error: null })),
        signInWithIdToken: vi.fn(async () => ({ data: { session: null }, error: null })),
        signOut: vi.fn(async () => ({ error: null })),
      },
    } as unknown as SupabaseClient;

    const controller = new AuthController({
      supabase: adaptSupabaseClient(fakeSupabaseClient),
      googleSignIn: createMockGoogleSignIn(),
      secretStore: new SecureStoreAdapter(createInMemorySecureStoreDriver()),
      storage: createMockStorage(),
      nowMs: () => NOW_MS,
    });

    // Rejects > 100 char name
    await expect(
      controller.submitAccessRequest({
        requestedName: 'A'.repeat(101),
        requestedFlatNumber: '204',
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof AccessRequestValidationError && err.field === 'requestedName',
    );

    // Rejects > 20 char flat number
    await expect(
      controller.submitAccessRequest({
        requestedName: 'Priya Sharma',
        requestedFlatNumber: 'F'.repeat(21),
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof AccessRequestValidationError && err.field === 'requestedFlatNumber',
    );

    expect(rpcSpy).not.toHaveBeenCalled();

    // Accepts trimmed boundary values and blank -> null
    await controller.submitAccessRequest({
      requestedName: `  ${'N'.repeat(100)}  `,
      requestedFlatNumber: '   ',
    });

    expect(rpcSpy).toHaveBeenCalledTimes(1);
    expect(rpcSpy).toHaveBeenCalledWith('submit_access_request', {
      p_requested_name: 'N'.repeat(100),
      p_requested_flat_number: null,
    });
    expect(fromSpy).not.toHaveBeenCalled();
  });

  it('createMobileSupabaseClient validates inputs and constructs a client with SecureStoreAdapter', () => {
    const adapter = new SecureStoreAdapter(createInMemorySecureStoreDriver());
    expect(() =>
      createMobileSupabaseClient({ url: '', anonKey: 'key', storage: adapter }),
    ).toThrow();
    expect(() =>
      createMobileSupabaseClient({
        url: 'https://example.supabase.co',
        anonKey: '',
        storage: adapter,
      }),
    ).toThrow();

    const client = createMobileSupabaseClient({
      url: 'https://example.supabase.co',
      anonKey: 'anon-key-123',
      storage: adapter,
    });
    expect(client).toBeDefined();
    expect(typeof client.auth.signInWithIdToken).toBe('function');
  });
});
