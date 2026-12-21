import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { buildExpoConfig } from '../app.config.js';

const require = createRequire(import.meta.url);

interface ManifestApplication {
  $: Record<string, string>;
}

interface ManifestPermission {
  $: Record<string, string>;
}

interface MockAndroidManifest {
  manifest: {
    $?: Record<string, string>;
    application?: ManifestApplication[];
    'uses-permission'?: ManifestPermission[];
  };
}

interface SecurityFlagsPluginModule {
  applyAndroidSecurityFlags: (manifest: MockAndroidManifest) => MockAndroidManifest;
  BLOCKED_PERMISSIONS: Set<string>;
}

const securityPlugin =
  require('../plugins/withAndroidSecurityFlags.cjs') as SecurityFlagsPluginModule;

describe('withAndroidSecurityFlags config plugin', () => {
  it('sets allowBackup="false" and usesCleartextTraffic="false" on application', () => {
    const manifest: MockAndroidManifest = {
      manifest: {
        application: [
          {
            $: {
              'android:name': '.MainApplication',
              'android:allowBackup': 'true',
              'android:usesCleartextTraffic': 'true',
            },
          },
        ],
        'uses-permission': [{ $: { 'android:name': 'android.permission.INTERNET' } }],
      },
    };

    const result = securityPlugin.applyAndroidSecurityFlags(manifest);
    const appAttrs = result.manifest.application?.[0]?.$;

    expect(result.manifest.$?.['xmlns:tools']).toBe('http://schemas.android.com/tools');
    expect(appAttrs?.['android:allowBackup']).toBe('false');
    expect(appAttrs?.['android:usesCleartextTraffic']).toBe('false');
    expect(appAttrs?.['tools:replace']).toBe('android:allowBackup,android:usesCleartextTraffic');
  });

  it('preserves existing tools:replace entries without duplicating required attributes', () => {
    const manifest: MockAndroidManifest = {
      manifest: {
        application: [
          {
            $: {
              'android:name': '.MainApplication',
              'tools:replace': 'android:label, android:allowBackup',
            },
          },
        ],
      },
    };

    const result = securityPlugin.applyAndroidSecurityFlags(manifest);
    const appAttrs = result.manifest.application?.[0]?.$;

    expect(appAttrs?.['tools:replace']).toBe(
      'android:label,android:allowBackup,android:usesCleartextTraffic',
    );
  });

  it('replaces REQUEST_INSTALL_PACKAGES with tools:node="remove" idempotently while preserving other permissions', () => {
    const manifest: MockAndroidManifest = {
      manifest: {
        application: [{ $: { 'android:name': '.MainApplication' } }],
        'uses-permission': [
          { $: { 'android:name': 'android.permission.INTERNET' } },
          { $: { 'android:name': 'android.permission.REQUEST_INSTALL_PACKAGES' } },
          { $: { 'android:name': 'android.permission.VIBRATE' } },
        ],
      },
    };

    const firstPass = securityPlugin.applyAndroidSecurityFlags(manifest);
    const secondPass = securityPlugin.applyAndroidSecurityFlags(firstPass);
    const permissions = secondPass.manifest['uses-permission'] ?? [];

    expect(permissions).toEqual([
      { $: { 'android:name': 'android.permission.INTERNET' } },
      { $: { 'android:name': 'android.permission.VIBRATE' } },
      {
        $: {
          'android:name': 'android.permission.REQUEST_INSTALL_PACKAGES',
          'tools:node': 'remove',
        },
      },
    ]);
  });

  it('throws on malformed manifest without root manifest element', () => {
    expect(() =>
      securityPlugin.applyAndroidSecurityFlags({} as unknown as MockAndroidManifest),
    ).toThrow(/Invalid AndroidManifest/);
  });
});

describe('app.config.ts public-only extra config', () => {
  it('exposes only public env vars and never leaks SUPABASE_SERVICE_ROLE_KEY', () => {
    const config = buildExpoConfig({
      EXPO_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
      EXPO_PUBLIC_SUPABASE_ANON_KEY: 'anon-key-123',
      EXPO_PUBLIC_API_BASE_URL: 'https://ledger.example.com',
      EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID: 'google-client-id',
      SUPABASE_SERVICE_ROLE_KEY: 'super-secret-service-role-key',
    });

    expect(config.name).toBe('Apartment Ledger');
    expect(config.slug).toBe('apartment-maintenance-ledger');
    expect(config.scheme).toBe('apartmentledger');
    expect(config.version).toBe('1.0.0');
    expect(config.android?.package).toBe('com.apartment.maintenanceledger');
    expect(config.android?.versionCode).toBe(1);
    expect(config.extra).toEqual({
      supabaseUrl: 'https://example.supabase.co',
      supabaseAnonKey: 'anon-key-123',
      apiBaseUrl: 'https://ledger.example.com',
      googleWebClientId: 'google-client-id',
    });
    expect(JSON.stringify(config)).not.toContain('super-secret-service-role-key');
    expect(config.plugins).toEqual([
      '@react-native-google-signin/google-signin',
      './plugins/withAndroidSecurityFlags.cjs',
      './plugins/withReleaseSigningAndProguard.cjs',
    ]);
  });
});
