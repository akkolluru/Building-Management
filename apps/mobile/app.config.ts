import type { ConfigContext, ExpoConfig } from 'expo/config';

export interface MobilePublicExtraConfig {
  supabaseUrl: string;
  supabaseAnonKey: string;
  apiBaseUrl: string;
  googleWebClientId: string;
}

/**
 * Builds the Expo app configuration from public-only environment variables.
 * Never reads or exposes SUPABASE_SERVICE_ROLE_KEY or other server secrets.
 */
export function buildExpoConfig(env: Record<string, string | undefined> = process.env): ExpoConfig {
  const extra: MobilePublicExtraConfig = {
    supabaseUrl: env['EXPO_PUBLIC_SUPABASE_URL']?.trim() ?? '',
    supabaseAnonKey: env['EXPO_PUBLIC_SUPABASE_ANON_KEY']?.trim() ?? '',
    apiBaseUrl: env['EXPO_PUBLIC_API_BASE_URL']?.trim() ?? '',
    googleWebClientId: env['EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID']?.trim() ?? '',
  };

  return {
    name: 'Apartment Ledger',
    slug: 'apartment-maintenance-ledger',
    scheme: 'apartmentledger',
    version: '1.0.0',
    orientation: 'portrait',
    userInterfaceStyle: 'light',
    android: {
      package: 'com.apartment.maintenanceledger',
      versionCode: 1,
    },
    extra,
    plugins: [
      '@react-native-google-signin/google-signin',
      './plugins/withAndroidSecurityFlags.cjs',
      './plugins/withReleaseSigningAndProguard.cjs',
    ],
  };
}

export default function appConfig({ config }: ConfigContext): ExpoConfig {
  const built = buildExpoConfig(process.env);
  return {
    ...config,
    ...built,
    android: {
      ...config.android,
      ...built.android,
    },
    extra: {
      ...config.extra,
      ...built.extra,
    },
  };
}
