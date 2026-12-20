import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockCreateClient, mockCreateAnonClient } = vi.hoisted(() => ({
  mockCreateClient: vi.fn(),
  mockCreateAnonClient: vi.fn(),
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: mockCreateClient,
}));

vi.mock('@/lib/env', () => ({
  getPublicSupabaseEnv: () => ({
    url: 'http://127.0.0.1:54321',
    anonKey: 'anon-key',
  }),
}));

vi.mock('@/lib/server-env', () => ({
  getServiceRoleKey: () => 'service-role-key',
}));

vi.mock('@/lib/supabase/clients', () => ({
  createAnonClient: mockCreateAnonClient,
  noStoreFetch: fetch,
}));

import {
  adminRevokeGlobalSignOut,
  cleanupOrphanedStorageObjects,
  probeDatabaseHealth,
} from '@/lib/supabase/service-role';

const TARGET_USER_ID = '22222222-2222-2222-2222-222222222222';
const OTHER_USER_ID = '33333333-3333-3333-3333-333333333333';

describe('adminRevokeGlobalSignOut unit tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function setupMockClients({
    getUserResult = { data: { user: null }, error: null } as unknown,
    getUserByIdResult = {
      data: {
        user: {
          id: TARGET_USER_ID,
          email: 'target@example.com',
          app_metadata: { provider: 'google', providers: ['google'] },
        },
      },
      error: null,
    } as unknown,
    generateLinkResult = {
      data: { properties: { hashed_token: 'hashed-magic-token' } },
      error: null,
    } as unknown,
    verifyOtpResult = {
      data: { session: { access_token: 'ephemeral-jwt' } },
      error: null,
    } as unknown,
    signOutImpl = vi.fn().mockResolvedValue({ data: null, error: null }),
    updateUserByIdResult = { data: { user: { id: TARGET_USER_ID } }, error: null } as unknown,
  } = {}) {
    const getUser = vi.fn().mockResolvedValue(getUserResult);
    const getUserById = vi.fn().mockResolvedValue(getUserByIdResult);
    const generateLink = vi.fn().mockResolvedValue(generateLinkResult);
    const updateUserById = vi.fn().mockResolvedValue(updateUserByIdResult);
    const verifyOtp = vi.fn().mockResolvedValue(verifyOtpResult);

    mockCreateClient.mockReturnValue({
      auth: {
        getUser,
        admin: {
          getUserById,
          generateLink,
          signOut: signOutImpl,
          updateUserById,
        },
      },
    });

    mockCreateAnonClient.mockReturnValue({
      auth: {
        verifyOtp,
      },
    });

    return {
      getUser,
      getUserById,
      generateLink,
      verifyOtp,
      signOut: signOutImpl,
      updateUserById,
    };
  }

  it('rejects non-UUID targetUserId before creating a service_role client', async () => {
    await expect(adminRevokeGlobalSignOut('not-a-uuid')).rejects.toThrow(/valid UUID/);
    expect(mockCreateClient).not.toHaveBeenCalled();
  });

  it('rejects mismatched targetUserJwtOptional without ever calling signOut', async () => {
    const spies = setupMockClients({
      getUserResult: {
        data: { user: { id: OTHER_USER_ID } },
        error: null,
      },
    });

    await expect(adminRevokeGlobalSignOut(TARGET_USER_ID, 'other-users.jwt.token')).rejects.toThrow(
      /does not belong to targetUserId/,
    );
    expect(spies.getUser).toHaveBeenCalledWith('other-users.jwt.token');
    expect(spies.signOut).not.toHaveBeenCalled();
    expect(spies.generateLink).not.toHaveBeenCalled();
    expect(spies.updateUserById).not.toHaveBeenCalled();
  });

  it('uses direct signOut when targetUserJwtOptional matches targetUserId', async () => {
    const spies = setupMockClients({
      getUserResult: {
        data: { user: { id: TARGET_USER_ID } },
        error: null,
      },
    });

    await adminRevokeGlobalSignOut(TARGET_USER_ID, 'target-users.jwt.token');
    expect(spies.signOut).toHaveBeenCalledTimes(1);
    expect(spies.signOut).toHaveBeenCalledWith('target-users.jwt.token', 'global');
    expect(spies.generateLink).not.toHaveBeenCalled();
  });

  it('restores app_metadata via finally when signOut returns an error and preserves the sign-out error', async () => {
    const spies = setupMockClients({
      signOutImpl: vi.fn().mockResolvedValue({
        data: null,
        error: { message: 'GoTrue logout failed' },
      }),
    });

    await expect(adminRevokeGlobalSignOut(TARGET_USER_ID)).rejects.toThrow(
      /GoTrue global sign-out failed.*GoTrue logout failed/,
    );
    expect(spies.signOut).toHaveBeenCalledWith('ephemeral-jwt', 'global');
    expect(spies.updateUserById).toHaveBeenCalledTimes(1);
    expect(spies.updateUserById).toHaveBeenCalledWith(TARGET_USER_ID, {
      app_metadata: { provider: 'google', providers: ['google'] },
    });
  });

  it('restores app_metadata via finally when signOut rejects/throws and preserves the thrown error', async () => {
    const spies = setupMockClients({
      signOutImpl: vi.fn().mockRejectedValue(new Error('Network socket hang up')),
    });

    await expect(adminRevokeGlobalSignOut(TARGET_USER_ID)).rejects.toThrow(
      'Network socket hang up',
    );
    expect(spies.updateUserById).toHaveBeenCalledTimes(1);
    expect(spies.updateUserById).toHaveBeenCalledWith(TARGET_USER_ID, {
      app_metadata: { provider: 'google', providers: ['google'] },
    });
  });

  it('preserves primary sign-out error if both signOut and metadata restoration fail', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const spies = setupMockClients({
        signOutImpl: vi.fn().mockResolvedValue({
          data: null,
          error: { message: 'Primary signOut outage' },
        }),
        updateUserByIdResult: {
          data: { user: null },
          error: { message: 'Secondary restore outage' },
        },
      });

      await expect(adminRevokeGlobalSignOut(TARGET_USER_ID)).rejects.toThrow(
        /Primary signOut outage/,
      );
      expect(spies.updateUserById).toHaveBeenCalledTimes(1);
      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('throws if signOut succeeds but metadata restoration fails', async () => {
    const spies = setupMockClients({
      updateUserByIdResult: {
        data: { user: null },
        error: { message: 'Restore write error' },
      },
    });

    await expect(adminRevokeGlobalSignOut(TARGET_USER_ID)).rejects.toThrow(
      /Global sign-out succeeded, but failed to restore app_metadata.*Restore write error/,
    );
    expect(spies.signOut).toHaveBeenCalledTimes(1);
    expect(spies.updateUserById).toHaveBeenCalledTimes(1);
  });
});

describe('probeDatabaseHealth unit tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function setupHealthQuery(result: { data: unknown; error: unknown }) {
    const maybeSingle = vi.fn().mockResolvedValue(result);
    const limit = vi.fn().mockReturnValue({ maybeSingle });
    const select = vi.fn().mockReturnValue({ limit });
    const from = vi.fn().mockReturnValue({ select });

    mockCreateClient.mockReturnValue({ from });

    return { from, select, limit, maybeSingle };
  }

  it('executes SELECT id FROM app_settings LIMIT 1 and resolves when singleton row exists', async () => {
    const spies = setupHealthQuery({ data: { id: 1 }, error: null });

    await expect(probeDatabaseHealth()).resolves.toBeUndefined();
    expect(mockCreateClient).toHaveBeenCalledTimes(1);
    expect(spies.from).toHaveBeenCalledWith('app_settings');
    expect(spies.select).toHaveBeenCalledWith('id');
    expect(spies.limit).toHaveBeenCalledWith(1);
    expect(spies.maybeSingle).toHaveBeenCalledTimes(1);
  });

  it('throws when app_settings query returns a database error', async () => {
    setupHealthQuery({ data: null, error: { message: 'connection refused' } });

    await expect(probeDatabaseHealth()).rejects.toThrow(
      /Database health probe failed: connection refused/,
    );
  });

  it('throws when app_settings singleton row is missing', async () => {
    setupHealthQuery({ data: null, error: null });

    await expect(probeDatabaseHealth()).rejects.toThrow(/app_settings singleton row is missing/);
  });
});

describe('cleanupOrphanedStorageObjects unit tests (Site 4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function setupCleanupClient({
    rpcResult = { data: [], error: null } as unknown,
    listResult = { data: [], error: null } as unknown,
    removeResult = { data: [], error: null } as unknown,
    fromSelectResult = { data: [], error: null } as unknown,
  } = {}) {
    const rpc = vi.fn().mockResolvedValue(rpcResult);
    const list = vi.fn().mockResolvedValue(listResult);
    const remove = vi.fn().mockResolvedValue(removeResult);
    const storageFrom = vi.fn().mockReturnValue({ list, remove });

    const notFn = vi.fn().mockResolvedValue(fromSelectResult);
    const inFn = vi.fn().mockReturnValue(
      Object.assign(Promise.resolve(fromSelectResult), {
        not: notFn,
      }),
    );
    const select = vi.fn().mockReturnValue({ in: inFn });
    const from = vi.fn().mockReturnValue({ select });

    mockCreateClient.mockReturnValue({
      rpc,
      from,
      storage: { from: storageFrom },
    });

    return { rpc, from, select, inFn, notFn, storageFrom, list, remove };
  }

  it('creates a private service_role client, calls claim_expired_voice_logs_for_purge with clamped limit, and returns structured summary', async () => {
    const spies = setupCleanupClient({
      rpcResult: {
        data: [{ id: '11111111-1111-4111-8111-111111111111', audio_storage_path: 'u1/a.m4a' }],
        error: null,
      },
      removeResult: {
        data: [{ name: 'u1/a.m4a' }],
        error: null,
      },
    });

    const summary = await cleanupOrphanedStorageObjects({ maxObjects: 250 });

    expect(mockCreateClient).toHaveBeenCalledTimes(1);
    expect(spies.rpc).toHaveBeenCalledWith('claim_expired_voice_logs_for_purge', { p_limit: 100 });
    expect(spies.storageFrom).toHaveBeenCalledWith('voice-notes');
    expect(spies.remove).toHaveBeenCalledWith(['u1/a.m4a']);
    expect(summary).toEqual({
      expiredVoiceLogsClaimed: 1,
      expiredVoiceFilesDeleted: 1,
      orphanReceiptsDeleted: 0,
      orphanVoiceFilesDeleted: 0,
      totalDeleted: 1,
      capReached: false,
      errors: [],
    });
  });

  it('propagates fatal RPC errors without swallowing them', async () => {
    setupCleanupClient({
      rpcResult: { data: null, error: { message: 'permission denied for function' } },
    });

    await expect(cleanupOrphanedStorageObjects()).rejects.toThrow(
      /claim_expired_voice_logs_for_purge RPC failed: permission denied for function/,
    );
  });

  it('records non-fatal storage remove errors in summary.errors without inflating deleted counts', async () => {
    setupCleanupClient({
      rpcResult: {
        data: [{ id: '11111111-1111-4111-8111-111111111111', audio_storage_path: 'u1/fail.m4a' }],
        error: null,
      },
      removeResult: {
        data: null,
        error: { message: 'storage backend timeout' },
      },
    });

    const summary = await cleanupOrphanedStorageObjects();
    expect(summary.expiredVoiceLogsClaimed).toBe(1);
    expect(summary.expiredVoiceFilesDeleted).toBe(0);
    expect(summary.totalDeleted).toBe(0);
    expect(summary.errors).toEqual([
      'Storage remove failed for bucket "voice-notes": storage backend timeout',
    ]);
  });
});
