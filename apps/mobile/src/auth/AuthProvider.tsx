import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { AccessRequestInput, AuthContextValue } from '../contracts/index.js';
import type { AuthController, AuthSnapshot } from './auth-controller.js';

export interface ExtendedAuthContextValue extends AuthContextValue {
  revocationMessage: string | null;
}

const AuthContext = createContext<ExtendedAuthContextValue | null>(null);

export interface AuthProviderProps {
  controller: AuthController;
  /** Automatically invokes `controller.initialize()` on mount (defaults to true). */
  autoInitialize?: boolean | undefined;
  children: ReactNode;
}

export function AuthProvider({ controller, autoInitialize = true, children }: AuthProviderProps) {
  const [snapshot, setSnapshot] = useState<AuthSnapshot>(() => controller.getSnapshot());

  useEffect(() => {
    setSnapshot(controller.getSnapshot());
    const unsubscribe = controller.subscribe(setSnapshot);

    if (autoInitialize) {
      void controller.initialize().catch(() => undefined);
    }

    return unsubscribe;
  }, [controller, autoInitialize]);

  const signInWithGoogle = useCallback(async () => {
    await controller.signInWithGoogle();
  }, [controller]);

  const signOut = useCallback(async () => {
    await controller.signOut();
  }, [controller]);

  const submitAccessRequest = useCallback(
    async (input: AccessRequestInput) => {
      await controller.submitAccessRequest(input);
    },
    [controller],
  );

  const refreshProfile = useCallback(async () => {
    await controller.refreshProfile();
  }, [controller]);

  const value = useMemo<ExtendedAuthContextValue>(
    () => ({
      status: snapshot.status,
      profile: snapshot.profile,
      accessToken: snapshot.accessToken,
      isOfflineSession: snapshot.isOfflineSession,
      revocationMessage: snapshot.revocationMessage,
      signInWithGoogle,
      signOut,
      submitAccessRequest,
      refreshProfile,
    }),
    [snapshot, signInWithGoogle, signOut, submitAccessRequest, refreshProfile],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/**
 * Returns the active `AuthContextValue` (plus optional `revocationMessage`).
 * Throws if invoked outside `<AuthProvider>`.
 */
export function useAuth(): ExtendedAuthContextValue {
  const ctx = useContext(AuthContext);
  if (ctx === null) {
    throw new Error('useAuth() must be used within an <AuthProvider>.');
  }
  return ctx;
}
