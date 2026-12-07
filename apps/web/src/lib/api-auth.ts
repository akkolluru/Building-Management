import 'server-only';

import { createHash, timingSafeEqual } from 'node:crypto';
import type { ActiveUserRole, UserRow } from '@repo/shared';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';
import { getCronSecret } from '@/lib/server-env';
import { createCallerBearerClient, createServerCookieClient } from '@/lib/supabase/clients';

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const BEARER_HEADER_REGEX = /^Bearer\s+(\S+)$/i;
const INVALID_HOST_CHARS_REGEX = /[\\@/?#\s]/;

export type ApiAuthenticatedUser = Pick<
  UserRow,
  'id' | 'email' | 'full_name' | 'role' | 'flat_id' | 'revoked_at'
>;

export type ApiAuthResult =
  | {
      ok: true;
      user: ApiAuthenticatedUser;
      authUser: User;
      supabase: SupabaseClient;
      authMethod: 'bearer' | 'cookie';
    }
  | {
      ok: false;
      response: NextResponse;
    };

/**
 * Returns a JSON response with strict no-store cache headers to prevent CDN/proxy token leakage.
 */
export function jsonNoStore<T>(body: T, init?: ResponseInit): NextResponse<T> {
  const headers = new Headers(init?.headers);
  headers.set('Cache-Control', 'no-store, private');
  headers.set('Pragma', 'no-cache');
  headers.set('Vary', 'Authorization, Cookie');

  return NextResponse.json(body, {
    ...init,
    headers,
  });
}

/**
 * Resolves the caller-facing request origin (`scheme://host[:port]`) from `x-forwarded-host`,
 * `host`, and `x-forwarded-proto`, falling back to `request.url` only when host headers are absent.
 * Returns `null` when host or protocol headers are malformed or unsafe.
 */
export function resolveExpectedOrigin(request: Request): string | null {
  const rawForwardedHost = request.headers.get('x-forwarded-host');
  const rawHostHeader = request.headers.get('host');

  let targetHost: string | undefined;
  if (rawForwardedHost !== null) {
    targetHost = rawForwardedHost.split(',')[0]?.trim();
    if (!targetHost) {
      return null;
    }
  } else if (rawHostHeader !== null) {
    targetHost = rawHostHeader.trim();
    if (!targetHost) {
      return null;
    }
  }

  let fallbackUrl: URL | null;
  try {
    fallbackUrl = new URL(request.url);
  } catch {
    fallbackUrl = null;
  }

  if (targetHost === undefined) {
    if (!fallbackUrl || fallbackUrl.origin === 'null') {
      return null;
    }
    return fallbackUrl.origin;
  }

  if (INVALID_HOST_CHARS_REGEX.test(targetHost)) {
    return null;
  }

  const forwardedProto = request.headers
    .get('x-forwarded-proto')
    ?.split(',')[0]
    ?.trim()
    .toLowerCase();
  const fallbackProto = fallbackUrl?.protocol.replace(':', '').toLowerCase();
  const proto = forwardedProto || fallbackProto || 'https';

  if (proto !== 'http' && proto !== 'https') {
    return null;
  }

  try {
    const parsed = new URL(`${proto}://${targetHost}`);
    if (
      parsed.origin === 'null' ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      parsed.username !== '' ||
      parsed.password !== ''
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Validates same-origin request constraints against `Host` / `x-forwarded-host` + protocol.
 * Rejects any cross-origin `Origin` (or `Sec-Fetch-Site: cross-site`) with `403`, and requires
 * a matching `Origin` header when a state-changing request authenticates via cookies.
 */
export function verifySameOrigin(
  request: Request,
  options?: { requireOrigin?: boolean },
): NextResponse | null {
  const fetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (fetchSite === 'cross-site') {
    return jsonNoStore({ error: 'Forbidden: cross-site request rejected' }, { status: 403 });
  }

  const isStateChanging = STATE_CHANGING_METHODS.has(request.method.toUpperCase());
  const hasBearerHeader = BEARER_HEADER_REGEX.test(
    request.headers.get('authorization')?.trim() ?? '',
  );
  const hasCookieHeader = Boolean(request.headers.get('cookie')?.trim());

  if (
    (options?.requireOrigin || (isStateChanging && !hasBearerHeader && hasCookieHeader)) &&
    fetchSite &&
    fetchSite !== 'same-origin' &&
    fetchSite !== 'none'
  ) {
    return jsonNoStore({ error: 'Forbidden: cross-origin fetch site rejected' }, { status: 403 });
  }

  const originHeader = request.headers.get('origin')?.trim();
  if (originHeader !== undefined) {
    if (!originHeader || originHeader === 'null') {
      return jsonNoStore({ error: 'Forbidden: invalid Origin header' }, { status: 403 });
    }

    const expectedOrigin = resolveExpectedOrigin(request);
    if (!expectedOrigin) {
      return jsonNoStore({ error: 'Forbidden: unable to resolve request origin' }, { status: 403 });
    }

    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(originHeader);
    } catch {
      return jsonNoStore({ error: 'Forbidden: malformed Origin header' }, { status: 403 });
    }

    if (
      parsedOrigin.origin === 'null' ||
      parsedOrigin.origin !== originHeader ||
      parsedOrigin.origin !== expectedOrigin
    ) {
      return jsonNoStore({ error: 'Forbidden: cross-origin request rejected' }, { status: 403 });
    }

    return null;
  }

  if (options?.requireOrigin || (isStateChanging && !hasBearerHeader && hasCookieHeader)) {
    return jsonNoStore(
      { error: 'Forbidden: Origin header is required for cookie-authenticated mutations' },
      { status: 403 },
    );
  }

  return null;
}

/**
 * Verifies authentication (`Authorization: Bearer <jwt>` preferred, else same-origin SSR cookie)
 * via GoTrue `auth.getUser()`, then verifies the caller's live DB role in `public.users` via
 * the caller's RLS-scoped Supabase client.
 */
export async function requireApiRole(
  request: Request,
  allowedRoles: readonly ActiveUserRole[],
): Promise<ApiAuthResult> {
  const originRejection = verifySameOrigin(request);
  if (originRejection) {
    return { ok: false, response: originRejection };
  }

  const rawAuthHeader = request.headers.get('authorization');
  let authMethod: 'bearer' | 'cookie';
  let callerSupabase: SupabaseClient;
  let authUser: User;

  if (rawAuthHeader !== null) {
    const match = BEARER_HEADER_REGEX.exec(rawAuthHeader.trim());
    const token = match?.[1];
    if (!token) {
      return {
        ok: false,
        response: jsonNoStore({ error: 'Unauthorized: invalid Bearer token' }, { status: 401 }),
      };
    }

    authMethod = 'bearer';
    callerSupabase = createCallerBearerClient(token);
    const { data, error } = await callerSupabase.auth.getUser(token);
    if (error || !data.user) {
      return {
        ok: false,
        response: jsonNoStore(
          { error: 'Unauthorized: invalid or expired session token' },
          { status: 401 },
        ),
      };
    }
    authUser = data.user;
  } else {
    authMethod = 'cookie';
    callerSupabase = await createServerCookieClient();
    const { data, error } = await callerSupabase.auth.getUser();
    if (error || !data.user) {
      return {
        ok: false,
        response: jsonNoStore({ error: 'Unauthorized: authentication required' }, { status: 401 }),
      };
    }

    if (STATE_CHANGING_METHODS.has(request.method.toUpperCase())) {
      const cookieOriginRejection = verifySameOrigin(request, { requireOrigin: true });
      if (cookieOriginRejection) {
        return { ok: false, response: cookieOriginRejection };
      }
    }

    authUser = data.user;
  }

  const { data: userRow, error: userError } = await callerSupabase
    .from('users')
    .select('id, email, full_name, role, flat_id, revoked_at')
    .eq('id', authUser.id)
    .maybeSingle<ApiAuthenticatedUser>();

  if (userError) {
    if (userError.code === '42501') {
      return {
        ok: false,
        response: jsonNoStore({ error: 'Forbidden: access denied' }, { status: 403 }),
      };
    }
    return {
      ok: false,
      response: jsonNoStore({ error: 'Failed to verify user authorization' }, { status: 500 }),
    };
  }

  if (!userRow || userRow.revoked_at !== null) {
    return {
      ok: false,
      response: jsonNoStore({ error: 'Forbidden: active user account required' }, { status: 403 }),
    };
  }

  if (!allowedRoles.some((role) => role === userRow.role)) {
    return {
      ok: false,
      response: jsonNoStore({ error: 'Forbidden: insufficient role permissions' }, { status: 403 }),
    };
  }

  return {
    ok: true,
    user: userRow,
    authUser,
    supabase: callerSupabase,
    authMethod,
  };
}

/**
 * Constant-time verification of `Authorization: Bearer <CRON_SECRET>` using SHA-256 digests
 * and `crypto.timingSafeEqual`. Fails closed when `CRON_SECRET` is missing or empty.
 */
export function verifyCronSecret(request: Request): boolean {
  let expectedSecret: string;
  try {
    expectedSecret = getCronSecret();
  } catch {
    return false;
  }

  const rawAuthHeader = request.headers.get('authorization');
  if (!rawAuthHeader) {
    return false;
  }

  const match = /^Bearer\s+(.+)$/i.exec(rawAuthHeader.trim());
  const providedSecret = match?.[1]?.trim();
  if (!providedSecret) {
    return false;
  }

  const providedDigest = createHash('sha256').update(providedSecret, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expectedSecret, 'utf8').digest();

  return timingSafeEqual(providedDigest, expectedDigest);
}
