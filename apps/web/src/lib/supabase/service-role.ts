import 'server-only';

import { UuidSchema } from '@repo/shared';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { getPublicSupabaseEnv } from '@/lib/env';
import { getServiceRoleKey } from '@/lib/server-env';
import { createAnonClient, noStoreFetch } from '@/lib/supabase/clients';

/**
 * Private service_role client factory — strictly contained to this module.
 * Never export createServiceRoleClient() or expose SUPABASE_SERVICE_ROLE_KEY outside this boundary.
 */
function createServiceRoleClient(): SupabaseClient {
  const { url } = getPublicSupabaseEnv();
  const serviceRoleKey = getServiceRoleKey();

  return createClient(url, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: {
      fetch: noStoreFetch,
    },
  });
}

/**
 * Authorized service_role Site 1 (Sprint 1 `API-03`):
 * Globally revokes all active GoTrue sessions and refresh tokens for `targetUserId`.
 *
 * Empirical GoTrue v2.199.0 + @supabase/auth-js@2.120.0 findings:
 * - `auth.admin.signOut(jwt, 'global')` sends `POST /auth/v1/logout?scope=global` using the user's JWT,
 *   NOT a user UUID (`admin.signOut(userId)` fails with `403 invalid JWT`), and GoTrue v2.199.0 has no
 *   `/admin/users/{id}/logout` or `/admin/users/{id}/sessions` endpoint (`404`).
 * - When `targetUserJwtOptional` is absent (e.g., called by an Admin revoking another user), we fetch
 *   the target user's email via `admin.getUserById`, mint a short-lived ephemeral session via
 *   `admin.generateLink({ type: 'magiclink' })` + `anon.auth.verifyOtp`, invoke
 *   `admin.signOut(ephemeralJwt, 'global')` (which deletes all rows in `auth.sessions` and revokes
 *   all `auth.refresh_tokens` for `targetUserId`), and restore original `app_metadata`.
 */
export async function adminRevokeGlobalSignOut(
  targetUserId: string,
  targetUserJwtOptional?: string,
): Promise<void> {
  const parsedId = UuidSchema.safeParse(targetUserId);
  if (!parsedId.success) {
    throw new Error('targetUserId must be a valid UUID.');
  }

  const adminClient = createServiceRoleClient();
  const trimmedOptionalJwt = targetUserJwtOptional?.trim();

  if (trimmedOptionalJwt) {
    const { data: tokenOwner, error: tokenLookupError } =
      await adminClient.auth.getUser(trimmedOptionalJwt);

    if (!tokenLookupError && tokenOwner.user) {
      if (tokenOwner.user.id !== parsedId.data) {
        throw new Error('Provided targetUserJwtOptional does not belong to targetUserId.');
      }

      const { error: directSignOutError } = await adminClient.auth.admin.signOut(
        trimmedOptionalJwt,
        'global',
      );
      if (!directSignOutError) {
        return;
      }
    }
  }

  const { data: userData, error: userLookupError } = await adminClient.auth.admin.getUserById(
    parsedId.data,
  );
  if (userLookupError || !userData.user?.email) {
    throw new Error(
      `Failed to resolve target user (${parsedId.data}) in GoTrue Admin API: ${
        userLookupError?.message ?? 'missing user email'
      }`,
    );
  }

  const previousAppMetadata = { ...(userData.user.app_metadata ?? {}) };

  const { data: linkData, error: linkError } = await adminClient.auth.admin.generateLink({
    type: 'magiclink',
    email: userData.user.email,
  });
  const hashedToken = linkData.properties?.hashed_token;
  if (linkError || !hashedToken) {
    throw new Error(
      `Failed to generate ephemeral revocation link for user (${parsedId.data}): ${
        linkError?.message ?? 'missing hashed_token'
      }`,
    );
  }

  const ephemeralClient = createAnonClient();
  const { data: otpData, error: otpError } = await ephemeralClient.auth.verifyOtp({
    token_hash: hashedToken,
    type: 'magiclink',
  });
  const ephemeralAccessToken = otpData.session?.access_token;
  if (otpError || !ephemeralAccessToken) {
    throw new Error(
      `Failed to establish ephemeral session for global sign-out (${parsedId.data}): ${
        otpError?.message ?? 'missing session access_token'
      }`,
    );
  }

  let primaryError: Error | null = null;

  try {
    const { error: globalSignOutError } = await adminClient.auth.admin.signOut(
      ephemeralAccessToken,
      'global',
    );
    if (globalSignOutError) {
      primaryError = new Error(
        `GoTrue global sign-out failed for user (${parsedId.data}): ${globalSignOutError.message}`,
      );
    }
  } catch (err) {
    primaryError =
      err instanceof Error
        ? err
        : new Error(`GoTrue global sign-out failed for user (${parsedId.data}): unexpected error`);
  } finally {
    try {
      const { error: restoreMetadataError } = await adminClient.auth.admin.updateUserById(
        parsedId.data,
        { app_metadata: previousAppMetadata },
      );
      if (restoreMetadataError) {
        const restoreMessage = `failed to restore app_metadata for (${parsedId.data}): ${restoreMetadataError.message}`;
        if (primaryError) {
          console.error(`After global sign-out failure, ${restoreMessage}`);
        } else {
          primaryError = new Error(`Global sign-out succeeded, but ${restoreMessage}`);
        }
      }
    } catch (restoreErr) {
      const restoreMessage = restoreErr instanceof Error ? restoreErr.message : 'unexpected error';
      if (primaryError) {
        console.error(
          `After global sign-out failure, failed to restore app_metadata for (${parsedId.data}): ${restoreMessage}`,
        );
      } else {
        primaryError = new Error(
          `Global sign-out succeeded, but failed to restore app_metadata for (${parsedId.data}): ${restoreMessage}`,
        );
      }
    }
  }

  if (primaryError) {
    throw primaryError;
  }
}

/**
 * Authorized service_role Site 2 (Sprint 3 `API-02` / `OPS-01`):
 * `/api/health` keepalive & database schema readiness probe.
 * Executes a real `SELECT id FROM public.app_settings LIMIT 1` to prevent Supabase inactivity
 * pausing and verify singleton settings readiness.
 */
export async function probeDatabaseHealth(): Promise<void> {
  const adminClient = createServiceRoleClient();

  const { data, error } = await adminClient
    .from('app_settings')
    .select('id')
    .limit(1)
    .maybeSingle<{ id: number }>();

  if (error) {
    throw new Error(`Database health probe failed: ${error.message}`);
  }

  if (!data) {
    throw new Error('Database health probe failed: app_settings singleton row is missing.');
  }
}

/*
 * Authorized service_role Site 3 (Sprint 7 `AI-01` / `AI-02`):
 * `create_ai_parse_log` server-side Gemini parse log write, rate-limit check, and voice-note fetch/purge.
 *
 * Authorized service_role Site 4 (Sprint 8 `OPS-02`):
 * `/api/cron/cleanup-orphans` orphaned Storage object cleanup (`receipts`, `voice-notes`).
 */
