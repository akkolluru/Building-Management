import { describe, expect, it, vi } from 'vitest';
import {
  GoogleSignInError,
  createNativeGoogleSignInPort,
  type NativeGoogleSigninModule,
} from '../../src/auth/google-signin.js';

function createMockNativeModule(
  overrides: Partial<NativeGoogleSigninModule> = {},
): NativeGoogleSigninModule {
  return {
    configure: vi.fn(),
    hasPlayServices: vi.fn(async () => true),
    signIn: vi.fn(async () => ({
      type: 'success' as const,
      data: {
        idToken: 'google-id-token-123',
        serverAuthCode: null,
        scopes: ['email', 'profile'],
        user: {
          id: 'google-user-1',
          name: 'Ramesh Sharma',
          email: 'ramesh@example.com',
          photo: null,
          familyName: 'Sharma',
          givenName: 'Ramesh',
        },
      },
    })),
    signOut: vi.fn(async () => null),
    ...overrides,
  };
}

describe('createNativeGoogleSignInPort', () => {
  it('throws NOT_CONFIGURED if signIn is called before configure', async () => {
    const native = createMockNativeModule();
    const port = createNativeGoogleSignInPort(native);

    await expect(port.signIn()).rejects.toMatchObject({
      name: 'GoogleSignInError',
      code: 'NOT_CONFIGURED',
    });
  });

  it('checks Play Services, signs in, and returns idToken', async () => {
    const native = createMockNativeModule();
    const port = createNativeGoogleSignInPort(native);

    port.configure({ webClientId: 'web-client-id.apps.googleusercontent.com' });
    const result = await port.signIn();

    expect(native.configure).toHaveBeenCalledWith({
      webClientId: 'web-client-id.apps.googleusercontent.com',
    });
    expect(native.hasPlayServices).toHaveBeenCalledWith({
      showPlayServicesUpdateDialog: true,
    });
    expect(result).toEqual({ idToken: 'google-id-token-123' });
  });

  it('throws CANCELLED when user cancels the v17 SignInResponse', async () => {
    const native = createMockNativeModule({
      signIn: vi.fn(async () => ({ type: 'cancelled' as const, data: null })),
    });
    const port = createNativeGoogleSignInPort(native);
    port.configure({ webClientId: 'client-id' });

    await expect(port.signIn()).rejects.toSatisfy(
      (err: unknown) => err instanceof GoogleSignInError && err.code === 'CANCELLED',
    );
  });

  it('throws MISSING_ID_TOKEN when Google returns null idToken', async () => {
    const native = createMockNativeModule({
      signIn: vi.fn(async () => ({
        type: 'success' as const,
        data: {
          idToken: null,
          serverAuthCode: null,
          scopes: ['email'],
          user: {
            id: 'u1',
            name: null,
            email: 'a@b.com',
            photo: null,
            familyName: null,
            givenName: null,
          },
        },
      })),
    });
    const port = createNativeGoogleSignInPort(native);
    port.configure({ webClientId: 'client-id' });

    await expect(port.signIn()).rejects.toSatisfy(
      (err: unknown) => err instanceof GoogleSignInError && err.code === 'MISSING_ID_TOKEN',
    );
  });

  it('throws PLAY_SERVICES_UNAVAILABLE when Play Services is missing', async () => {
    const native = createMockNativeModule({
      hasPlayServices: vi.fn(async () => false),
    });
    const port = createNativeGoogleSignInPort(native);
    port.configure({ webClientId: 'client-id' });

    await expect(port.signIn()).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof GoogleSignInError && err.code === 'PLAY_SERVICES_UNAVAILABLE',
    );
  });

  it('delegates signOut() to native GoogleSignin.signOut()', async () => {
    const native = createMockNativeModule();
    const port = createNativeGoogleSignInPort(native);

    await port.signOut();
    expect(native.signOut).toHaveBeenCalledTimes(1);
  });
});
