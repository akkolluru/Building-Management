export interface PublicSupabaseEnv {
  url: string;
  anonKey: string;
}

/**
 * Reads and validates public Supabase environment variables at runtime.
 * Never evaluates at module import time so `next build` succeeds without `.env.local`.
 */
export function getPublicSupabaseEnv(): PublicSupabaseEnv {
  const rawUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const rawAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();

  if (!rawUrl) {
    throw new Error('Missing or empty NEXT_PUBLIC_SUPABASE_URL environment variable.');
  }
  if (!rawAnonKey) {
    throw new Error('Missing or empty NEXT_PUBLIC_SUPABASE_ANON_KEY environment variable.');
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error('NEXT_PUBLIC_SUPABASE_URL must be a valid HTTP/HTTPS URL.');
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('NEXT_PUBLIC_SUPABASE_URL must use http: or https: protocol.');
  }

  return {
    url: rawUrl,
    anonKey: rawAnonKey,
  };
}
