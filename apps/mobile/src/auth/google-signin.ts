import type {
  ConfigureParams,
  HasPlayServicesParams,
  SignInResponse,
} from '@react-native-google-signin/google-signin';

export interface GoogleSignInConfig {
  webClientId: string;
}

export interface GoogleSignInResult {
  idToken: string;
}

export interface GoogleSignInPort {
  configure(config: GoogleSignInConfig): void;
  signIn(): Promise<GoogleSignInResult>;
  signOut(): Promise<void>;
}

export type GoogleSignInErrorCode =
  | 'CANCELLED'
  | 'PLAY_SERVICES_UNAVAILABLE'
  | 'MISSING_ID_TOKEN'
  | 'NOT_CONFIGURED'
  | 'UNKNOWN';

export class GoogleSignInError extends Error {
  readonly code: GoogleSignInErrorCode;

  constructor(code: GoogleSignInErrorCode, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'GoogleSignInError';
    this.code = code;
  }
}

export interface NativeGoogleSigninModule {
  configure(options?: ConfigureParams): void;
  hasPlayServices(options?: HasPlayServicesParams): Promise<boolean>;
  signIn(): Promise<SignInResponse>;
  signOut(): Promise<null>;
}

function getErrorCode(err: unknown): string | null {
  if (typeof err !== 'object' || err === null || !('code' in err)) {
    return null;
  }
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

/**
 * Wraps `@react-native-google-signin/google-signin` behind an injectable `GoogleSignInPort`.
 * Lazily loads the native module when not explicitly injected so Vitest runs cleanly in Node.
 */
export function createNativeGoogleSignInPort(
  injectedNative?: NativeGoogleSigninModule,
): GoogleSignInPort {
  let nativeModule: NativeGoogleSigninModule | null = injectedNative ?? null;
  let configuredWebClientId: string | null = null;
  let appliedToNative = false;

  const loadNativeModule = async (): Promise<NativeGoogleSigninModule> => {
    if (nativeModule !== null) {
      return nativeModule;
    }
    const mod = await import('@react-native-google-signin/google-signin');
    nativeModule = mod.GoogleSignin;
    return nativeModule;
  };

  const ensureConfigured = async (): Promise<NativeGoogleSigninModule> => {
    if (configuredWebClientId === null || configuredWebClientId.trim().length === 0) {
      throw new GoogleSignInError(
        'NOT_CONFIGURED',
        'Google Sign-In must be configured with a webClientId before signing in.',
      );
    }
    const native = await loadNativeModule();
    if (!appliedToNative) {
      native.configure({ webClientId: configuredWebClientId });
      appliedToNative = true;
    }
    return native;
  };

  return {
    configure(config: GoogleSignInConfig): void {
      const trimmed = config.webClientId.trim();
      if (trimmed.length === 0) {
        throw new GoogleSignInError(
          'NOT_CONFIGURED',
          'Google Sign-In webClientId must not be empty.',
        );
      }
      configuredWebClientId = trimmed;
      appliedToNative = false;
      if (nativeModule !== null) {
        nativeModule.configure({ webClientId: trimmed });
        appliedToNative = true;
      }
    },

    async signIn(): Promise<GoogleSignInResult> {
      const native = await ensureConfigured();

      try {
        const hasPlayServices = await native.hasPlayServices({
          showPlayServicesUpdateDialog: true,
        });
        if (!hasPlayServices) {
          throw new GoogleSignInError(
            'PLAY_SERVICES_UNAVAILABLE',
            'Google Play Services is required to sign in with Google.',
          );
        }

        const response = await native.signIn();
        if (response.type === 'cancelled') {
          throw new GoogleSignInError('CANCELLED', 'Google Sign-In was cancelled.');
        }

        const idToken = response.data.idToken;
        if (typeof idToken !== 'string' || idToken.trim().length === 0) {
          throw new GoogleSignInError(
            'MISSING_ID_TOKEN',
            'Google Sign-In succeeded without returning an ID token.',
          );
        }

        return { idToken };
      } catch (err: unknown) {
        if (err instanceof GoogleSignInError) {
          throw err;
        }
        const code = getErrorCode(err);
        if (code === 'SIGN_IN_CANCELLED' || code === '12501') {
          throw new GoogleSignInError('CANCELLED', 'Google Sign-In was cancelled.', err);
        }
        if (code === 'PLAY_SERVICES_NOT_AVAILABLE') {
          throw new GoogleSignInError(
            'PLAY_SERVICES_UNAVAILABLE',
            'Google Play Services is unavailable or outdated on this device.',
            err,
          );
        }
        const message =
          err instanceof Error && err.message.length > 0
            ? err.message
            : 'Unable to complete Google Sign-In.';
        throw new GoogleSignInError('UNKNOWN', message, err);
      }
    },

    async signOut(): Promise<void> {
      const native = await loadNativeModule();
      await native.signOut();
    },
  };
}
