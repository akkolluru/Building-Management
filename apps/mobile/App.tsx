import NetInfo from '@react-native-community/netinfo';
import type { ActiveUserRole } from '@repo/shared';
import type { SupabaseClient } from '@supabase/supabase-js';
import Constants from 'expo-constants';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import {
  adaptSupabaseClient,
  type AppUpdateInfo,
  AuthController,
  AuthProvider,
  BalancesScreen,
  checkForApkUpdate,
  COLORS,
  createMobileSupabaseClient,
  createNativeGoogleSignInPort,
  ExpoFileSystemPort,
  ExpoSqliteExecutor,
  isActiveUserRole,
  LedgerScreen,
  LINE_HEIGHTS,
  MaintenanceScreen,
  MobileReadRepository,
  MobileStorageService,
  type MobileTabId,
  PendingApprovalScreen,
  resolveActiveTabForRole,
  RoleTabs,
  SecureStoreAdapter,
  SeniorCard,
  SignInScreen,
  SPACING,
  type SupabaseReadClient,
  TreasurerRecordPlaceholderScreen,
  TYPOGRAPHY,
  UpdateBanner,
  useAuth,
} from './src/index.js';

interface MobileRuntimeConfig {
  supabaseUrl: string;
  supabaseAnonKey: string;
  apiBaseUrl: string;
  googleWebClientId: string;
  currentVersionCode: number;
}

interface MobileRuntimeServices {
  storage: MobileStorageService;
  authController: AuthController;
  readRepository: MobileReadRepository;
}

function readPublicString(extra: Record<string, unknown> | undefined, key: string): string {
  const value = extra?.[key];
  return typeof value === 'string' ? value.trim() : '';
}

function readRuntimeConfig(): MobileRuntimeConfig {
  const expoConfig = Constants.expoConfig;
  const extra =
    expoConfig?.extra !== null && typeof expoConfig?.extra === 'object'
      ? (expoConfig.extra as Record<string, unknown>)
      : undefined;

  const rawVersionCode = expoConfig?.android?.versionCode;
  const currentVersionCode =
    typeof rawVersionCode === 'number' && Number.isInteger(rawVersionCode) && rawVersionCode > 0
      ? rawVersionCode
      : 1;

  return {
    supabaseUrl: readPublicString(extra, 'supabaseUrl'),
    supabaseAnonKey: readPublicString(extra, 'supabaseAnonKey'),
    apiBaseUrl: readPublicString(extra, 'apiBaseUrl'),
    googleWebClientId: readPublicString(extra, 'googleWebClientId'),
    currentVersionCode,
  };
}

function adaptSupabaseReadClient(client: SupabaseClient): SupabaseReadClient {
  return {
    rpc: (fn, args) => client.rpc(fn, args),
    from: (table) => ({
      select: (columns) => ({
        eq: (column, value) => ({
          single: () => client.from(table).select(columns).eq(column, value).single(),
        }),
      }),
    }),
  };
}

async function checkIsOnline(): Promise<boolean> {
  try {
    const state = await NetInfo.fetch();
    return Boolean(state.isConnected && state.isInternetReachable !== false);
  } catch {
    return false;
  }
}

function LoadingScreen({ message }: { message: string }) {
  return (
    <SafeAreaView style={styles.safeArea} testID="app-loading-screen">
      <View style={styles.centeredContainer}>
        <ActivityIndicator size="large" color={COLORS.primary} />
        <Text style={styles.loadingText}>{message}</Text>
      </View>
    </SafeAreaView>
  );
}

function ConfigErrorScreen({ message }: { message: string }) {
  return (
    <SafeAreaView style={styles.safeArea} testID="app-config-error-screen">
      <View style={styles.centeredContainer}>
        <SeniorCard tone="danger" title="App Configuration Required">
          <Text style={styles.errorText}>{message}</Text>
        </SeniorCard>
      </View>
    </SafeAreaView>
  );
}

interface AuthenticatedShellProps {
  repository: MobileReadRepository;
  role: ActiveUserRole;
}

function AuthenticatedShell({ repository, role }: AuthenticatedShellProps) {
  const { profile, signOut } = useAuth();
  const [activeTab, setActiveTab] = useState<MobileTabId>('balances');

  const effectiveTab = resolveActiveTabForRole(activeTab, role);

  useEffect(() => {
    if (activeTab !== effectiveTab) {
      setActiveTab(effectiveTab);
    }
  }, [activeTab, effectiveTab]);

  if (profile === null) {
    return <LoadingScreen message="Loading your profile…" />;
  }

  return (
    <View style={styles.shellContainer} testID="authenticated-shell">
      <View style={styles.screenContent}>
        {effectiveTab === 'balances' ? (
          <BalancesScreen
            repository={repository}
            profile={profile}
            onSignOut={signOut}
            testID="screen-balances"
          />
        ) : null}

        {effectiveTab === 'record' ? (
          <TreasurerRecordPlaceholderScreen testID="screen-record" />
        ) : null}

        {effectiveTab === 'ledger' ? (
          <LedgerScreen
            repository={repository}
            profile={profile}
            testID="screen-ledger"
          />
        ) : null}

        {effectiveTab === 'maintenance' ? (
          <MaintenanceScreen
            repository={repository}
            profile={profile}
            testID="screen-maintenance"
          />
        ) : null}
      </View>

      <RoleTabs
        role={role}
        activeTab={effectiveTab}
        onSelectTab={setActiveTab}
        testID="app-role-tabs"
      />
    </View>
  );
}

interface AppContentProps {
  config: MobileRuntimeConfig;
  repository: MobileReadRepository;
}

function AppContent({ config, repository }: AppContentProps) {
  const { status, profile, isOfflineSession, refreshProfile } = useAuth();
  const [updateInfo, setUpdateInfo] = useState<AppUpdateInfo | null>(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);

  const wasOnlineRef = useRef<boolean | null>(null);
  const isOfflineSessionRef = useRef(isOfflineSession);
  isOfflineSessionRef.current = isOfflineSession;

  useEffect(() => {
    const unsubscribe = NetInfo.addEventListener((state) => {
      const isNowOnline = Boolean(state.isConnected && state.isInternetReachable !== false);
      const wasOnline = wasOnlineRef.current;
      wasOnlineRef.current = isNowOnline;

      if (isNowOnline && (wasOnline === false || (wasOnline === null && isOfflineSessionRef.current))) {
        void refreshProfile();
      }
    });

    return unsubscribe;
  }, [refreshProfile]);

  useEffect(() => {
    if (config.apiBaseUrl.length === 0) {
      return;
    }

    let active = true;

    async function runUpdateCheck() {
      const result = await checkForApkUpdate({
        apiBaseUrl: config.apiBaseUrl,
        currentVersionCode: config.currentVersionCode,
      });

      if (active && result !== null && result.available) {
        setUpdateInfo(result);
      }
    }

    void runUpdateCheck();

    return () => {
      active = false;
    };
  }, [config.apiBaseUrl, config.currentVersionCode]);

  const showUpdateBanner = updateInfo !== null && updateInfo.available && !updateDismissed;

  const renderMainView = () => {
    if (status === 'loading') {
      return <LoadingScreen message="Checking your account…" />;
    }
    if (status === 'unauthenticated' || status === 'revoked') {
      return <SignInScreen />;
    }
    if (status === 'pending') {
      return <PendingApprovalScreen />;
    }
    if (status === 'authenticated' && profile !== null && isActiveUserRole(profile.role)) {
      return (
        <AuthenticatedShell
          repository={repository}
          role={profile.role as ActiveUserRole}
        />
      );
    }
    return <SignInScreen />;
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      {showUpdateBanner ? (
        <View style={styles.updateBannerWrapper}>
          <UpdateBanner
            updateInfo={updateInfo}
            onDismiss={() => setUpdateDismissed(true)}
            testID="app-update-banner"
          />
        </View>
      ) : null}

      <View style={styles.mainContent}>{renderMainView()}</View>
      <StatusBar style="dark" />
    </SafeAreaView>
  );
}

export default function App() {
  const [config] = useState<MobileRuntimeConfig>(() => readRuntimeConfig());
  const [services, setServices] = useState<MobileRuntimeServices | null>(null);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function bootstrapRuntime() {
      if (config.supabaseUrl.length === 0 || config.supabaseAnonKey.length === 0) {
        if (!cancelled) {
          setBootstrapError(
            'Missing public Supabase configuration (EXPO_PUBLIC_SUPABASE_URL / EXPO_PUBLIC_SUPABASE_ANON_KEY).',
          );
        }
        return;
      }

      try {
        const executor = await ExpoSqliteExecutor.open();
        const storage = new MobileStorageService({
          executor,
          fileSystem: new ExpoFileSystemPort(),
        });
        await storage.initialize();

        const secretStore = new SecureStoreAdapter();
        const supabaseClient = createMobileSupabaseClient({
          url: config.supabaseUrl,
          anonKey: config.supabaseAnonKey,
          storage: secretStore,
        });

        const googleSignIn = createNativeGoogleSignInPort();
        if (config.googleWebClientId.length > 0) {
          googleSignIn.configure({ webClientId: config.googleWebClientId });
        }

        const authController = new AuthController({
          supabase: adaptSupabaseClient(supabaseClient),
          googleSignIn,
          secretStore,
          storage,
          isOnline: checkIsOnline,
        });

        const readRepository = new MobileReadRepository({
          client: adaptSupabaseReadClient(supabaseClient),
          storage,
          isOnline: checkIsOnline,
        });

        if (!cancelled) {
          setServices({
            storage,
            authController,
            readRepository,
          });
        }
      } catch (err: unknown) {
        if (!cancelled) {
          const message =
            err instanceof Error && err.message.trim().length > 0
              ? err.message
              : 'Unable to initialize mobile storage and authentication.';
          setBootstrapError(message);
        }
      }
    }

    void bootstrapRuntime();

    return () => {
      cancelled = true;
    };
  }, [config]);

  return (
    <SafeAreaProvider>
      {bootstrapError !== null ? (
        <ConfigErrorScreen message={bootstrapError} />
      ) : services === null ? (
        <LoadingScreen message="Starting Apartment Ledger…" />
      ) : (
        <AuthProvider controller={services.authController}>
          <AppContent config={config} repository={services.readRepository} />
        </AuthProvider>
      )}
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: COLORS.background,
  },
  centeredContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: SPACING.xl,
    gap: SPACING.md,
  },
  loadingText: {
    fontSize: TYPOGRAPHY.bodyLarge,
    lineHeight: LINE_HEIGHTS.bodyLarge,
    color: COLORS.textSecondary,
    textAlign: 'center',
  },
  errorText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.dangerText,
  },
  updateBannerWrapper: {
    paddingHorizontal: SPACING.lg,
    paddingTop: SPACING.md,
  },
  mainContent: {
    flex: 1,
  },
  shellContainer: {
    flex: 1,
  },
  screenContent: {
    flex: 1,
  },
});
