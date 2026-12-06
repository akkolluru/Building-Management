'use client';

import { createBrowserClient } from '@supabase/ssr';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getPublicSupabaseEnv } from '@/lib/env';

/**
 * Returns the browser-scoped `@supabase/ssr` client configured for PKCE OAuth and cookie persistence.
 * Never imports server-only modules or privileged credentials, and reads public env at call time
 * so `next build` succeeds without `.env.local`.
 */
export function getBrowserSupabaseClient(): SupabaseClient {
  const { url, anonKey } = getPublicSupabaseEnv();
  return createBrowserClient(url, anonKey);
}
