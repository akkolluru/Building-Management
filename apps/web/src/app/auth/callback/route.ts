import { type UserRole, UserRoleSchema, type UserRow } from '@repo/shared';
import { NextResponse } from 'next/server';
import { jsonNoStore, resolveExpectedOrigin } from '@/lib/api-auth';
import { getRoleHomePath, isSafeNextPath } from '@/lib/auth/session';
import { createServerCookieClient } from '@/lib/supabase/clients';

export const dynamic = 'force-dynamic';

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
