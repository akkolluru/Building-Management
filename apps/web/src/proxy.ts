import { createServerClient } from '@supabase/ssr';
import { type NextRequest, NextResponse } from 'next/server';
import { getPublicSupabaseEnv } from '@/lib/env';
import { noStoreFetch } from '@/lib/supabase/clients';

const NO_STORE_PATH_PREFIXES = [
  '/login',
  '/pending',
  '/revoked',
  '/m',
  '/admin',
  '/auth/callback',
] as const;

function isNoStoreAppPath(pathname: string): boolean {
  if (pathname === '/') {
    return true;
  }

  return NO_STORE_PATH_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

function applyNoStoreHeaders(response: NextResponse): void {
  response.headers.set('Cache-Control', 'no-store, private');
  response.headers.set('Pragma', 'no-cache');
  response.headers.set('Vary', 'Cookie');
}

export async function proxy(request: NextRequest): Promise<NextResponse> {
  const { pathname } = request.nextUrl;
  if (
    pathname === '/_next' ||
    pathname.startsWith('/_next/') ||
    pathname === '/manifest.webmanifest' ||
    pathname === '/sw.js'
  ) {
    return NextResponse.next();
  }

  let response = NextResponse.next({
    request,
  });

  if (pathname !== '/auth/callback') {
    const { url, anonKey } = getPublicSupabaseEnv();
    const supabase = createServerClient(url, anonKey, {
      global: {
        fetch: noStoreFetch,
      },
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          for (const { name, value } of cookiesToSet) {
            request.cookies.set(name, value);
          }

          response = NextResponse.next({
            request,
          });

          for (const { name, value, options } of cookiesToSet) {
            response.cookies.set(name, value, options);
          }
        },
      },
    });

    await supabase.auth.getUser();
  }

  if (isNoStoreAppPath(pathname)) {
    applyNoStoreHeaders(response);
  }

  return response;
}

export const config = {
  matcher: [
    '/((?!api(?:/|$)|_next(?:/|$)|favicon.ico|manifest\\.webmanifest$|sw\\.js$|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)',
  ],
};
