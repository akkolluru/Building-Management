import NetInfo from '@react-native-community/netinfo';
import {
  type ActiveUserRole,
  type CreateTransactionReplayResultDto,
  formatPaiseToInr,
  SYSTEM_CATEGORY_SLUGS,
} from '@repo/shared';
import type { SupabaseClient } from '@supabase/supabase-js';
import Constants from 'expo-constants';
import { StatusBar } from 'expo-status-bar';
import {
  Component,
  type ErrorInfo,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import {
  adaptSupabaseClient,
  type AppUpdateInfo,
  attachReceiptPostSave,
  type AttachReceiptRpcClient,
  AuthController,
  AuthProvider,
  BalancesScreen,
  captureAndCompressReceipt,
  checkForApkUpdate,
  COLORS,
  computeClockSkewMs,
  createMobileSupabaseClient,
  createNativeGoogleSignInPort,
  createSupabaseAttachReceiptRpcClient,
  createSupabaseReceiptStoragePort,
  createSupabaseVoiceStoragePort,
  DocumentFileStore,
  executeQuickUndo,
  executeWithReceiptSelfHeal,
  ExpoAudioFileCopierPort,
  ExpoAudioPlayerPort,
  ExpoAudioRecorderPort,
  ExpoFileDownloaderPort,
  ExpoFileSystemPort,
  ExpoImageManipulatorPort,
  ExpoImagePickerPort,
  ExpoSqliteExecutor,
  type FlatMaintenanceGridRowDto,
  isActiveUserRole,
  type LedgerItemDto,
  LedgerScreen,
  LINE_HEIGHTS,
  loadMaintenanceCollectPrefill,
  loadReceiptForViewer,
  MaintenanceScreen,
  MobileReadRepository,
  MobileStorageService,
  type MobileTabId,
  PendingApprovalScreen,
  PendingDraftsRepository,
  PostSaveUndoBanner,
  ReceiptPickerSection,
  ReceiptViewerModal,
  recoverPendingCameraResult,
  resolveActiveTabForRole,
  RoleTabs,
  type SavedTransactionEvent,
  SecureStoreAdapter,
  SeniorButton,
  SeniorCard,
  SignInScreen,
  SPACING,
  type SupabaseAiPreviewRpcClient,
  type SupabaseReadClient,
  type SupabaseReceiptStoragePort,
  type SupabaseTransactionClient,
  type SupabaseUndoFlagClient,
  type SupabaseVoiceStoragePort,
  type TransactionCreatorPort,
  type TransactionEditorInitialValues,
  type TransactionEditorSubmitPayload,
  TransactionRepository,
  TreasurerRecordFlowScreen,
  type TreasurerRecordViewMode,
  TYPOGRAPHY,
  UndoReasonModal,
  UpdateBanner,
  uploadReceiptPhoto,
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
  fileStore: DocumentFileStore;
  fileSystem: ExpoFileSystemPort;
  draftsRepo: PendingDraftsRepository;
  authController: AuthController;
  readRepository: MobileReadRepository;
  transactionRepository: TransactionRepository;
  receiptStorage: SupabaseReceiptStoragePort;
  voiceStorage: SupabaseVoiceStoragePort;
  previewRpcClient: SupabaseAiPreviewRpcClient;
  attachReceiptRpc: AttachReceiptRpcClient;
  undoFlagClient: SupabaseUndoFlagClient;
  audioRecorder: ExpoAudioRecorderPort;
  audioCopier: ExpoAudioFileCopierPort;
  audioPlayer: ExpoAudioPlayerPort;
  imagePicker: ExpoImagePickerPort;
  imageManipulator: ExpoImageManipulatorPort;
  fileDownloader: ExpoFileDownloaderPort;
  rpcClient: {
    rpc: (
      fn: string,
      args?: Record<string, unknown>,
    ) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
  };
}

interface PendingPostSaveUndo {
  transactionId: string;
  version: number;
  createdAtIso: string;
  clockSkewMs: number;
  summaryText: string;
}

interface AttachedDraftReceipt {
  uri: string;
  sizeBytes: number;
  uploadedStoragePath: string | null;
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

function adaptSupabaseTransactionClient(client: SupabaseClient): SupabaseTransactionClient {
  return {
    rpc: (fn, args) => client.rpc(fn, args),
    from(table: 'categories' | 'flats' | 'app_settings') {
      if (table === 'app_settings') {
        return {
          select: (columns: string) => ({
            eq: (column: string, value: number) => ({
              single: () => client.from('app_settings').select(columns).eq(column, value).single(),
            }),
          }),
        };
      }
      return {
        select: (columns: string) => ({
          order: (column: string, options?: { ascending?: boolean }) =>
            client.from(table).select(columns).order(column, options),
        }),
      };
    },
  } as SupabaseTransactionClient;
}

function adaptSupabaseUndoFlagClient(client: SupabaseClient): SupabaseUndoFlagClient {
  return {
    rpc: (fn, args) => client.rpc(fn, args),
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

export interface MobileErrorBoundaryProps {
  readonly children: ReactNode;
  readonly onReset?: (() => void) | undefined;
}

export interface MobileErrorBoundaryState {
  readonly hasError: boolean;
  readonly errorMessage: string | null;
}

export class MobileErrorBoundary extends Component<
  MobileErrorBoundaryProps,
  MobileErrorBoundaryState
> {
  override state: MobileErrorBoundaryState = {
    hasError: false,
    errorMessage: null,
  };

  static getDerivedStateFromError(error: unknown): MobileErrorBoundaryState {
    const errorMessage =
      error instanceof Error && error.message.trim().length > 0
        ? error.message
        : 'An unexpected error occurred.';
    return {
      hasError: true,
      errorMessage,
    };
  }

  override componentDidCatch(_error: Error, _errorInfo: ErrorInfo): void {
    // Error state is surfaced via getDerivedStateFromError fallback UI.
  }

  readonly handleReset = (): void => {
    this.setState({ hasError: false, errorMessage: null });
    this.props.onReset?.();
  };

  override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <SafeAreaView style={styles.safeArea} testID="app-error-boundary-fallback">
          <View style={styles.centeredContainer}>
            <SeniorCard tone="danger" title="Something Went Wrong">
              <Text style={styles.errorText}>
                The app ran into an unexpected problem. Your saved entries and offline drafts are
                safe.
              </Text>
              {this.state.errorMessage !== null ? (
                <Text style={styles.errorDetailText} testID="app-error-boundary-message">
                  {this.state.errorMessage}
                </Text>
              ) : null}
              <SeniorButton
                label="Try Again"
                variant="primary"
                fullWidth
                onPress={this.handleReset}
                testID="app-error-boundary-retry-btn"
              />
            </SeniorCard>
          </View>
        </SafeAreaView>
      );
    }

    return this.props.children;
  }
}

interface AuthenticatedShellProps {
  config: MobileRuntimeConfig;
  services: MobileRuntimeServices;
  role: ActiveUserRole;
  isOnline: boolean;
}

function AuthenticatedShell({ config, services, role, isOnline }: AuthenticatedShellProps) {
  const { profile, accessToken, signOut } = useAuth();
  const [activeTab, setActiveTab] = useState<MobileTabId>('balances');
  const [recordInitialMode, setRecordInitialMode] = useState<TreasurerRecordViewMode>('home');
  const [prefillValues, setPrefillValues] = useState<TransactionEditorInitialValues | undefined>(
    undefined,
  );
  const [recordFormKey, setRecordFormKey] = useState(0);
  const [collectingFlatId, setCollectingFlatId] = useState<string | null>(null);

  // MOB-08: Local draft receipt state for the Manual Entry form
  const [draftReceipt, setDraftReceipt] = useState<AttachedDraftReceipt | null>(null);
  const [isCompressingReceipt, setIsCompressingReceipt] = useState(false);
  const [receiptPickerError, setReceiptPickerError] = useState<string | null>(null);

  // MOB-08: Lazy 5-min signed-URL receipt viewer modal state
  const [viewerReceiptPath, setViewerReceiptPath] = useState<string | null>(null);

  // MOB-09: Post-save 10-second Undo banner + Undo reason modal state
  const [postSaveUndo, setPostSaveUndo] = useState<PendingPostSaveUndo | null>(null);
  const [undoModalOpen, setUndoModalOpen] = useState(false);
  const [clockSkewMs, setClockSkewMs] = useState(0);

  const effectiveTab = resolveActiveTabForRole(activeTab, role);

  const handleClearDraftReceipt = useCallback(() => {
    setDraftReceipt(null);
    setReceiptPickerError(null);
  }, []);

  useEffect(() => {
    if (activeTab !== effectiveTab) {
      setActiveTab(effectiveTab);
      handleClearDraftReceipt();
    }
  }, [activeTab, effectiveTab, handleClearDraftReceipt]);

  // Recover pending camera result if Android OEM killed the Expo activity mid-capture
  useEffect(() => {
    let active = true;

    async function recoverPendingPhoto() {
      try {
        const pending = await recoverPendingCameraResult(services.imagePicker);
        if (!active || pending === null) {
          return;
        }
        setIsCompressingReceipt(true);
        const compressed = await captureAndCompressReceipt({
          source: 'camera',
          pickerPort: {
            launchCamera: async () => ({ canceled: false, asset: pending }),
            launchGallery: async () => ({ canceled: false, asset: pending }),
            getPendingResultAsync: async () => ({ canceled: true }),
          },
          manipulatorPort: services.imageManipulator,
        });
        if (active && compressed !== null) {
          setDraftReceipt({
            uri: compressed.uri,
            sizeBytes: compressed.sizeBytes,
            uploadedStoragePath: null,
          });
        }
      } catch {
        // Ignore recovery errors silently; user can re-pick receipt manually
      } finally {
        if (active) {
          setIsCompressingReceipt(false);
        }
      }
    }

    void recoverPendingPhoto();
    return () => {
      active = false;
    };
  }, [services.imageManipulator, services.imagePicker]);

  const handlePickReceipt = useCallback(
    async (source: 'camera' | 'gallery') => {
      setReceiptPickerError(null);
      setIsCompressingReceipt(true);
      try {
        const compressed = await captureAndCompressReceipt({
          source,
          pickerPort: services.imagePicker,
          manipulatorPort: services.imageManipulator,
        });
        if (compressed !== null) {
          setDraftReceipt({
            uri: compressed.uri,
            sizeBytes: compressed.sizeBytes,
            uploadedStoragePath: null,
          });
        }
      } catch (error: unknown) {
        const message =
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : 'Unable to attach receipt photo.';
        setReceiptPickerError(message);
      } finally {
        setIsCompressingReceipt(false);
      }
    },
    [services.imageManipulator, services.imagePicker],
  );

  const handleCollectFlat = useCallback(
    async (row: FlatMaintenanceGridRowDto, selectedMonth: string) => {
      if (profile === null) {
        return;
      }
      setCollectingFlatId(row.flat_id);
      try {
        const [prefill, refData] = await Promise.all([
          loadMaintenanceCollectPrefill({
            client: services.rpcClient,
            flatId: row.flat_id,
            flatNumber: row.flat_number,
            selectedMonth,
            fallbackPendingPaise: row.flat_pending_paise,
            isOnline,
          }),
          services.transactionRepository.fetchReferenceData(profile.user_id),
        ]);

        const maintenanceCategory = refData.categories.find(
          (cat) => cat.slug === SYSTEM_CATEGORY_SLUGS.MONTHLY_MAINTENANCE,
        );

        setPrefillValues({
          type: 'credit',
          paymentMode: 'cash',
          amountInput: prefill.suggestedAmountInr,
          categoryId: maintenanceCategory?.id ?? null,
          flatId: prefill.flatId,
          selectedMonths: prefill.preferredMonths,
          description: prefill.description,
        });
        setDraftReceipt(null);
        setReceiptPickerError(null);
        setRecordInitialMode('manual');
        setRecordFormKey((prev) => prev + 1);
        setActiveTab('record');
      } catch {
        // Offline or RPC error is already guarded by CollectShortcutButton / MaintenanceScreen
      } finally {
        setCollectingFlatId(null);
      }
    },
    [isOnline, profile, services.rpcClient, services.transactionRepository],
  );

  const handleSubmitOnlineWithReceipt = useCallback(
    async (payload: TransactionEditorSubmitPayload): Promise<CreateTransactionReplayResultDto> => {
      if (profile === null) {
        throw new Error('User profile is unavailable.');
      }

      if (draftReceipt === null) {
        return services.transactionRepository.createTransaction({
          clientRequestId: payload.clientRequestId,
          fields: payload.fields,
          allocations: payload.allocations,
        });
      }

      const outcome = await executeWithReceiptSelfHeal({
        initialUploadedPath: draftReceipt.uploadedStoragePath,
        localFileUri: draftReceipt.uri,
        uploadFresh: async (localUri) => {
          const uploaded = await uploadReceiptPhoto({
            storage: services.receiptStorage,
            userId: profile.user_id,
            localFileUri: localUri,
          });
          return uploaded.storagePath;
        },
        persistUploadedPath: (storagePath) => {
          setDraftReceipt((prev) =>
            prev !== null ? { ...prev, uploadedStoragePath: storagePath } : null,
          );
        },
        clearUploadedPath: () => {
          setDraftReceipt((prev) =>
            prev !== null ? { ...prev, uploadedStoragePath: null } : null,
          );
        },
        submitWithPath: async (receiptStoragePath) =>
          services.transactionRepository.createTransaction({
            clientRequestId: payload.clientRequestId,
            fields: {
              ...payload.fields,
              receipt_storage_path: receiptStoragePath,
            },
            allocations: payload.allocations,
          }),
      });
      return outcome.result;
    },
    [draftReceipt, profile, services.receiptStorage, services.transactionRepository],
  );

  const previewTransactionCreator = useMemo<TransactionCreatorPort>(
    () => ({
      createTransaction: async (input) => {
        if (profile === null) {
          throw new Error('User profile is unavailable.');
        }

        if (draftReceipt === null) {
          return services.transactionRepository.createTransaction(input);
        }

        const outcome = await executeWithReceiptSelfHeal({
          initialUploadedPath: draftReceipt.uploadedStoragePath,
          localFileUri: draftReceipt.uri,
          uploadFresh: async (localUri) => {
            const uploaded = await uploadReceiptPhoto({
              storage: services.receiptStorage,
              userId: profile.user_id,
              localFileUri: localUri,
            });
            return uploaded.storagePath;
          },
          persistUploadedPath: (storagePath) => {
            setDraftReceipt((prev) =>
              prev !== null ? { ...prev, uploadedStoragePath: storagePath } : null,
            );
          },
          clearUploadedPath: () => {
            setDraftReceipt((prev) =>
              prev !== null ? { ...prev, uploadedStoragePath: null } : null,
            );
          },
          submitWithPath: async (receiptStoragePath) =>
            services.transactionRepository.createTransaction({
              ...input,
              fields: {
                ...input.fields,
                receipt_storage_path: receiptStoragePath,
              },
            }),
        });
        return outcome.result;
      },
    }),
    [draftReceipt, profile, services.receiptStorage, services.transactionRepository],
  );

  const handleUploadLocalReceipt = useCallback(
    async (localReceiptUri: string): Promise<string> => {
      if (profile === null) {
        throw new Error('User profile is unavailable.');
      }
      const uploaded = await uploadReceiptPhoto({
        storage: services.receiptStorage,
        userId: profile.user_id,
        localFileUri: localReceiptUri,
      });
      return uploaded.storagePath;
    },
    [profile, services.receiptStorage],
  );

  const handleTransactionSaved = useCallback((event: SavedTransactionEvent) => {
    setDraftReceipt(null);
    setReceiptPickerError(null);
    setPrefillValues(undefined);

    if (event.mode === 'online' && !event.result.is_deleted) {
      const receivedAtMs = Date.now();
      const serverCreatedAt =
        event.result.transaction?.created_at ?? new Date(receivedAtMs).toISOString();
      const skew = computeClockSkewMs(serverCreatedAt, receivedAtMs);
      setClockSkewMs(skew);
      setPostSaveUndo({
        transactionId: event.result.id,
        version: event.result.version,
        createdAtIso: serverCreatedAt,
        clockSkewMs: skew,
        summaryText: `${formatPaiseToInr(event.payload.fields.amount_paise)} · ${event.payload.fields.description}`,
      });
    }
  }, []);

  const handleConfirmBannerUndo = useCallback(
    async (reason: string) => {
      if (postSaveUndo === null) {
        return;
      }
      await executeQuickUndo({
        client: services.undoFlagClient,
        transactionId: postSaveUndo.transactionId,
        expectedVersion: postSaveUndo.version,
        reason,
      });
      setUndoModalOpen(false);
      setPostSaveUndo(null);
    },
    [postSaveUndo, services.undoFlagClient],
  );

  const handleAppendReceiptToLedgerItem = useCallback(
    async (item: LedgerItemDto) => {
      if (profile === null) {
        return;
      }
      const compressed = await captureAndCompressReceipt({
        source: 'camera',
        pickerPort: services.imagePicker,
        manipulatorPort: services.imageManipulator,
      });
      if (compressed === null) {
        return;
      }
      await attachReceiptPostSave({
        rpcClient: services.attachReceiptRpc,
        storagePort: services.receiptStorage,
        userId: profile.user_id,
        transactionId: item.id,
        expectedVersion: item.version,
        localFileUri: compressed.uri,
      });
    },
    [
      profile,
      services.attachReceiptRpc,
      services.imageManipulator,
      services.imagePicker,
      services.receiptStorage,
    ],
  );

  const handleLoadViewerReceipt = useCallback(async (): Promise<string> => {
    if (profile === null || viewerReceiptPath === null) {
      throw new Error('Receipt path is unavailable.');
    }
    const loaded = await loadReceiptForViewer({
      userId: profile.user_id,
      receiptStoragePath: viewerReceiptPath,
      storagePort: services.receiptStorage,
      fileStore: services.fileStore,
      fsPort: services.fileSystem,
      downloaderPort: services.fileDownloader,
    });
    return loaded.uri;
  }, [
    profile,
    services.fileDownloader,
    services.fileStore,
    services.fileSystem,
    services.receiptStorage,
    viewerReceiptPath,
  ]);

  if (profile === null) {
    return <LoadingScreen message="Loading your profile…" />;
  }

  return (
    <View style={styles.shellContainer} testID="authenticated-shell">
      {postSaveUndo !== null ? (
        <View style={styles.undoBannerWrapper}>
          <PostSaveUndoBanner
            visible
            createdAtIso={postSaveUndo.createdAtIso}
            clockSkewMs={postSaveUndo.clockSkewMs}
            summaryText={postSaveUndo.summaryText}
            onPressUndo={() => {
              setUndoModalOpen(true);
            }}
            onDismiss={() => setPostSaveUndo(null)}
            testID="post-save-undo-banner"
          />
        </View>
      ) : null}

      <View style={styles.screenContent}>
        {effectiveTab === 'balances' ? (
          <BalancesScreen
            repository={services.readRepository}
            profile={profile}
            onSignOut={signOut}
            testID="screen-balances"
          />
        ) : null}

        {effectiveTab === 'record' ? (
          <TreasurerRecordFlowScreen
            key={recordFormKey}
            profile={profile}
            isOnline={isOnline}
            apiBaseUrl={config.apiBaseUrl}
            accessToken={accessToken}
            draftsRepo={services.draftsRepo}
            fileStore={services.fileStore}
            fileSystem={services.fileSystem}
            audioRecorder={services.audioRecorder}
            audioCopier={services.audioCopier}
            audioPlayer={services.audioPlayer}
            voiceStorage={services.voiceStorage}
            previewRpcClient={services.previewRpcClient}
            previewTransactionCreator={previewTransactionCreator}
            transactionRepository={services.transactionRepository}
            initialMode={recordInitialMode}
            initialManualValues={prefillValues}
            receiptStoragePath={draftReceipt?.uploadedStoragePath ?? null}
            localReceiptUri={draftReceipt?.uri ?? null}
            onUploadLocalReceipt={draftReceipt === null ? handleUploadLocalReceipt : undefined}
            onClearDraftReceipt={handleClearDraftReceipt}
            onSubmitOnline={handleSubmitOnlineWithReceipt}
            onTransactionSaved={handleTransactionSaved}
            renderReceiptSection={({ disabled }) => (
              <ReceiptPickerSection
                receiptUri={draftReceipt?.uri ?? null}
                receiptSizeBytes={draftReceipt?.sizeBytes ?? null}
                isCompressing={isCompressingReceipt}
                errorMessage={receiptPickerError}
                disabled={disabled}
                onPickCamera={() => {
                  void handlePickReceipt('camera');
                }}
                onPickGallery={() => {
                  void handlePickReceipt('gallery');
                }}
                onRemove={() => {
                  setDraftReceipt(null);
                  setReceiptPickerError(null);
                }}
                testID="manual-entry-receipt-picker"
              />
            )}
            testID="screen-record"
          />
        ) : null}

        {effectiveTab === 'ledger' ? (
          <LedgerScreen
            repository={services.readRepository}
            profile={profile}
            onViewReceipt={(storagePath) => {
              setViewerReceiptPath(storagePath);
            }}
            undoFlagClient={services.undoFlagClient}
            clockSkewMs={clockSkewMs}
            onAppendReceipt={handleAppendReceiptToLedgerItem}
            testID="screen-ledger"
          />
        ) : null}

        {effectiveTab === 'maintenance' ? (
          <MaintenanceScreen
            repository={services.readRepository}
            profile={profile}
            isOnline={isOnline}
            onCollectFlat={handleCollectFlat}
            collectingFlatId={collectingFlatId}
            testID="screen-maintenance"
          />
        ) : null}
      </View>

      <RoleTabs
        role={role}
        activeTab={effectiveTab}
        onSelectTab={(tab) => {
          if (tab !== effectiveTab) {
            handleClearDraftReceipt();
          }
          if (tab === 'record' && recordInitialMode !== 'home') {
            setRecordInitialMode('home');
            setPrefillValues(undefined);
            setRecordFormKey((prev) => prev + 1);
            handleClearDraftReceipt();
          }
          setActiveTab(tab);
        }}
        testID="app-role-tabs"
      />

      <ReceiptViewerModal
        visible={viewerReceiptPath !== null}
        onLoadReceipt={viewerReceiptPath !== null ? handleLoadViewerReceipt : undefined}
        onClose={() => setViewerReceiptPath(null)}
        testID="app-receipt-viewer-modal"
      />

      <UndoReasonModal
        visible={undoModalOpen}
        entrySummary={postSaveUndo?.summaryText}
        onConfirmUndo={handleConfirmBannerUndo}
        onCancel={() => {
          setUndoModalOpen(false);
        }}
        testID="app-post-save-undo-modal"
      />
    </View>
  );
}

interface AppContentProps {
  config: MobileRuntimeConfig;
  services: MobileRuntimeServices;
}

function AppContent({ config, services }: AppContentProps) {
  const { status, profile, isOfflineSession, refreshProfile } = useAuth();
  const [updateInfo, setUpdateInfo] = useState<AppUpdateInfo | null>(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const [isOnline, setIsOnline] = useState(true);

  const wasOnlineRef = useRef<boolean | null>(null);
  const isOfflineSessionRef = useRef(isOfflineSession);
  isOfflineSessionRef.current = isOfflineSession;

  useEffect(() => {
    let active = true;
    void checkIsOnline().then((online) => {
      if (active) {
        setIsOnline(online);
      }
    });

    const unsubscribe = NetInfo.addEventListener((state) => {
      const isNowOnline = Boolean(state.isConnected && state.isInternetReachable !== false);
      setIsOnline(isNowOnline);
      const wasOnline = wasOnlineRef.current;
      wasOnlineRef.current = isNowOnline;

      if (
        isNowOnline &&
        (wasOnline === false || (wasOnline === null && isOfflineSessionRef.current))
      ) {
        void refreshProfile().catch(() => undefined);
      }
    });

    return () => {
      active = false;
      unsubscribe();
    };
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
          config={config}
          services={services}
          role={profile.role as ActiveUserRole}
          isOnline={isOnline}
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
        const fileSystem = new ExpoFileSystemPort();
        const fileStore = new DocumentFileStore(fileSystem);
        const storage = new MobileStorageService({
          executor,
          fileSystem,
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

        const draftsRepo = new PendingDraftsRepository(executor);

        const transactionRepository = new TransactionRepository({
          client: adaptSupabaseTransactionClient(supabaseClient),
          storage,
          drafts: draftsRepo,
          isOnline: checkIsOnline,
        });

        const receiptStorage = createSupabaseReceiptStoragePort(supabaseClient);
        const voiceStorage = createSupabaseVoiceStoragePort(supabaseClient);
        const previewRpcClient: SupabaseAiPreviewRpcClient = {
          rpc: (fn, args) => supabaseClient.rpc(fn, args),
        };
        const attachReceiptRpc = createSupabaseAttachReceiptRpcClient({
          rpc: async (fn, params) => {
            const response = await supabaseClient.rpc(fn, params);
            return {
              data: response.data,
              error:
                response.error !== null
                  ? {
                      message: response.error.message,
                      ...(response.error.code !== undefined ? { code: response.error.code } : {}),
                    }
                  : null,
            };
          },
        });
        const undoFlagClient = adaptSupabaseUndoFlagClient(supabaseClient);

        if (!cancelled) {
          setServices({
            storage,
            fileStore,
            fileSystem,
            draftsRepo,
            authController,
            readRepository,
            transactionRepository,
            receiptStorage,
            voiceStorage,
            previewRpcClient,
            attachReceiptRpc,
            undoFlagClient,
            audioRecorder: new ExpoAudioRecorderPort(),
            audioCopier: new ExpoAudioFileCopierPort(),
            audioPlayer: new ExpoAudioPlayerPort(),
            imagePicker: new ExpoImagePickerPort(),
            imageManipulator: new ExpoImageManipulatorPort(),
            fileDownloader: new ExpoFileDownloaderPort(),
            rpcClient: {
              rpc: (fn, args) => supabaseClient.rpc(fn, args),
            },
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
      <MobileErrorBoundary>
        {bootstrapError !== null ? (
          <ConfigErrorScreen message={bootstrapError} />
        ) : services === null ? (
          <LoadingScreen message="Starting Apartment Ledger…" />
        ) : (
          <AuthProvider controller={services.authController}>
            <AppContent config={config} services={services} />
          </AuthProvider>
        )}
      </MobileErrorBoundary>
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
  errorDetailText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    color: COLORS.textSecondary,
  },
  updateBannerWrapper: {
    paddingHorizontal: SPACING.lg,
    paddingTop: SPACING.md,
  },
  undoBannerWrapper: {
    paddingHorizontal: SPACING.lg,
    paddingTop: SPACING.sm,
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
