import type { ActiveUserRole, UserRow } from '@repo/shared';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type AdminUsersAuthClient,
  type AdminUsersRpcClient,
  formatIstTimestamp,
  manageUserViaRpc,
  revokeUserViaApi,
} from '@/lib/admin/users';

const TARGET_USER_ID = '22222222-2222-2222-2222-222222222222';
const FLAT_101_ID = '33333333-3333-3333-3333-333333333333';

function makeUserRow(overrides: Partial<UserRow> = {}): UserRow {
  return {
    id: TARGET_USER_ID,
    email: 'resident@example.com',
    full_name: 'Priya Sharma',
    requested_name: 'Priya Sharma',
    requested_flat_number: '101',
    role: 'member',
    flat_id: FLAT_101_ID,
    revoked_at: null,
    created_at: '2026-12-06T06:30:00Z',
    ...overrides,
  };
}

function createMockRpcClient(result: {
  data: UserRow | null;
  error: { code?: string; message?: string } | null;
}) {
  const rpc = vi.fn().mockResolvedValue(result);
  return { client: { rpc } satisfies AdminUsersRpcClient, rpc };
}

function createMockAuthClient(accessToken: string | null = 'browser-jwt-token') {
  const getSession = vi.fn().mockResolvedValue({
    data: {
      session: accessToken ? { access_token: accessToken } : null,
    },
    error: null,
  });
  return {
    client: { auth: { getSession } } satisfies AdminUsersAuthClient,
    getSession,
  };
}

describe('admin user governance helpers (WEB-08)', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('compile-time types enforce ActiveUserRole and remain compatible with SupabaseClient', () => {
    const _acceptRealClientAsRpc = (client: SupabaseClient): AdminUsersRpcClient => client;
    const _acceptRealClientAsAuth = (client: SupabaseClient): AdminUsersAuthClient => client;
    expect(typeof _acceptRealClientAsRpc).toBe('function');
    expect(typeof _acceptRealClientAsAuth).toBe('function');

    const { client } = createMockRpcClient({ data: makeUserRow(), error: null });

    const verifyCompileTimeErrors = async () => {
      await manageUserViaRpc(client, {
        target_user_id: TARGET_USER_ID,
        // @ts-expect-error revoked must never be passed to manageUserViaRpc
        role: 'revoked',
        flat_id: null,
        reason: 'Must not compile',
      });

      await manageUserViaRpc(client, {
        target_user_id: TARGET_USER_ID,
        // @ts-expect-error pending must never be passed to manageUserViaRpc
        role: 'pending',
        flat_id: null,
        reason: 'Must not compile',
      });
    };

    expect(typeof verifyCompileTimeErrors).toBe('function');
  });

  it('rejects revoked and pending at runtime before calling supabase.rpc', async () => {
    const { client, rpc } = createMockRpcClient({ data: makeUserRow(), error: null });

    const revokedResult = await manageUserViaRpc(client, {
      target_user_id: TARGET_USER_ID,
      role: 'revoked' as unknown as ActiveUserRole,
      flat_id: null,
      reason: 'Forced runtime test',
    });
    expect(revokedResult).toMatchObject({
      ok: false,
      status: 400,
      code: 'INVALID_ROLE',
    });

    const pendingResult = await manageUserViaRpc(client, {
      target_user_id: TARGET_USER_ID,
      role: 'pending' as unknown as ActiveUserRole,
      flat_id: null,
      reason: 'Forced runtime test',
    });
    expect(pendingResult).toMatchObject({
      ok: false,
      status: 400,
      code: 'INVALID_ROLE',
    });

    expect(rpc).not.toHaveBeenCalled();
  });

  it('validates reason, UUIDs, and full_name before invoking admin_manage_user RPC', async () => {
    const { client, rpc } = createMockRpcClient({ data: makeUserRow(), error: null });

    expect(
      await manageUserViaRpc(client, {
        target_user_id: 'not-a-uuid',
        role: 'member',
        flat_id: null,
        reason: 'Valid reason',
      }),
    ).toMatchObject({ ok: false, status: 400, code: 'VALIDATION_ERROR' });

    expect(
      await manageUserViaRpc(client, {
        target_user_id: TARGET_USER_ID,
        role: 'member',
        flat_id: 'bad-flat-uuid',
        reason: 'Valid reason',
      }),
    ).toMatchObject({ ok: false, status: 400, code: 'VALIDATION_ERROR' });

    expect(
      await manageUserViaRpc(client, {
        target_user_id: TARGET_USER_ID,
        role: 'member',
        flat_id: null,
        reason: '   ',
      }),
    ).toMatchObject({ ok: false, status: 400, code: 'VALIDATION_ERROR' });

    expect(
      await manageUserViaRpc(client, {
        target_user_id: TARGET_USER_ID,
        role: 'member',
        flat_id: null,
        reason: 'x'.repeat(501),
      }),
    ).toMatchObject({ ok: false, status: 400, code: 'VALIDATION_ERROR' });

    expect(
      await manageUserViaRpc(client, {
        target_user_id: TARGET_USER_ID,
        role: 'member',
        flat_id: null,
        full_name: 'a'.repeat(101),
        reason: 'Valid reason',
      }),
    ).toMatchObject({ ok: false, status: 400, code: 'VALIDATION_ERROR' });

    expect(rpc).not.toHaveBeenCalled();
  });

  it('calls admin_manage_user with trimmed fields and maps RPC successes and errors cleanly', async () => {
    const updatedUser = makeUserRow({ role: 'treasurer' });
    const successMock = createMockRpcClient({ data: updatedUser, error: null });

    const successResult = await manageUserViaRpc(successMock.client, {
      target_user_id: TARGET_USER_ID,
      role: 'treasurer',
      flat_id: FLAT_101_ID,
      full_name: '  Priya Sharma  ',
      reason: '  Approved as treasurer  ',
    });

    expect(successResult).toEqual({ ok: true, user: updatedUser });
    expect(successMock.rpc).toHaveBeenCalledWith('admin_manage_user', {
      p_target_user_id: TARGET_USER_ID,
      p_role: 'treasurer',
      p_flat_id: FLAT_101_ID,
      p_full_name: 'Priya Sharma',
      p_reason: 'Approved as treasurer',
    });

    const lastAdminMock = createMockRpcClient({
      data: null,
      error: { code: 'P0001', message: 'LAST_ADMIN_PROTECTED: Cannot demote' },
    });
    expect(
      await manageUserViaRpc(lastAdminMock.client, {
        target_user_id: TARGET_USER_ID,
        role: 'member',
        flat_id: null,
        reason: 'Demote attempt',
      }),
    ).toMatchObject({ ok: false, status: 409, code: 'LAST_ADMIN_PROTECTED' });

    const forbiddenMock = createMockRpcClient({
      data: null,
      error: { code: '42501', message: 'Forbidden' },
    });
    expect(
      await manageUserViaRpc(forbiddenMock.client, {
        target_user_id: TARGET_USER_ID,
        role: 'member',
        flat_id: null,
        reason: 'Attempt',
      }),
    ).toMatchObject({ ok: false, status: 403, code: 'FORBIDDEN' });

    const notFoundMock = createMockRpcClient({
      data: null,
      error: { code: 'P0002', message: 'Missing' },
    });
    expect(
      await manageUserViaRpc(notFoundMock.client, {
        target_user_id: TARGET_USER_ID,
        role: 'member',
        flat_id: null,
        reason: 'Attempt',
      }),
    ).toMatchObject({ ok: false, status: 404, code: 'NOT_FOUND' });
  });

  it('revokeUserViaApi posts to /api/admin/revoke-user with Bearer token and same-origin credentials', async () => {
    const revokedUser = makeUserRow({
      role: 'revoked',
      flat_id: null,
      revoked_at: '2026-12-06T07:00:00Z',
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, user: revokedUser }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    globalThis.fetch = fetchMock as typeof fetch;

    const { client, getSession } = createMockAuthClient('jwt-access-token');
    const result = await revokeUserViaApi(client, {
      target_user_id: TARGET_USER_ID,
      reason: '  Tenant vacated  ',
    });

    expect(getSession).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/revoke-user', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer jwt-access-token',
      },
      body: JSON.stringify({
        target_user_id: TARGET_USER_ID,
        reason: 'Tenant vacated',
      }),
    });
    expect(result).toEqual({ ok: true, user: revokedUser });
  });

  it('revokeUserViaApi cleanly maps 409 LAST_ADMIN_PROTECTED, 403, 404, 400, 401, and network errors', async () => {
    const { client } = createMockAuthClient(null);

    const badReasonResult = await revokeUserViaApi(client, {
      target_user_id: TARGET_USER_ID,
      reason: '   ',
    });
    expect(badReasonResult).toMatchObject({ ok: false, status: 400, code: 'VALIDATION_ERROR' });

    const errorCases: Array<{
      status: number;
      body: Record<string, unknown>;
      expectedCode: string;
    }> = [
      {
        status: 409,
        body: { code: 'LAST_ADMIN_PROTECTED', error: 'Cannot revoke the last remaining Admin.' },
        expectedCode: 'LAST_ADMIN_PROTECTED',
      },
      { status: 403, body: { error: 'Forbidden' }, expectedCode: 'FORBIDDEN' },
      { status: 404, body: { error: 'User not found' }, expectedCode: 'NOT_FOUND' },
      { status: 400, body: { error: 'Invalid input' }, expectedCode: 'VALIDATION_ERROR' },
      { status: 401, body: { error: 'Unauthorized' }, expectedCode: 'UNAUTHORIZED' },
    ];

    for (const testCase of errorCases) {
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify(testCase.body), {
          status: testCase.status,
          headers: { 'Content-Type': 'application/json' },
        }),
      ) as typeof fetch;

      const res = await revokeUserViaApi(client, {
        target_user_id: TARGET_USER_ID,
        reason: 'Valid reason',
      });
      expect(res).toMatchObject({
        ok: false,
        status: testCase.status,
        code: testCase.expectedCode,
      });
    }

    globalThis.fetch = vi.fn().mockRejectedValue(new Error('Network down')) as typeof fetch;
    const netRes = await revokeUserViaApi(client, {
      target_user_id: TARGET_USER_ID,
      reason: 'Valid reason',
    });
    expect(netRes).toMatchObject({
      ok: false,
      status: 0,
      code: 'NETWORK_ERROR',
    });
  });

  it('formats timestamps cleanly in Asia/Kolkata (IST)', () => {
    expect(formatIstTimestamp(null)).toBe('—');
    expect(formatIstTimestamp('invalid-date')).toBe('—');
    const formatted = formatIstTimestamp('2026-12-06T06:30:00Z');
    expect(formatted).toContain('IST');
    expect(formatted).toContain('12:00');
  });
});
