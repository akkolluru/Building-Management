import {
  MAX_REQUESTED_FLAT_LENGTH,
  MAX_REQUESTED_NAME_LENGTH,
  SubmitAccessRequestSchema,
  type UserRole,
} from '@repo/shared';
import type {
  AccessRequestInput,
  AuthStatus,
  CachedUserProfile,
  MobileStoragePort,
} from '../contracts/index.js';
import type { GoogleSignInPort } from './google-signin.js';
import type { AuthSecretStore } from './secure-store.js';
import type {
  LiveUserProfileRow,
  MobileAuthError,
  MobileAuthSession,
  MobileSupabaseAuthPort,
} from './supabase-client.js';

export interface AuthSnapshot {
  status: AuthStatus;
  profile: CachedUserProfile | null;
  accessToken: string | null;
  isOfflineSession: boolean;
  revocationMessage: string | null;
}

export type AuthSnapshotListener = (snapshot: AuthSnapshot) => void;

export interface AuthControllerDeps {
  supabase: MobileSupabaseAuthPort;
  googleSignIn: GoogleSignInPort;
  secretStore: AuthSecretStore;
  storage: MobileStoragePort;
  /** Optional clock override for deterministic tests (epoch ms). */
  nowMs?: () => number;
  /** Optional connectivity probe used only when Supabase returns no session while a cached profile exists. */
  isOnline?: () => Promise<boolean>;
}

export class AccessRequestValidationError extends Error {
  readonly field: 'requestedName' | 'requestedFlatNumber';

  constructor(field: 'requestedName' | 'requestedFlatNumber', message: string) {
    super(message);
    this.name = 'AccessRequestValidationError';
    this.field = field;
  }
}

const TOKEN_REFRESH_LEEWAY_SECONDS = 30;
const DEFAULT_REVOCATION_MESSAGE =
  'Your access has been revoked. Local app data on this device has been cleared.';

export function isActiveUserRole(role: UserRole): boolean {
  return role === 'member' || role === 'treasurer' || role === 'admin';
}

export function isPrivilegedUserRole(role: UserRole): boolean {
  return role === 'treasurer' || role === 'admin';
}

export function statusForRole(role: UserRole): AuthStatus {
  if (role === 'revoked') {
    return 'revoked';
  }
  if (role === 'pending') {
    return 'pending';
  }
  return 'authenticated';
}

/**
 * Identifies server-side session revocation / banned-user / invalid_grant errors.
 * Deliberately excludes transient network failures so offline sessions are preserved.
 */
export function isRevocationError(error: MobileAuthError | null | undefined): boolean {
  if (error === null || error === undefined) {
    return false;
  }
  const code = (error.code ?? '').toLowerCase();
  const message = error.message.toLowerCase();

  if (
    code === 'invalid_grant' ||
    code === 'refresh_token_not_found' ||
    code === 'refresh_token_already_used' ||
    code === 'user_banned' ||
    code === 'session_revoked'
  ) {
    return true;
  }

  return (
    message.includes('invalid_grant') ||
    message.includes('invalid refresh token') ||
    message.includes('refresh token not found') ||
    message.includes('refresh token revoked') ||
    message.includes('token has been revoked') ||
    message.includes('user is banned')
  );
}

/**
 * Identifies connectivity / offline / timeout errors.
 */
export function isNetworkError(error: unknown): boolean {
  if (error === null || error === undefined) {
    return false;
  }

  if (typeof error === 'object' && 'status' in error) {
    const status = (error as { status?: unknown }).status;
    if (status === 0 || status === 502 || status === 503 || status === 504) {
      return true;
    }
  }

  const message =
    error instanceof Error
      ? error.message.toLowerCase()
      : typeof error === 'object' &&
          'message' in error &&
          typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message.toLowerCase()
        : '';

  if (error instanceof TypeError && (message.includes('fetch') || message.includes('network'))) {
    return true;
  }

  return (
    message.includes('network request failed') ||
    message.includes('failed to fetch') ||
    message.includes('fetch failed') ||
    message.includes('network error') ||
    message.includes('offline') ||
    message.includes('timed out') ||
    message.includes('timeout') ||
    message.includes('econnrefused') ||
    message.includes('enotfound') ||
    message.includes('etimedout') ||
    message.includes('econnreset')
  );
}

export function validateAccessRequestInput(input: AccessRequestInput): {
  p_requested_name: string | null;
  p_requested_flat_number: string | null;
} {
  const trimmedName = input.requestedName.trim();
  const trimmedFlat = input.requestedFlatNumber.trim();

  if (trimmedName.length > MAX_REQUESTED_NAME_LENGTH) {
    throw new AccessRequestValidationError(
      'requestedName',
      `Name must be at most ${MAX_REQUESTED_NAME_LENGTH} characters.`,
    );
  }
  if (trimmedFlat.length > MAX_REQUESTED_FLAT_LENGTH) {
    throw new AccessRequestValidationError(
      'requestedFlatNumber',
      `Flat number must be at most ${MAX_REQUESTED_FLAT_LENGTH} characters.`,
    );
  }

  const normalizedName = trimmedName.length > 0 ? trimmedName : null;
  const normalizedFlat = trimmedFlat.length > 0 ? trimmedFlat : null;

  const parsed = SubmitAccessRequestSchema.safeParse({
    requested_name: normalizedName,
    requested_flat_number: normalizedFlat,
  });

  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const field =
      firstIssue?.path[0] === 'requested_flat_number' ? 'requestedFlatNumber' : 'requestedName';
    throw new AccessRequestValidationError(
      field,
      firstIssue?.message ?? 'Invalid access request input.',
    );
  }

  return {
    p_requested_name: parsed.data.requested_name,
    p_requested_flat_number: parsed.data.requested_flat_number,
  };
}

/**
 * Pure, testable authentication state machine handling:
 * - Cold-start session restoration & offline expired-JWT retention
 * - Native Google Sign-In -> Supabase ID token exchange
 * - Immediate revocation wipe (`invalid_grant` or live `role = 'revoked'`)
 * - Treasurer/Admin -> Member demotion draft purge (`clearUserDrafts`)
 * - Full user-data wipe & Google account-selection reset on Sign Out
 * - Anti-enumeration free-text `submit_access_request` RPC
 */
export class AuthController {
  private readonly supabase: MobileSupabaseAuthPort;
  private readonly googleSignIn: GoogleSignInPort;
  private readonly secretStore: AuthSecretStore;
  private readonly storage: MobileStoragePort;
  private readonly nowMs: () => number;
  private readonly isOnline: (() => Promise<boolean>) | undefined;
  private readonly listeners = new Set<AuthSnapshotListener>();
  private authOpGeneration = 0;

  private snapshot: AuthSnapshot = {
    status: 'loading',
    profile: null,
    accessToken: null,
    isOfflineSession: false,
    revocationMessage: null,
  };

  constructor(deps: AuthControllerDeps) {
    this.supabase = deps.supabase;
    this.googleSignIn = deps.googleSignIn;
    this.secretStore = deps.secretStore;
    this.storage = deps.storage;
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.isOnline = deps.isOnline;
  }

  getSnapshot(): AuthSnapshot {
    return this.snapshot;
  }

  subscribe(listener: AuthSnapshotListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async initialize(): Promise<AuthSnapshot> {
    return this.syncSessionAndProfile({ forceRefresh: false });
  }

  async refreshProfile(): Promise<AuthSnapshot> {
    return this.syncSessionAndProfile({ forceRefresh: true });
  }

  async signInWithGoogle(): Promise<void> {
    const gen = this.authOpGeneration;
    const { idToken } = await this.googleSignIn.signIn();
    if (gen !== this.authOpGeneration) {
      return;
    }

    const { session, error } = await this.supabase.signInWithGoogleIdToken(idToken);
    if (gen !== this.authOpGeneration) {
      return;
    }

    if (isRevocationError(error)) {
      await this.performRevocationWipe(null, DEFAULT_REVOCATION_MESSAGE);
      throw new Error(DEFAULT_REVOCATION_MESSAGE);
    }

    if (error !== null || session === null) {
      throw new Error(error?.message ?? 'Unable to sign in with Google.');
    }

    const cachedProfile = await this.secretStore.getCachedUserProfile();
    if (gen !== this.authOpGeneration) {
      return;
    }
    await this.resolveOnlineProfile(session, cachedProfile, gen);
  }

  async signOut(): Promise<void> {
    const gen = ++this.authOpGeneration;
    const cachedProfile = await this.secretStore.getCachedUserProfile();
    const userId = this.snapshot.profile?.user_id ?? cachedProfile?.user_id ?? null;

    if (userId !== null) {
      await this.storage.wipeUserData(userId);
    }

    try {
      await this.supabase.signOut();
    } catch {
      // Best-effort remote sign-out; local secrets are still wiped below.
    }

    try {
      await this.googleSignIn.signOut();
    } catch {
      // Best-effort Google account cache clear; local secrets are still wiped below.
    }

    await this.secretStore.clearAllAuthSecrets();

    if (gen !== this.authOpGeneration) {
      return;
    }

    this.setSnapshot({
      status: 'unauthenticated',
      profile: null,
      accessToken: null,
      isOfflineSession: false,
      revocationMessage: null,
    });
  }

  async submitAccessRequest(input: AccessRequestInput): Promise<void> {
    const rpcParams = validateAccessRequestInput(input);
    const { error } = await this.supabase.submitAccessRequest(rpcParams);

    if (error === null) {
      return;
    }

    if (error.code === '42501') {
      throw new Error(
        'Your account status may have changed. Tap "Check Approval Status" to refresh.',
      );
    }

    throw new Error(
      error.message.length > 0
        ? error.message
        : 'Unable to submit your access request right now. Please try again.',
    );
  }

  private async syncSessionAndProfile(options: { forceRefresh: boolean }): Promise<AuthSnapshot> {
    const gen = this.authOpGeneration;
    const cachedProfile = await this.secretStore.getCachedUserProfile();
    if (gen !== this.authOpGeneration) {
      return this.snapshot;
    }

    let sessionResult: { session: MobileAuthSession | null; error: MobileAuthError | null };

    try {
      sessionResult = await this.supabase.getSession();
    } catch (err: unknown) {
      if (gen !== this.authOpGeneration) {
        return this.snapshot;
      }
      if (isNetworkError(err)) {
        return this.retainOfflineSessionIfAvailable(cachedProfile, null);
      }
      throw err;
    }

    if (gen !== this.authOpGeneration) {
      return this.snapshot;
    }

    if (isRevocationError(sessionResult.error)) {
      return this.performRevocationWipe(cachedProfile?.user_id ?? null, DEFAULT_REVOCATION_MESSAGE);
    }

    if (isNetworkError(sessionResult.error)) {
      return this.retainOfflineSessionIfAvailable(cachedProfile, null);
    }

    let activeSession = sessionResult.session;

    if (activeSession === null) {
      if (
        cachedProfile !== null &&
        cachedProfile.role !== 'revoked' &&
        this.isOnline !== undefined
      ) {
        const online = await this.isOnline().catch(() => false);
        if (gen !== this.authOpGeneration) {
          return this.snapshot;
        }
        if (!online) {
          return this.retainOfflineSessionIfAvailable(cachedProfile, null);
        }
      }

      if (gen !== this.authOpGeneration) {
        return this.snapshot;
      }

      if (cachedProfile !== null) {
        await this.secretStore.clearCachedUserProfile();
      }
      if (gen !== this.authOpGeneration) {
        return this.snapshot;
      }
      return this.setSnapshot({
        status: 'unauthenticated',
        profile: null,
        accessToken: null,
        isOfflineSession: false,
        revocationMessage: null,
      });
    }

    const nowEpochSeconds = Math.floor(this.nowMs() / 1000);
    const isExpired =
      activeSession.expiresAtEpochSeconds !== null &&
      activeSession.expiresAtEpochSeconds <= nowEpochSeconds + TOKEN_REFRESH_LEEWAY_SECONDS;

    if (isExpired || options.forceRefresh) {
      let refreshResult: { session: MobileAuthSession | null; error: MobileAuthError | null };
      try {
        refreshResult = await this.supabase.refreshSession();
      } catch (err: unknown) {
        if (gen !== this.authOpGeneration) {
          return this.snapshot;
        }
        if (isNetworkError(err)) {
          return this.retainOfflineSessionIfAvailable(cachedProfile, null);
        }
        throw err;
      }

      if (gen !== this.authOpGeneration) {
        return this.snapshot;
      }

      if (isRevocationError(refreshResult.error)) {
        return this.performRevocationWipe(
          activeSession.userId ?? cachedProfile?.user_id ?? null,
          DEFAULT_REVOCATION_MESSAGE,
        );
      }

      if (isNetworkError(refreshResult.error)) {
        return this.retainOfflineSessionIfAvailable(cachedProfile, null);
      }

      if (refreshResult.session !== null) {
        activeSession = refreshResult.session;
      } else if (isExpired) {
        return this.retainOfflineSessionIfAvailable(cachedProfile, null);
      }
    }

    return this.resolveOnlineProfile(activeSession, cachedProfile, gen);
  }

  private async resolveOnlineProfile(
    session: MobileAuthSession,
    cachedProfile: CachedUserProfile | null,
    expectedGen: number,
  ): Promise<AuthSnapshot> {
    let profileResult: { data: LiveUserProfileRow | null; error: MobileAuthError | null };

    try {
      profileResult = await this.supabase.fetchUserProfile(session.userId);
    } catch (err: unknown) {
      if (expectedGen !== this.authOpGeneration) {
        return this.snapshot;
      }
      if (isNetworkError(err)) {
        return this.retainOfflineSessionIfAvailable(cachedProfile, session.accessToken);
      }
      throw err;
    }

    if (expectedGen !== this.authOpGeneration) {
      return this.snapshot;
    }

    if (isRevocationError(profileResult.error)) {
      return this.performRevocationWipe(session.userId, DEFAULT_REVOCATION_MESSAGE);
    }

    if (isNetworkError(profileResult.error)) {
      return this.retainOfflineSessionIfAvailable(cachedProfile, session.accessToken);
    }

    if (profileResult.error !== null) {
      if (cachedProfile !== null && cachedProfile.user_id === session.userId) {
        return this.retainOfflineSessionIfAvailable(cachedProfile, session.accessToken);
      }
      return this.setSnapshot({
        status: 'unauthenticated',
        profile: null,
        accessToken: null,
        isOfflineSession: false,
        revocationMessage: null,
      });
    }

    const liveRow = profileResult.data;
    if (liveRow === null || liveRow.role === 'revoked') {
      return this.performRevocationWipe(session.userId, DEFAULT_REVOCATION_MESSAGE);
    }

    const priorProfile =
      this.snapshot.profile?.user_id === liveRow.id
        ? this.snapshot.profile
        : cachedProfile?.user_id === liveRow.id
          ? cachedProfile
          : null;

    if (
      priorProfile !== null &&
      isPrivilegedUserRole(priorProfile.role) &&
      liveRow.role === 'member'
    ) {
      await this.storage.clearUserDrafts(liveRow.id);
      if (expectedGen !== this.authOpGeneration) {
        return this.snapshot;
      }
    }

    const nextProfile: CachedUserProfile = {
      user_id: liveRow.id,
      email: liveRow.email,
      full_name: liveRow.full_name,
      role: liveRow.role,
      flat_id: liveRow.flat_id,
      cached_at_iso: new Date(this.nowMs()).toISOString(),
    };

    if (expectedGen !== this.authOpGeneration) {
      return this.snapshot;
    }

    await this.secretStore.setCachedUserProfile(nextProfile);

    if (expectedGen !== this.authOpGeneration) {
      return this.snapshot;
    }

    return this.setSnapshot({
      status: statusForRole(nextProfile.role),
      profile: nextProfile,
      accessToken: session.accessToken,
      isOfflineSession: false,
      revocationMessage: null,
    });
  }

  private retainOfflineSessionIfAvailable(
    cachedProfile: CachedUserProfile | null,
    accessToken: string | null,
  ): AuthSnapshot {
    if (cachedProfile === null || cachedProfile.role === 'revoked') {
      return this.setSnapshot({
        status: 'unauthenticated',
        profile: null,
        accessToken: null,
        isOfflineSession: false,
        revocationMessage: null,
      });
    }

    return this.setSnapshot({
      status: statusForRole(cachedProfile.role),
      profile: cachedProfile,
      accessToken,
      isOfflineSession: true,
      revocationMessage: null,
    });
  }

  private async performRevocationWipe(
    userId: string | null,
    revocationMessage: string,
  ): Promise<AuthSnapshot> {
    this.authOpGeneration += 1;

    if (userId !== null) {
      try {
        await this.storage.wipeUserData(userId);
      } catch {
        // Best-effort SQLite/file wipe; remaining revocation steps must still execute.
      }
    }

    try {
      await this.secretStore.clearAllAuthSecrets();
    } catch {
      // Best-effort SecureStore wipe; remaining revocation steps must still execute.
    }

    try {
      await this.supabase.signOut();
    } catch {
      // Best-effort Supabase in-memory session/timer reset; remaining steps must still execute.
    }

    try {
      await this.googleSignIn.signOut();
    } catch {
      // Best-effort Google account reset; revocation transition must still succeed.
    }

    return this.setSnapshot({
      status: 'revoked',
      profile: null,
      accessToken: null,
      isOfflineSession: false,
      revocationMessage,
    });
  }

  private setSnapshot(next: AuthSnapshot): AuthSnapshot {
    this.snapshot = next;
    for (const listener of this.listeners) {
      listener(next);
    }
    return next;
  }
}
