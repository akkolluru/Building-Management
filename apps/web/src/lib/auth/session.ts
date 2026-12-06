import 'server-only';

import { type UserRole, UserRoleSchema, type UserRow } from '@repo/shared';
import type { User } from '@supabase/supabase-js';
import { redirect } from 'next/navigation';
import { createServerCookieClient } from '@/lib/supabase/clients';

const ENCODED_SLASH_OR_BACKSLASH_REGEX = /^\/(?:%2f|%5c)/i;
const SCHEME_PREFIX_REGEX = /^[a-z][a-z0-9+.-]*:/i;

function hasControlCharOrBackslash(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) {
      return true;
    }
  }
  return false;
}

export type CurrentUserSession =
  | { status: 'anon' }
  | {
      status: 'authenticated';
      user: User;
      profile: UserRow;
    };

/**
 * Returns the canonical landing route for a live `public.users.role`.
 */
export function getRoleHomePath(role: UserRole): string {
  switch (role) {
    case 'admin':
      return '/admin';
    case 'member':
    case 'treasurer':
      return '/m';
    case 'pending':
      return '/pending';
    case 'revoked':
      return '/revoked';
    default: {
      const exhaustiveCheck: never = role;
      return exhaustiveCheck;
    }
  }
}

function isPathAllowedForRole(pathname: string, role: UserRole): boolean {
  switch (role) {
    case 'pending':
      return pathname === '/pending';
    case 'revoked':
      return pathname === '/revoked';
    case 'member':
    case 'treasurer':
      return pathname === '/m' || pathname.startsWith('/m/');
    case 'admin':
      return (
        pathname === '/admin' ||
        pathname.startsWith('/admin/') ||
        pathname === '/m' ||
        pathname.startsWith('/m/')
      );
    default: {
      const exhaustiveCheck: never = role;
      return exhaustiveCheck;
    }
  }
}

function hasDotSegment(pathname: string): boolean {
  const segments = pathname.split('/');
  for (const segment of segments) {
    if (!segment) {
      continue;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return true;
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      return true;
    }
  }
  return false;
}

/**
 * Validates that `next` is a safe relative application path permitted for `role`.
 * Rejects external URLs, protocol-relative URLs (`//`), backslashes, protocols,
 * dot-traversal segments, and routes outside `role`'s authorization boundary.
 */
export function isSafeNextPath(next: string | null, role: UserRole): string | null {
  if (!next || next.trim() !== next) {
    return null;
  }

  if (
    !next.startsWith('/') ||
    next.startsWith('//') ||
    hasControlCharOrBackslash(next) ||
    ENCODED_SLASH_OR_BACKSLASH_REGEX.test(next) ||
    /%5c/i.test(next) ||
    SCHEME_PREFIX_REGEX.test(next) ||
    next.includes('://')
  ) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(next, 'https://app.invalid');
  } catch {
    return null;
  }

  if (
    parsed.origin !== 'https://app.invalid' ||
    !parsed.pathname.startsWith('/') ||
    parsed.pathname.startsWith('//') ||
    hasDotSegment(parsed.pathname)
  ) {
    return null;
  }

  if (!isPathAllowedForRole(parsed.pathname, role)) {
    return null;
  }

  return `${parsed.pathname}${parsed.search}`;
}

/**
 * Verifies the active session via GoTrue `auth.getUser()` (never `getSession()`)
 * and resolves the caller's live row from `public.users` via RLS-scoped SSR client.
 */
export async function getCurrentUserSession(): Promise<CurrentUserSession> {
  const supabase = await createServerCookieClient();
  const { data, error } = await supabase.auth.getUser();

  if (error || !data.user) {
    return { status: 'anon' };
  }

  const { data: profile, error: profileError } = await supabase
    .from('users')
    .select(
      'id, email, full_name, requested_name, requested_flat_number, role, flat_id, revoked_at, created_at',
    )
    .eq('id', data.user.id)
    .maybeSingle<UserRow>();

  if (profileError) {
    if (profileError.code === '42501') {
      return { status: 'anon' };
    }
    throw new Error(`Failed to verify live user profile: ${profileError.message}`);
  }

  if (!profile) {
    return { status: 'anon' };
  }

  const parsedRole = UserRoleSchema.safeParse(profile.role);
  if (!parsedRole.success) {
    return { status: 'anon' };
  }

  const effectiveRole: UserRole = profile.revoked_at !== null ? 'revoked' : parsedRole.data;

  return {
    status: 'authenticated',
    user: data.user,
    profile: {
      ...profile,
      role: effectiveRole,
    },
  };
}

/**
 * Enforces an authenticated SSR session and optional role allow-list.
 * Redirects unauthenticated callers to `/login` and unauthorized roles to their role home path.
 */
export async function requireWebSession(
  allowedRoles?: readonly UserRole[],
): Promise<{ user: User; profile: UserRow }> {
  const session = await getCurrentUserSession();
  if (session.status === 'anon') {
    redirect('/login');
  }

  if (allowedRoles && !allowedRoles.includes(session.profile.role)) {
    redirect(getRoleHomePath(session.profile.role));
  }

  return {
    user: session.user,
    profile: session.profile,
  };
}
