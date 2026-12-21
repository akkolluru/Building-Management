import type { UserRole } from '@repo/shared';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { AuthSecretStore } from './secure-store.js';

export const DEFAULT_SUPABASE_FETCH_TIMEOUT_MS = 15_000;

export interface CreateMobileSupabaseClientOptions {
  url: string;
  anonKey: string;
  storage: AuthSecretStore;
  timeoutMs?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}

/**
 * Wraps `fetch` with an explicit `AbortController` timeout while preserving
 * any caller-provided `init?.signal` and cleaning up timers/listeners in `finally`.
 */
export function createTimeoutFetch(
  timeoutMs: number = DEFAULT_SUPABASE_FETCH_TIMEOUT_MS,
  baseFetch?: typeof fetch,
): typeof fetch {
  const effectiveTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_SUPABASE_FETCH_TIMEOUT_MS;

  return async (input, init) => {
    const activeFetch = baseFetch ?? globalThis.fetch;
    const controller = new AbortController();
    const callerSignal = init?.signal;

    const onCallerAbort = () => {
      controller.abort();
    };

    if (callerSignal !== undefined && callerSignal !== null) {
      if (callerSignal.aborted) {
        controller.abort();
      } else {
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      controller.abort();
    }, effectiveTimeoutMs);

    try {
      return await activeFetch(input, {
        ...init,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      if (callerSignal !== undefined && callerSignal !== null) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
    }
  };
}

/**
 * Creates a mobile-configured Supabase client backed by our offline-resilient SecureStoreAdapter
 * and a timeout-guarded `fetch` implementation.
 */
export function createMobileSupabaseClient({
  url,
  anonKey,
  storage,
  timeoutMs = DEFAULT_SUPABASE_FETCH_TIMEOUT_MS,
  fetchImpl,
}: CreateMobileSupabaseClientOptions): SupabaseClient {
  if (url.trim().length === 0) {
    throw new Error('Supabase URL must not be empty.');
  }
  if (anonKey.trim().length === 0) {
    throw new Error('Supabase anonKey must not be empty.');
  }

  return createClient(url, anonKey, {
    auth: {
      storage,
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
    },
    global: {
      fetch: createTimeoutFetch(timeoutMs, fetchImpl),
    },
  });
}

export interface MobileAuthSession {
  userId: string;
  accessToken: string;
  expiresAtEpochSeconds: number | null;
}

export interface MobileAuthError {
  message: string;
  code?: string | undefined;
  status?: number | undefined;
}

export interface LiveUserProfileRow {
  id: string;
  email: string;
  full_name: string;
  role: UserRole;
  flat_id: string | null;
}

export interface SubmitAccessRequestRpcParams {
  p_requested_name: string | null;
  p_requested_flat_number: string | null;
}

/**
 * Minimal Supabase auth/profile/RPC port consumed by `AuthController` so both real
 * `SupabaseClient` instances and deterministic test doubles share the same contract.
 */
export interface MobileSupabaseAuthPort {
  getSession(): Promise<{ session: MobileAuthSession | null; error: MobileAuthError | null }>;
  refreshSession(): Promise<{ session: MobileAuthSession | null; error: MobileAuthError | null }>;
  signInWithGoogleIdToken(
    idToken: string,
  ): Promise<{ session: MobileAuthSession | null; error: MobileAuthError | null }>;
  signOut(): Promise<{ error: MobileAuthError | null }>;
  fetchUserProfile(
    userId: string,
  ): Promise<{ data: LiveUserProfileRow | null; error: MobileAuthError | null }>;
  submitAccessRequest(
    params: SubmitAccessRequestRpcParams,
  ): Promise<{ error: MobileAuthError | null }>;
}

function toMobileAuthError(
  error: { message: string; code?: string | undefined; status?: number | undefined } | null,
): MobileAuthError | null {
  if (error === null) {
    return null;
  }
  return {
    message: error.message,
    ...(error.code !== undefined ? { code: error.code } : {}),
    ...(error.status !== undefined ? { status: error.status } : {}),
  };
}

function toMobileSession(
  session: {
    access_token: string;
    expires_at?: number | undefined;
    user: { id: string };
  } | null,
): MobileAuthSession | null {
  if (session === null) {
    return null;
  }
  return {
    userId: session.user.id,
    accessToken: session.access_token,
    expiresAtEpochSeconds: session.expires_at ?? null,
  };
}

/**
 * Adapts a real `@supabase/supabase-js` client to `MobileSupabaseAuthPort`.
 */
export function adaptSupabaseClient(client: SupabaseClient): MobileSupabaseAuthPort {
  return {
    async getSession() {
      const { data, error } = await client.auth.getSession();
      return {
        session: toMobileSession(data.session),
        error: toMobileAuthError(error),
      };
    },

    async refreshSession() {
      const { data, error } = await client.auth.refreshSession();
      return {
        session: toMobileSession(data.session),
        error: toMobileAuthError(error),
      };
    },

    async signInWithGoogleIdToken(idToken: string) {
      const { data, error } = await client.auth.signInWithIdToken({
        provider: 'google',
        token: idToken,
      });
      return {
        session: toMobileSession(data.session),
        error: toMobileAuthError(error),
      };
    },

    async signOut() {
      const { error } = await client.auth.signOut();
      return { error: toMobileAuthError(error) };
    },

    async fetchUserProfile(userId: string) {
      const { data, error } = await client
        .from('users')
        .select('id, email, full_name, role, flat_id')
        .eq('id', userId)
        .maybeSingle<LiveUserProfileRow>();

      return {
        data: data ?? null,
        error: toMobileAuthError(error),
      };
    },

    async submitAccessRequest(params: SubmitAccessRequestRpcParams) {
      const { error } = await client.rpc('submit_access_request', params);
      return { error: toMobileAuthError(error) };
    },
  };
}
