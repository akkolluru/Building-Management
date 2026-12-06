import { execFileSync } from 'node:child_process';
import { createServerClient } from '@supabase/ssr';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

interface LocalSupabaseEnv {
  apiUrl: string;
  anonKey: string;
  serviceRoleKey: string;
  dbUrl: string | undefined;
}

const cookieJar = new Map<string, string>();

vi.mock('next/headers', () => ({
  cookies: async () => ({
    getAll: () => Array.from(cookieJar.entries(), ([name, value]) => ({ name, value })),
    set: (name: string, value: string, options?: { maxAge?: number }) => {
      if (options?.maxAge === 0 || value === '') {
        cookieJar.delete(name);
      } else {
        cookieJar.set(name, value);
      }
    },
  }),
}));

function resolveLocalSupabaseEnv(): LocalSupabaseEnv | null {
  const envUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const envAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  const envServiceRole = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

  if (envUrl && envAnon && envServiceRole) {
    return {
      apiUrl: envUrl,
      anonKey: envAnon,
      serviceRoleKey: envServiceRole,
      dbUrl: process.env.DATABASE_URL?.trim(),
    };
  }

  try {
    const raw = execFileSync('supabase', ['status', '-o', 'json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const parsed = JSON.parse(raw) as {
      API_URL?: string;
      ANON_KEY?: string;
      SERVICE_ROLE_KEY?: string;
      DB_URL?: string;
    };
    if (parsed.API_URL && parsed.ANON_KEY && parsed.SERVICE_ROLE_KEY) {
      return {
        apiUrl: parsed.API_URL,
        anonKey: parsed.ANON_KEY,
        serviceRoleKey: parsed.SERVICE_ROLE_KEY,
        dbUrl: parsed.DB_URL,
      };
    }
  } catch {
    return null;
  }

  return null;
}

async function isGoTrueHealthy(apiUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${apiUrl}/auth/v1/health`);
    return res.ok;
  } catch {
    return false;
  }
}

const localEnv = resolveLocalSupabaseEnv();
const liveSupabaseAvailable = localEnv !== null && (await isGoTrueHealthy(localEnv.apiUrl));

describe.skipIf(!liveSupabaseAvailable)(
  'POST /api/admin/revoke-user live Supabase integration',
  () => {
    const createdUserIds: string[] = [];
    const savedEnv = {
      NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
      SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    };

    let adminClient: SupabaseClient;
    let apiUrl = '';
    let anonKey = '';

    let adminUserId = '';
    let adminAccessToken = '';
    let adminRefreshToken = '';

    let pendingUserId = '';
    let pendingAccessToken = '';

    let memberUserId = '';
    let memberAccessToken = '';

    let treasurerUserId = '';
    let treasurerAccessToken = '';

    let revokedUserId = '';
    let revokedAccessToken = '';

    let targetUserId = '';
    let targetEmail = '';
    let targetAccessToken = '';
    let targetRefreshTokenWeb = '';
    let targetRefreshTokenMobile = '';

    async function createConfirmedGoogleUser(email: string, fullName: string): Promise<string> {
      const { data, error } = await adminClient.auth.admin.createUser({
        email,
        email_confirm: true,
        app_metadata: { provider: 'google', providers: ['google'] },
        user_metadata: { email_verified: true, full_name: fullName },
      });
      if (error || !data.user) {
        throw new Error(
          `Failed to create synthetic auth user (${email}): ${error?.message ?? 'no user'}`,
        );
      }
      createdUserIds.push(data.user.id);
      return data.user.id;
    }

    async function mintSession(
      email: string,
      userId: string,
    ): Promise<{
      accessToken: string;
      refreshToken: string;
    }> {
      const { data: userLookup } = await adminClient.auth.admin.getUserById(userId);
      const prevAppMetadata = { ...(userLookup.user?.app_metadata ?? {}) };

      const { data: linkData, error: linkError } = await adminClient.auth.admin.generateLink({
        type: 'magiclink',
        email,
      });
      const tokenHash = linkData.properties?.hashed_token;
      if (linkError || !tokenHash) {
        throw new Error(
          `generateLink failed for ${email}: ${linkError?.message ?? 'missing token'}`,
        );
      }

      const anon = createClient(apiUrl, anonKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });
      const { data: otpData, error: otpError } = await anon.auth.verifyOtp({
        token_hash: tokenHash,
        type: 'magiclink',
      });
      if (otpError || !otpData.session) {
        throw new Error(`verifyOtp failed for ${email}: ${otpError?.message ?? 'missing session'}`);
      }

      await adminClient.auth.admin.updateUserById(userId, { app_metadata: prevAppMetadata });

      return {
        accessToken: otpData.session.access_token,
        refreshToken: otpData.session.refresh_token,
      };
    }

    async function cleanupSyntheticUsers() {
      if (!adminClient || createdUserIds.length === 0) {
        return;
      }

      const idFilter = createdUserIds.join(',');
      await adminClient
        .from('audit_logs')
        .delete()
        .or(`actor_id.in.(${idFilter}),entity_id.in.(${idFilter})`);
      await adminClient.from('users').delete().in('id', createdUserIds);

      for (const userId of createdUserIds) {
        await adminClient.auth.admin.deleteUser(userId);
      }
    }

    beforeAll(async () => {
      if (!localEnv) {
        throw new Error('Local Supabase env unavailable.');
      }

      apiUrl = localEnv.apiUrl;
      anonKey = localEnv.anonKey;

      process.env.NEXT_PUBLIC_SUPABASE_URL = localEnv.apiUrl;
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = localEnv.anonKey;
      process.env.SUPABASE_SERVICE_ROLE_KEY = localEnv.serviceRoleKey;

      adminClient = createClient(localEnv.apiUrl, localEnv.serviceRoleKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });

      const { data: existingAdmins, error: adminCheckErr } = await adminClient
        .from('users')
        .select('id')
        .eq('role', 'admin');
      if (adminCheckErr) {
        throw new Error(`Failed checking existing admins: ${adminCheckErr.message}`);
      }
      if ((existingAdmins?.length ?? 0) > 0) {
        throw new Error(
          'Integration test expects a clean reset DB with 0 pre-existing admin users (run `supabase db reset`).',
        );
      }

      const { data: bootstrapRow, error: bootstrapErr } = await adminClient
        .from('internal_bootstrap_config')
        .select('initial_admin_email')
        .eq('id', 1)
        .single<{ initial_admin_email: string }>();
      if (bootstrapErr || !bootstrapRow) {
        throw new Error(
          `Failed reading internal_bootstrap_config: ${bootstrapErr?.message ?? 'missing'}`,
        );
      }

      const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const adminEmail = bootstrapRow.initial_admin_email;
      const pendingEmail = `pending.${runId}@example.com`;
      const memberEmail = `member.${runId}@example.com`;
      const treasurerEmail = `treasurer.${runId}@example.com`;
      const revokedEmail = `revoked.${runId}@example.com`;
      targetEmail = `target.${runId}@example.com`;

      adminUserId = await createConfirmedGoogleUser(adminEmail, 'Integration Admin');
      pendingUserId = await createConfirmedGoogleUser(pendingEmail, 'Integration Pending');
      memberUserId = await createConfirmedGoogleUser(memberEmail, 'Integration Member');
      treasurerUserId = await createConfirmedGoogleUser(treasurerEmail, 'Integration Treasurer');
      revokedUserId = await createConfirmedGoogleUser(revokedEmail, 'Integration Pre-Revoked');
      targetUserId = await createConfirmedGoogleUser(targetEmail, 'Integration Target');

      const adminSession = await mintSession(adminEmail, adminUserId);
      adminAccessToken = adminSession.accessToken;
      adminRefreshToken = adminSession.refreshToken;

      const adminCallerClient = createClient(apiUrl, anonKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        global: { headers: { Authorization: `Bearer ${adminAccessToken}` } },
      });

      for (const [uid, role, reason] of [
        [memberUserId, 'member', 'Assign member for integration test'],
        [treasurerUserId, 'treasurer', 'Assign treasurer for integration test'],
        [revokedUserId, 'revoked', 'Assign pre-revoked for integration test'],
        [targetUserId, 'member', 'Assign target member for integration test'],
      ] as const) {
        const { error: assignErr } = await adminCallerClient.rpc('admin_manage_user', {
          p_target_user_id: uid,
          p_role: role,
          p_flat_id: null,
          p_reason: reason,
        });
        if (assignErr) {
          throw new Error(`Failed assigning ${role} to ${uid}: ${assignErr.message}`);
        }
      }

      pendingAccessToken = (await mintSession(pendingEmail, pendingUserId)).accessToken;
      memberAccessToken = (await mintSession(memberEmail, memberUserId)).accessToken;
      treasurerAccessToken = (await mintSession(treasurerEmail, treasurerUserId)).accessToken;
      revokedAccessToken = (await mintSession(revokedEmail, revokedUserId)).accessToken;

      const targetWebSession = await mintSession(targetEmail, targetUserId);
      const targetMobileSession = await mintSession(targetEmail, targetUserId);
      targetAccessToken = targetWebSession.accessToken;
      targetRefreshTokenWeb = targetWebSession.refreshToken;
      targetRefreshTokenMobile = targetMobileSession.refreshToken;

      // Populate real @supabase/ssr cookies for admin cookie-auth tests
      cookieJar.clear();
      const ssrClient = createServerClient(apiUrl, anonKey, {
        cookies: {
          getAll: () => Array.from(cookieJar.entries(), ([name, value]) => ({ name, value })),
          setAll: (cookiesToSet) => {
            for (const { name, value, options } of cookiesToSet) {
              if (options?.maxAge === 0 || value === '') {
                cookieJar.delete(name);
              } else {
                cookieJar.set(name, value);
              }
            }
          },
        },
      });
      const { error: setSessErr } = await ssrClient.auth.setSession({
        access_token: adminAccessToken,
        refresh_token: adminRefreshToken,
      });
      if (setSessErr) {
        throw new Error(`Failed setting SSR cookies for admin: ${setSessErr.message}`);
      }
    }, 30_000);

    afterAll(async () => {
      cookieJar.clear();
      await cleanupSyntheticUsers();

      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }, 30_000);

    it('returns 401 when missing or invalid Bearer token is provided', async () => {
      const { POST } = await import('@/app/api/admin/revoke-user/route');
      const savedCookies = new Map(cookieJar);
      cookieJar.clear();

      try {
        const noTokenRes = await POST(
          new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ target_user_id: targetUserId, reason: 'Unauthenticated' }),
          }),
        );
        expect(noTokenRes.status).toBe(401);
        expect(noTokenRes.headers.get('cache-control')).toBe('no-store, private');

        const badTokenRes = await POST(
          new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: 'Bearer not.a.valid.supabase.jwt',
            },
            body: JSON.stringify({ target_user_id: targetUserId, reason: 'Invalid token' }),
          }),
        );
        expect(badTokenRes.status).toBe(401);
        expect(badTokenRes.headers.get('cache-control')).toBe('no-store, private');
      } finally {
        for (const [k, v] of savedCookies) {
          cookieJar.set(k, v);
        }
      }
    });

    it('returns 403 for pending, member, treasurer, revoked roles and cross-origin cookie requests', async () => {
      const { POST } = await import('@/app/api/admin/revoke-user/route');

      for (const [roleLabel, token] of [
        ['pending', pendingAccessToken],
        ['member', memberAccessToken],
        ['treasurer', treasurerAccessToken],
        ['revoked', revokedAccessToken],
      ] as const) {
        const res = await POST(
          new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              target_user_id: targetUserId,
              reason: `${roleLabel} privilege escalation attempt`,
            }),
          }),
        );
        expect(res.status, `${roleLabel} must receive 403`).toBe(403);
        expect(res.headers.get('cache-control')).toBe('no-store, private');
      }

      const cookieHeader = Array.from(cookieJar.entries(), ([k, v]) => `${k}=${v}`).join('; ');
      const crossOriginCookieRes = await POST(
        new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:3000',
            origin: 'https://evil.example',
            cookie: cookieHeader,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ target_user_id: targetUserId, reason: 'CSRF attack' }),
        }),
      );
      expect(crossOriginCookieRes.status).toBe(403);
      expect(crossOriginCookieRes.headers.get('cache-control')).toBe('no-store, private');
    });

    it('returns 409 LAST_ADMIN_PROTECTED when sole admin attempts self-revocation and preserves session', async () => {
      const { POST } = await import('@/app/api/admin/revoke-user/route');

      const res = await POST(
        new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${adminAccessToken}`,
          },
          body: JSON.stringify({
            target_user_id: adminUserId,
            reason: 'Cannot revoke sole admin',
          }),
        }),
      );

      expect(res.status).toBe(409);
      expect(res.headers.get('cache-control')).toBe('no-store, private');
      expect(await res.json()).toMatchObject({ code: 'LAST_ADMIN_PROTECTED' });

      const { data: adminDbRow } = await adminClient
        .from('users')
        .select('role, revoked_at')
        .eq('id', adminUserId)
        .single();
      expect(adminDbRow).toEqual({ role: 'admin', revoked_at: null });

      // Confirm admin's GoTrue refresh token was NOT revoked
      const anon = createClient(apiUrl, anonKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });
      const { data: refreshData, error: refreshErr } = await anon.auth.refreshSession({
        refresh_token: adminRefreshToken,
      });
      expect(refreshErr).toBeNull();
      expect(refreshData.session?.access_token).toBeTruthy();
      if (refreshData.session) {
        adminAccessToken = refreshData.session.access_token;
        adminRefreshToken = refreshData.session.refresh_token;
      }
    });

    it('returns 200, marks DB revoked, writes audit_logs, and immediately invalidates all GoTrue refresh tokens', async () => {
      const { POST } = await import('@/app/api/admin/revoke-user/route');

      const res = await POST(
        new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${adminAccessToken}`,
          },
          body: JSON.stringify({
            target_user_id: targetUserId,
            reason: 'Resident sold apartment and moved out',
          }),
        }),
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store, private');
      const body = (await res.json()) as {
        ok: boolean;
        user: { id: string; role: string; revoked_at: string | null };
      };
      expect(body.ok).toBe(true);
      expect(body.user.id).toBe(targetUserId);
      expect(body.user.role).toBe('revoked');
      expect(body.user.revoked_at).not.toBeNull();

      const { data: userDbRow, error: userDbErr } = await adminClient
        .from('users')
        .select('role, revoked_at')
        .eq('id', targetUserId)
        .single();
      expect(userDbErr).toBeNull();
      expect(userDbRow?.role).toBe('revoked');
      expect(userDbRow?.revoked_at).not.toBeNull();

      const { data: auditRows, error: auditErr } = await adminClient
        .from('audit_logs')
        .select('entity_type, entity_id, action, reason, actor_id')
        .eq('entity_type', 'user')
        .eq('entity_id', targetUserId)
        .order('created_at', { ascending: false })
        .limit(1);
      expect(auditErr).toBeNull();
      expect(auditRows?.[0]).toEqual({
        entity_type: 'user',
        entity_id: targetUserId,
        action: 'user_revoke',
        reason: 'Resident sold apartment and moved out',
        actor_id: adminUserId,
      });

      // Both web and mobile refresh tokens for targetUserId MUST immediately fail on live GoTrue v2.199.0
      const anon = createClient(apiUrl, anonKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });
      const webRefresh = await anon.auth.refreshSession({ refresh_token: targetRefreshTokenWeb });
      const mobileRefresh = await anon.auth.refreshSession({
        refresh_token: targetRefreshTokenMobile,
      });
      expect(webRefresh.error).not.toBeNull();
      expect(mobileRefresh.error).not.toBeNull();

      // Even an un-expired access_token of the revoked user is rejected immediately because GoTrue deleted its session (401)
      const staleJwtAttempt = await POST(
        new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${targetAccessToken}`,
          },
          body: JSON.stringify({
            target_user_id: pendingUserId,
            reason: 'Revoked user stale JWT check',
          }),
        }),
      );
      expect(staleJwtAttempt.status).toBe(401);

      // Verify GoTrue app_metadata stayed Google OAuth and auth.sessions/refresh_tokens are 0
      const { data: revokedAuthLookup, error: revokedAuthErr } =
        await adminClient.auth.admin.getUserById(targetUserId);
      expect(revokedAuthErr).toBeNull();
      expect(revokedAuthLookup.user?.app_metadata).toEqual({
        provider: 'google',
        providers: ['google'],
      });

      if (localEnv?.dbUrl) {
        const counts = execFileSync(
          'psql',
          [
            localEnv.dbUrl,
            '--no-psqlrc',
            '--tuples-only',
            '--no-align',
            '-c',
            `SELECT (SELECT count(*)::int FROM auth.sessions WHERE user_id = '${targetUserId}') || '|' || (SELECT count(*)::int FROM auth.refresh_tokens WHERE user_id = '${targetUserId}' AND revoked = false);`,
          ],
          { encoding: 'utf8' },
        ).trim();
        expect(counts).toBe('0|0');
      }

      // Verify reactivating the revoked user via admin_manage_user permits clean subsequent login/refresh
      const adminCallerClient = createClient(apiUrl, anonKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        global: { headers: { Authorization: `Bearer ${adminAccessToken}` } },
      });
      const { data: reactivatedRow, error: reactivateErr } = await adminCallerClient
        .rpc('admin_manage_user', {
          p_target_user_id: targetUserId,
          p_role: 'member',
          p_flat_id: null,
          p_reason: 'Reactivated after verification',
        })
        .single<{ role: string; revoked_at: string | null }>();
      expect(reactivateErr).toBeNull();
      expect(reactivatedRow).toMatchObject({ role: 'member', revoked_at: null });

      const reactivatedSession = await mintSession(targetEmail, targetUserId);
      const reactivatedRefresh = await anon.auth.refreshSession({
        refresh_token: reactivatedSession.refreshToken,
      });
      expect(reactivatedRefresh.error).toBeNull();
      expect(reactivatedRefresh.data.session?.access_token).toBeTruthy();

      const { data: reactivatedAuthLookup } =
        await adminClient.auth.admin.getUserById(targetUserId);
      expect(reactivatedAuthLookup.user?.app_metadata).toEqual({
        provider: 'google',
        providers: ['google'],
      });
    });

    it('returns 400 for malformed JSON/Zod validation and 404 P0002 for missing target user', async () => {
      const { POST } = await import('@/app/api/admin/revoke-user/route');

      const badJsonRes = await POST(
        new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${adminAccessToken}`,
          },
          body: '{malformed',
        }),
      );
      expect(badJsonRes.status).toBe(400);
      expect(badJsonRes.headers.get('cache-control')).toBe('no-store, private');

      const invalidPayloadRes = await POST(
        new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${adminAccessToken}`,
          },
          body: JSON.stringify({
            target_user_id: 'not-a-uuid',
            reason: '   ',
          }),
        }),
      );
      expect(invalidPayloadRes.status).toBe(400);
      expect(invalidPayloadRes.headers.get('cache-control')).toBe('no-store, private');

      const missingUserRes = await POST(
        new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${adminAccessToken}`,
          },
          body: JSON.stringify({
            target_user_id: '99999999-9999-4999-8999-999999999999',
            reason: 'Non-existent user check',
          }),
        }),
      );
      expect(missingUserRes.status).toBe(404);
      expect(missingUserRes.headers.get('cache-control')).toBe('no-store, private');
      expect(await missingUserRes.json()).toMatchObject({ code: 'P0002' });
    });

    it('allows same-origin SSR cookie-authenticated admin mutation and cleans up cleanly', async () => {
      const { POST } = await import('@/app/api/admin/revoke-user/route');
      const ssrClient = createServerClient(apiUrl, anonKey, {
        cookies: {
          getAll: () => Array.from(cookieJar.entries(), ([name, value]) => ({ name, value })),
          setAll: (cookiesToSet) => {
            for (const { name, value, options } of cookiesToSet) {
              if (options?.maxAge === 0 || value === '') {
                cookieJar.delete(name);
              } else {
                cookieJar.set(name, value);
              }
            }
          },
        },
      });
      await ssrClient.auth.setSession({
        access_token: adminAccessToken,
        refresh_token: adminRefreshToken,
      });

      const cookieHeader = Array.from(cookieJar.entries(), ([k, v]) => `${k}=${v}`).join('; ');
      const sameOriginRes = await POST(
        new Request('http://127.0.0.1:3000/api/admin/revoke-user', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:3000',
            origin: 'http://127.0.0.1:3000',
            cookie: cookieHeader,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            target_user_id: pendingUserId,
            reason: 'Same-origin cookie revocation of unknown pending account',
          }),
        }),
      );

      expect(sameOriginRes.status).toBe(200);
      expect(sameOriginRes.headers.get('cache-control')).toBe('no-store, private');
      const body = (await sameOriginRes.json()) as { ok: boolean; user: { role: string } };
      expect(body.ok).toBe(true);
      expect(body.user.role).toBe('revoked');
    });
  },
);
