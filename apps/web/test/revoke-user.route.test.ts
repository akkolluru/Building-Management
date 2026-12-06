import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiAuthModule from '@/lib/api-auth';

const { mockRequireApiRole, mockAdminRevokeGlobalSignOut } = vi.hoisted(() => ({
  mockRequireApiRole: vi.fn(),
  mockAdminRevokeGlobalSignOut: vi.fn(),
}));

vi.mock('@/lib/api-auth', async () => {
  const actual = await vi.importActual<typeof ApiAuthModule>('@/lib/api-auth');
  return {
    ...actual,
    requireApiRole: mockRequireApiRole,
  };
});

vi.mock('@/lib/supabase/service-role', () => ({
  adminRevokeGlobalSignOut: mockAdminRevokeGlobalSignOut,
}));

import { POST } from '@/app/api/admin/revoke-user/route';
import { jsonNoStore } from '@/lib/api-auth';

const TARGET_USER_ID = '22222222-2222-2222-2222-222222222222';
const ADMIN_USER_ID = '11111111-1111-1111-1111-111111111111';

function createMockAdminContext(rpcResult: { data: unknown; error: unknown }) {
  const returns = vi.fn().mockResolvedValue(rpcResult);
  const rpc = vi.fn().mockReturnValue({ returns });
  return {
    ok: true as const,
    authMethod: 'bearer' as const,
    authUser: { id: ADMIN_USER_ID },
    user: {
      id: ADMIN_USER_ID,
      email: 'admin@example.com',
      full_name: 'Admin',
      role: 'admin' as const,
      flat_id: null,
      revoked_at: null,
    },
    supabase: { rpc },
    rpcSpy: rpc,
  };
}

describe('POST /api/admin/revoke-user route unit tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('propagates 401/403 guard failures without executing RPC or signOut', async () => {
    mockRequireApiRole.mockResolvedValue({
      ok: false,
      response: jsonNoStore({ error: 'Forbidden' }, { status: 403 }),
    });

    const req = new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target_user_id: TARGET_USER_ID, reason: 'Moved out' }),
    });

    const res = await POST(req);
    expect(res.status).toBe(403);
    expect(res.headers.get('cache-control')).toBe('no-store, private');
    expect(mockAdminRevokeGlobalSignOut).not.toHaveBeenCalled();
  });

  it('returns 400 for malformed JSON or invalid Zod fields', async () => {
    const ctx = createMockAdminContext({ data: null, error: null });
    mockRequireApiRole.mockResolvedValue(ctx);

    const badJsonRes = await POST(
      new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
        method: 'POST',
        body: '{bad json',
      }),
    );
    expect(badJsonRes.status).toBe(400);

    const badUuidRes = await POST(
      new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
        method: 'POST',
        body: JSON.stringify({ target_user_id: 'not-a-uuid', reason: 'Valid reason' }),
      }),
    );
    expect(badUuidRes.status).toBe(400);

    const blankReasonRes = await POST(
      new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
        method: 'POST',
        body: JSON.stringify({ target_user_id: TARGET_USER_ID, reason: '   ' }),
      }),
    );
    expect(blankReasonRes.status).toBe(400);

    const longReasonRes = await POST(
      new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
        method: 'POST',
        body: JSON.stringify({ target_user_id: TARGET_USER_ID, reason: 'x'.repeat(501) }),
      }),
    );
    expect(longReasonRes.status).toBe(400);
    expect(ctx.rpcSpy).not.toHaveBeenCalled();
    expect(mockAdminRevokeGlobalSignOut).not.toHaveBeenCalled();
  });

  it('maps LAST_ADMIN_PROTECTED to 409 Conflict and does NOT call adminRevokeGlobalSignOut', async () => {
    const ctx = createMockAdminContext({
      data: null,
      error: {
        code: 'P0001',
        message: 'LAST_ADMIN_PROTECTED: Cannot demote or revoke the last remaining Admin',
      },
    });
    mockRequireApiRole.mockResolvedValue(ctx);

    const res = await POST(
      new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
        method: 'POST',
        body: JSON.stringify({ target_user_id: ADMIN_USER_ID, reason: 'Self revoke attempt' }),
      }),
    );

    expect(res.status).toBe(409);
    expect(res.headers.get('cache-control')).toBe('no-store, private');
    expect(await res.json()).toMatchObject({ code: 'LAST_ADMIN_PROTECTED' });
    expect(mockAdminRevokeGlobalSignOut).not.toHaveBeenCalled();
  });

  it('maps 42501 -> 403, P0002 -> 404, 22023/23514 -> 400 without calling adminRevokeGlobalSignOut', async () => {
    for (const [sqlCode, expectedStatus] of [
      ['42501', 403],
      ['P0002', 404],
      ['22023', 400],
      ['23514', 400],
    ] as const) {
      const ctx = createMockAdminContext({
        data: null,
        error: { code: sqlCode, message: `SQL error ${sqlCode}` },
      });
      mockRequireApiRole.mockResolvedValue(ctx);

      const res = await POST(
        new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
          method: 'POST',
          body: JSON.stringify({ target_user_id: TARGET_USER_ID, reason: 'Reason' }),
        }),
      );
      expect(res.status).toBe(expectedStatus);
      expect(mockAdminRevokeGlobalSignOut).not.toHaveBeenCalled();
    }
  });

  it('calls admin_manage_user RPC via caller client, calls adminRevokeGlobalSignOut on success, and returns 200 no-store', async () => {
    const revokedUser = {
      id: TARGET_USER_ID,
      email: 'resident@example.com',
      full_name: 'Resident',
      requested_name: null,
      requested_flat_number: null,
      role: 'revoked',
      flat_id: null,
      revoked_at: '2026-12-06T06:00:00Z',
      created_at: '2026-12-01T00:00:00Z',
    };
    const ctx = createMockAdminContext({ data: revokedUser, error: null });
    mockRequireApiRole.mockResolvedValue(ctx);
    mockAdminRevokeGlobalSignOut.mockResolvedValue(undefined);

    const res = await POST(
      new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
        method: 'POST',
        body: JSON.stringify({
          target_user_id: TARGET_USER_ID,
          reason: '  Tenant vacated flat 101  ',
        }),
      }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store, private');
    expect(await res.json()).toEqual({ ok: true, user: revokedUser });
    expect(ctx.rpcSpy).toHaveBeenCalledWith('admin_manage_user', {
      p_target_user_id: TARGET_USER_ID,
      p_role: 'revoked',
      p_flat_id: null,
      p_reason: 'Tenant vacated flat 101',
    });
    expect(mockAdminRevokeGlobalSignOut).toHaveBeenCalledTimes(1);
    expect(mockAdminRevokeGlobalSignOut).toHaveBeenCalledWith(TARGET_USER_ID);
  });

  it('returns 500 when adminRevokeGlobalSignOut throws after DB revocation', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const revokedUser = {
        id: TARGET_USER_ID,
        email: 'resident@example.com',
        full_name: 'Resident',
        requested_name: null,
        requested_flat_number: null,
        role: 'revoked',
        flat_id: null,
        revoked_at: '2026-12-06T06:00:00Z',
        created_at: '2026-12-01T00:00:00Z',
      };
      const ctx = createMockAdminContext({ data: revokedUser, error: null });
      mockRequireApiRole.mockResolvedValue(ctx);
      mockAdminRevokeGlobalSignOut.mockRejectedValue(new Error('GoTrue unavailable'));

      const res = await POST(
        new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
          method: 'POST',
          body: JSON.stringify({ target_user_id: TARGET_USER_ID, reason: 'Revoke user' }),
        }),
      );

      expect(res.status).toBe(500);
      expect(res.headers.get('cache-control')).toBe('no-store, private');
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
