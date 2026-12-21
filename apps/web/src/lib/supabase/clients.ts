import 'server-only';

import { createServerClient } from '@supabase/ssr';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { cookies } from 'next/headers';
import { getPublicSupabaseEnv } from '@/lib/env';

const DEFAULT_SUPABASE_FETCH_TIMEOUT_MS = 10_000;

/**
 * Fetch wrapper enforcing `cache: 'no-store'` and a bounded timeout on all Supabase API and Auth requests.
 */
export const noStoreFetch: typeof fetch = (input, init) => {
  const timeoutSignal = AbortSignal.timeout(DEFAULT_SUPABASE_FETCH_TIMEOUT_MS);
  let signal: AbortSignal = timeoutSignal;

  if (init?.signal) {
    signal =
      typeof AbortSignal.any === 'function'
        ? AbortSignal.any([init.signal, timeoutSignal])
        : init.signal;
  }

  const requestInit: RequestInit = init
    ? { ...init, cache: 'no-store', signal }
    : { cache: 'no-store', signal };
  return fetch(input, requestInit);
};

/**
 * Creates a stateless anonymous Supabase client (anon key, no session persistence).
 */
export function createAnonClient(): SupabaseClient {
  const { url, anonKey } = getPublicSupabaseEnv();
  return createClient(url, anonKey, {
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
 * Creates an RLS-scoped server Supabase client bound to a caller's Bearer JWT.
 * Never persists sessions or refreshes tokens automatically.
 */
export function createCallerBearerClient(accessToken: string): SupabaseClient {
  const trimmedToken = accessToken.trim();
  if (!trimmedToken) {
    throw new Error('Caller access token must be a non-empty Bearer JWT.');
  }

  const { url, anonKey } = getPublicSupabaseEnv();
  return createClient(url, anonKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: {
      fetch: noStoreFetch,
      headers: {
        Authorization: `Bearer ${trimmedToken}`,
      },
    },
  });
}

/**
 * Creates an RLS-scoped SSR Supabase client backed by Next.js request cookies.
 */
export async function createServerCookieClient(): Promise<SupabaseClient> {
  const { url, anonKey } = getPublicSupabaseEnv();
  const cookieStore = await cookies();

  return createServerClient(url, anonKey, {
    global: {
      fetch: noStoreFetch,
    },
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(cookiesToSet) {
        try {
          for (const { name, value, options } of cookiesToSet) {
            cookieStore.set(name, value, options);
          }
        } catch {
          // Next.js Server Components expose read-only cookies; Route Handlers & Middleware persist refreshes.
        }
      },
    },
  });
}
