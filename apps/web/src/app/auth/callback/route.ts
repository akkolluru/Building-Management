import { isIP } from 'node:net';
import { type UserRole, UserRoleSchema, type UserRow } from '@repo/shared';
import { NextResponse } from 'next/server';
import { createSlidingWindowRateLimiter, jsonNoStore, resolveExpectedOrigin } from '@/lib/api-auth';
import { getRoleHomePath, isSafeNextPath } from '@/lib/auth/session';
import { createServerCookieClient } from '@/lib/supabase/clients';

export const dynamic = 'force-dynamic';
export const maxDuration = 15;

const authCallbackRateLimiter = createSlidingWindowRateLimiter({
  maxRequests: 30,
  windowMs: 60_000,
  maxKeys: 5_000,
});

/** Resets the in-memory per-IP rate limiter between unit tests. */
export function resetAuthCallbackRateLimitForTest(): void {
  authCallbackRateLimiter.reset();
}

function normalizeValidIp(raw: string | null | undefined): string | null {
  const candidate = raw?.trim();
  if (!candidate) {
    return null;
  }
  return isIP(candidate) !== 0 ? candidate.toLowerCase() : null;
}

function extractRightmostValidIp(headerValue: string | null): string | null {
  if (!headerValue) {
    return null;
  }
  const parts = headerValue.split(',');
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const valid = normalizeValidIp(parts[i]);
    if (valid) {
      return valid;
    }
  }
  return null;
}

function extractClientIp(request: Request): string {
  const vercelForwarded = extractRightmostValidIp(request.headers.get('x-vercel-forwarded-for'));
  if (vercelForwarded) {
    return vercelForwarded;
  }
  const realIp = normalizeValidIp(request.headers.get('x-real-ip'));
  if (realIp) {
    return realIp;
  }
  const forwardedFor = extractRightmostValidIp(request.headers.get('x-forwarded-for'));
  if (forwardedFor) {
    return forwardedFor;
  }
  return 'unknown';
}

function redirectNoStore(target: URL): NextResponse {
  const response = NextResponse.redirect(target);
  response.headers.set('Cache-Control', 'no-store, private');
  response.headers.set('Pragma', 'no-cache');
  response.headers.set('Vary', 'Cookie');
  return response;
}

function mapOAuthErrorCode(rawError: string): string {
  if (rawError === 'access_denied') {
    return 'oauth_cancelled';
  }
  return 'auth_error';
}

export async function GET(request: Request): Promise<NextResponse> {
  const requestUrl = new URL(request.url);
  const origin = resolveExpectedOrigin(request);
  if (!origin) {
    return jsonNoStore({ error: 'Invalid request origin' }, { status: 400 });
  }

  const oauthError = requestUrl.searchParams.get('error')?.trim();
  if (oauthError) {
    const mappedCode = mapOAuthErrorCode(oauthError);
    return redirectNoStore(new URL(`/login?error=${mappedCode}`, origin));
  }

  const code = requestUrl.searchParams.get('code')?.trim();
  if (!code) {
    return redirectNoStore(new URL('/login?error=missing_code', origin));
  }

  const clientIp = extractClientIp(request);
  const rateLimit = authCallbackRateLimiter.check(clientIp);
  if (!rateLimit.allowed) {
    return jsonNoStore(
      { error: 'Too many authentication attempts. Please retry later.' },
      { status: 429, headers: { 'Retry-After': String(rateLimit.retryAfterSec) } },
    );
  }

  const supabase = await createServerCookieClient();
  const { data: exchangeData, error: exchangeError } =
    await supabase.auth.exchangeCodeForSession(code);

  if (exchangeError || !exchangeData.user) {
    return redirectNoStore(new URL('/login?error=exchange_failed', origin));
  }

  const { data: profile, error: profileError } = await supabase
    .from('users')
    .select('id, role, revoked_at')
    .eq('id', exchangeData.user.id)
    .maybeSingle<Pick<UserRow, 'id' | 'role' | 'revoked_at'>>();

  if (profileError || !profile) {
    await supabase.auth.signOut().catch(() => undefined);
    return redirectNoStore(new URL('/login?error=profile_missing', origin));
  }

  const parsedRole = UserRoleSchema.safeParse(profile.role);
  if (!parsedRole.success) {
    await supabase.auth.signOut().catch(() => undefined);
    return redirectNoStore(new URL('/login?error=profile_missing', origin));
  }

  const effectiveRole: UserRole = profile.revoked_at !== null ? 'revoked' : parsedRole.data;
  const safeNext = isSafeNextPath(requestUrl.searchParams.get('next'), effectiveRole);
  const destinationPath = safeNext ?? getRoleHomePath(effectiveRole);

  return redirectNoStore(new URL(destinationPath, origin));
}
