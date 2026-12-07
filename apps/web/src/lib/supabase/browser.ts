'use client';

import { createBrowserClient } from '@supabase/ssr';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getPublicSupabaseEnv } from '@/lib/env';

const noStoreBrowserFetch: typeof fetch = (input, init) => {
  const requestInit: RequestInit = init ? { ...init, cache: 'no-store' } : { cache: 'no-store' };
  return fetch(input, requestInit);
};

/**
 * Returns the browser-scoped `@supabase/ssr` client configured for PKCE OAuth and cookie persistence.
 * Enforces `cache: 'no-store'` on all Supabase API and Auth requests so authenticated responses
 * are strictly network-only. Never imports server-only modules or privileged credentials.
 */
export function getBrowserSupabaseClient(): SupabaseClient {
  const { url, anonKey } = getPublicSupabaseEnv();
  return createBrowserClient(url, anonKey, {
    global: {
      fetch: noStoreBrowserFetch,
    },
  });
}
