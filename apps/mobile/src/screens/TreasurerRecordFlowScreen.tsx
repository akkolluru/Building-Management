import {
  type AppSettingsRow,
  type CategoryRow,
  type CreateTransactionReplayResultDto,
  type FlatOpenDueDto,
  type FlatRow,
  getTodayIst,
} from '@repo/shared';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import {
  type ParseOverlayStatus,
  type ParsePipelineErrorCode,
  type ParseProgressStep,
  ParseProgressOverlay,
  runParseDraftPipeline,
  type SupabaseVoiceStoragePort,
} from '../ai-parse/index.js';
import {
  type AudioPlayerPort,
  MultiEntryPreviewScreen,
  type PreviewTransactionSavedEvent,
  type SupabaseAiPreviewRpcClient,
  type TransactionCreatorPort,
} from '../ai-preview/index.js';
import type { CachedUserProfile, PendingDraftRecord } from '../contracts/index.js';
import {
  countPendingDrafts,
  discardPendingDraft,
  type DraftQueueItem,
  PendingDraftsQueueScreen,
  type SingleDraftSyncResult,
} from '../draft-queue/index.js';
import type { DocumentFileStore, FileSystemPort } from '../storage/file-store.js';
import type { PendingDraftsRepository } from '../storage/repositories.js';
import {
  type ReceiptSlotContext,
  type SavedTransactionEvent,
  type TransactionEditorInitialValues,
  type TransactionEditorSubmitPayload,
  type TransactionRepository,
  TreasurerManualEntryScreen,
} from '../transactions/index.js';
import {
  COLORS,
  LINE_HEIGHTS,
  SeniorButton,
  SeniorCard,
  SPACING,
  TYPOGRAPHY,
} from '../ui/index.js';
import {
  type AudioFileCopierPort,
  type AudioRecorderPort,
  TreasurerCaptureHome,
} from '../voice/index.js';

export type TreasurerRecordViewMode = 'home' | 'parsing' | 'preview' | 'queue' | 'manual';

export interface TreasurerRecordFlowScreenProps {
  profile: CachedUserProfile;
  isOnline: boolean;
  apiBaseUrl: string;
  accessToken: string | null;
  draftsRepo: PendingDraftsRepository;
  fileStore: DocumentFileStore;
  fileSystem: FileSystemPort;
  audioRecorder: AudioRecorderPort;
  audioCopier: AudioFileCopierPort;
  audioPlayer?: AudioPlayerPort | undefined;
  voiceStorage: SupabaseVoiceStoragePort;
  previewRpcClient: SupabaseAiPreviewRpcClient;
  previewTransactionCreator?: TransactionCreatorPort | undefined;
  transactionRepository: TransactionRepository;
  initialMode?: TreasurerRecordViewMode | undefined;
  initialManualValues?: TransactionEditorInitialValues | undefined;
  receiptStoragePath?: string | null | undefined;
  localReceiptUri?: string | null | undefined;
  onUploadLocalReceipt?:
    ((localReceiptUri: string, entryClientRequestId: string) => Promise<string>) | undefined;
  onClearDraftReceipt?: (() => void) | undefined;
  onSubmitOnline: (
    payload: TransactionEditorSubmitPayload,
  ) => Promise<CreateTransactionReplayResultDto>;
  onTransactionSaved: (event: SavedTransactionEvent) => void;
  renderReceiptSection?: ((context: ReceiptSlotContext) => ReactNode) | undefined;
  testID?: string | undefined;
}

interface ParsingState {
  draft: PendingDraftRecord;
  status: ParseOverlayStatus;
  currentStep: ParseProgressStep;
  showEscapeHatch: boolean;
  errorCode: ParsePipelineErrorCode | null;
  errorMessage: string | null;
  retryAfterSeconds: number | null;
}

export interface ParseGuardRefs {
  readonly mountedRef: { current: boolean };
  readonly activeParseSeqRef: { current: number };
  readonly inFlightDraftIdsRef: { current: Set<string> };
}

export interface GuardedParseOperationParams<TResult> extends ParseGuardRefs {
  readonly draftId: string;
  readonly onStart: (seq: number) => void;
  readonly execute: (isCurrent: () => boolean) => Promise<TResult>;
  readonly onResult: (result: TResult) => Promise<void> | void;
  readonly onError: (error: unknown) => Promise<void> | void;
}

export type GuardedParseOutcome =
  'ignored_in_flight' | 'completed' | 'stale_ignored' | 'error_handled';

/**
 * Coordinates async draft parsing with:
 * - per-draft in-flight deduplication (`inFlightDraftIdsRef`)
 * - monotonic sequence invalidation (`activeParseSeqRef`) on new parses / navigation / Escape Hatch
 * - mount safety (`mountedRef`)
 * - guaranteed error handling and in-flight lock release
 */
export async function executeGuardedParseOperation<TResult>(
  params: GuardedParseOperationParams<TResult>,
): Promise<GuardedParseOutcome> {
  const { draftId, mountedRef, activeParseSeqRef, inFlightDraftIdsRef } = params;
  if (inFlightDraftIdsRef.current.has(draftId)) {
    return 'ignored_in_flight';
  }

  inFlightDraftIdsRef.current.add(draftId);
  const seq = activeParseSeqRef.current + 1;
  activeParseSeqRef.current = seq;
  const isCurrent = (): boolean => mountedRef.current && activeParseSeqRef.current === seq;

  try {
    params.onStart(seq);
    const result = await params.execute(isCurrent);
    if (!isCurrent()) {
      return 'stale_ignored';
    }
    await params.onResult(result);
    return 'completed';
  } catch (error: unknown) {
    if (!isCurrent()) {
      return 'stale_ignored';
    }
    await params.onError(error);
    return 'error_handled';
  } finally {
    inFlightDraftIdsRef.current.delete(draftId);
  }
}

export function TreasurerRecordFlowScreen({
  profile,
  isOnline,
  apiBaseUrl,
  accessToken,
  draftsRepo,
  fileStore,
  fileSystem,
  audioRecorder,
  audioCopier,
  audioPlayer,
  voiceStorage,
  previewRpcClient,
  previewTransactionCreator,
  transactionRepository,
  initialMode = 'home',
  initialManualValues,
  receiptStoragePath = null,
  localReceiptUri = null,
  onUploadLocalReceipt,
  onClearDraftReceipt,
  onSubmitOnline,
  onTransactionSaved,
  renderReceiptSection,
  testID,
}: TreasurerRecordFlowScreenProps) {
  const [mode, setMode] = useState<TreasurerRecordViewMode>(initialMode);
  const [drafts, setDrafts] = useState<PendingDraftRecord[]>([]);
  const [activePreviewDraftId, setActivePreviewDraftId] = useState<string | null>(null);
  const [parsingState, setParsingState] = useState<ParsingState | null>(null);

  const [categories, setCategories] = useState<CategoryRow[]>([]);
  const [flats, setFlats] = useState<FlatRow[]>([]);
  const [appSettings, setAppSettings] = useState<AppSettingsRow | null>(null);
  const [isLoadingReferenceData, setIsLoadingReferenceData] = useState(false);
  const [referenceDataError, setReferenceDataError] = useState<string | null>(null);
  const [openDuesByFlatId, setOpenDuesByFlatId] = useState<Record<string, FlatOpenDueDto[]>>({});
  const [openDuesLoadingFlatId, setOpenDuesLoadingFlatId] = useState<string | null>(null);
  const [openDuesError, setOpenDuesError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const activeParseSeqRef = useRef(0);
  const inFlightDraftIdsRef = useRef<Set<string>>(new Set());
  const modeRef = useRef<TreasurerRecordViewMode>(initialMode);
  modeRef.current = mode;

  const switchMode = useCallback(
    (nextMode: TreasurerRecordViewMode) => {
      activeParseSeqRef.current += 1;
      const prevMode = modeRef.current;
      modeRef.current = nextMode;
      setMode(nextMode);
      if ((prevMode === 'manual' || prevMode === 'preview') && nextMode !== prevMode) {
        onClearDraftReceipt?.();
      }
    },
    [onClearDraftReceipt],
  );

  useEffect(() => {
    activeParseSeqRef.current += 1;
    setMode(initialMode);
  }, [initialMode]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeParseSeqRef.current += 1;
    };
  }, []);

  const refreshDrafts = useCallback(async () => {
    try {
      const list = await draftsRepo.listDraftsByUser(profile.user_id);
      if (mountedRef.current) {
        setDrafts(list);
      }
    } catch {
      // Non-fatal: queue count will refresh on next action
    }
  }, [draftsRepo, profile.user_id]);

  const loadReferenceData = useCallback(async () => {
    setIsLoadingReferenceData(true);
    setReferenceDataError(null);
    try {
      const refData = await transactionRepository.fetchReferenceData(profile.user_id);
      if (mountedRef.current) {
        setCategories(refData.categories);
        setFlats(refData.flats);
        setAppSettings(refData.appSettings);
      }
    } catch (error: unknown) {
      if (mountedRef.current) {
        setReferenceDataError(
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : 'Unable to load building settings for preview.',
        );
      }
    } finally {
      if (mountedRef.current) {
        setIsLoadingReferenceData(false);
      }
    }
  }, [profile.user_id, transactionRepository]);

  useEffect(() => {
    void refreshDrafts();
    void loadReferenceData();
  }, [loadReferenceData, refreshDrafts]);

  const pendingDraftsCount = useMemo(() => countPendingDrafts(drafts), [drafts]);

  const startParseForDraft = useCallback(
    async (draft: PendingDraftRecord, isRetryAfterFailure: boolean) => {
      if (inFlightDraftIdsRef.current.has(draft.id)) {
        return;
      }

      if (!isOnline || apiBaseUrl.trim().length === 0 || accessToken === null) {
        activeParseSeqRef.current += 1;
        try {
          await refreshDrafts();
        } catch {
          // Non-fatal: still transition to offline queue
        }
        if (mountedRef.current) {
          setMode('queue');
        }
        return;
      }

      try {
        await executeGuardedParseOperation({
          draftId: draft.id,
          mountedRef,
          activeParseSeqRef,
          inFlightDraftIdsRef,
          onStart: () => {
            setParsingState({
              draft,
              status: 'in_progress',
              currentStep: draft.input_mode === 'voice' ? 'uploading' : 'parsing',
              showEscapeHatch: false,
              errorCode: null,
              errorMessage: null,
              retryAfterSeconds: null,
            });
            setMode('parsing');
          },
          execute: async (isCurrent) => {
            const result = await runParseDraftPipeline({
              draft,
              userId: profile.user_id,
              apiBaseUrl,
              accessToken,
              storagePort: voiceStorage,
              draftsRepo,
              entriesRepo: draftsRepo,
              isRetryAfterFailure,
              onProgress: (update) => {
                if (isCurrent()) {
                  setParsingState((prev) =>
                    prev !== null ? { ...prev, currentStep: update.step } : null,
                  );
                }
              },
              onEscapeHatchAvailable: () => {
                if (isCurrent()) {
                  setParsingState((prev) =>
                    prev !== null ? { ...prev, showEscapeHatch: true } : null,
                  );
                }
              },
            });

            if (mountedRef.current) {
              await refreshDrafts();
            }

            return result;
          },
          onResult: (result) => {
            if (result.ok) {
              setParsingState(null);
              setActivePreviewDraftId(result.draft.id);
              setMode('preview');
              return;
            }

            setParsingState({
              draft: result.draft,
              status: 'parse_failed',
              currentStep: 'parsing',
              showEscapeHatch: true,
              errorCode: result.errorCode,
              errorMessage: result.errorMessage,
              retryAfterSeconds: result.retryAfterSeconds ?? null,
            });
          },
          onError: (error) => {
            setParsingState({
              draft,
              status: 'parse_failed',
              currentStep: 'parsing',
              showEscapeHatch: true,
              errorCode: 'UNKNOWN_ERROR',
              errorMessage:
                error instanceof Error && error.message.trim().length > 0
                  ? error.message
                  : 'Unexpected error while parsing draft. Please retry or enter manually.',
              retryAfterSeconds: null,
            });
          },
        });
      } catch {
        // Defensive guard so startParseForDraft never emits an unhandled rejection
      }
    },
    [accessToken, apiBaseUrl, draftsRepo, isOnline, profile.user_id, refreshDrafts, voiceStorage],
  );

  const handleDraftCaptured = useCallback(
    (draft: PendingDraftRecord) => {
      void refreshDrafts();
      if (isOnline && apiBaseUrl.trim().length > 0 && accessToken !== null) {
        void startParseForDraft(draft, false);
      }
    },
    [accessToken, apiBaseUrl, isOnline, refreshDrafts, startParseForDraft],
  );

  const handleSyncSingleDraft = useCallback(
    async (draft: PendingDraftRecord): Promise<SingleDraftSyncResult> => {
      if (!isOnline || apiBaseUrl.trim().length === 0 || accessToken === null) {
        return { status: 'OFFLINE', errorMessage: 'Device is offline.' };
      }
      const outcome = await runParseDraftPipeline({
        draft,
        userId: profile.user_id,
        apiBaseUrl,
        accessToken,
        storagePort: voiceStorage,
        draftsRepo,
        entriesRepo: draftsRepo,
        isRetryAfterFailure: draft.status === 'parse_failed',
      });
      await refreshDrafts();

      if (outcome.ok) {
        return { status: 'parsed_ready' };
      }
      if (outcome.errorCode === 'RATE_LIMITED') {
        return { status: 'RATE_LIMITED', errorMessage: outcome.errorMessage };
      }
      if (outcome.errorCode === 'NETWORK_ERROR') {
        return { status: 'OFFLINE', errorMessage: outcome.errorMessage };
      }
      return { status: 'failed', errorMessage: outcome.errorMessage };
    },
    [accessToken, apiBaseUrl, draftsRepo, isOnline, profile.user_id, refreshDrafts, voiceStorage],
  );

  const handleDiscardQueueDraft = useCallback(
    async (draftId: string) => {
      await discardPendingDraft({
        userId: profile.user_id,
        draftId,
        draftsRepo,
        fsPort: fileSystem,
      });
      await refreshDrafts();
    },
    [draftsRepo, fileSystem, profile.user_id, refreshDrafts],
  );

  const handleRequestOpenDues = useCallback(
    (flatId: string) => {
      setOpenDuesLoadingFlatId(flatId);
      setOpenDuesError(null);
      void transactionRepository
        .fetchFlatOpenDues(flatId)
        .then((dues) => {
          if (mountedRef.current) {
            setOpenDuesByFlatId((prev) => ({ ...prev, [flatId]: dues }));
          }
        })
        .catch((err: unknown) => {
          if (mountedRef.current) {
            setOpenDuesError(err instanceof Error ? err.message : 'Unable to load flat open dues.');
          }
        })
        .finally(() => {
          if (mountedRef.current) {
            setOpenDuesLoadingFlatId((prev) => (prev === flatId ? null : prev));
          }
        });
    },
    [transactionRepository],
  );

  const handlePreviewTransactionSaved = useCallback(
    (event: PreviewTransactionSavedEvent) => {
      onTransactionSaved({
        mode: 'online',
        result: event.result,
        payload: event.payload,
      });
      void refreshDrafts();
    },
    [onTransactionSaved, refreshDrafts],
  );

  const queueItems: DraftQueueItem[] = useMemo(
    () =>
      drafts.map((draft) => ({
        draft,
        transactionDateIst: draft.reference_date_ist,
      })),
    [drafts],
  );

  if (mode === 'parsing' && parsingState !== null) {
    return (
      <View style={styles.container} testID={testID ?? 'record-flow-parsing'}>
        <ParseProgressOverlay
          status={parsingState.status}
          currentStep={parsingState.currentStep}
          showEscapeHatch={parsingState.showEscapeHatch}
          errorCode={parsingState.errorCode}
          errorMessage={parsingState.errorMessage}
          retryAfterSeconds={parsingState.retryAfterSeconds}
          hasSavedAudio={parsingState.draft.local_audio_uri !== null}
          onRetry={() => {
            void startParseForDraft(parsingState.draft, true);
          }}
          onEnterManually={() => {
            setParsingState(null);
            switchMode('manual');
          }}
          testID="record-flow-parse-overlay"
        />
      </View>
    );
  }

  if (mode === 'preview' && activePreviewDraftId !== null) {
    if (appSettings === null) {
      return (
        <View style={styles.container} testID={testID ?? 'record-flow-preview-loading'}>
          <View style={styles.topNavBar}>
            <SeniorButton
              label="Back to Record Home"
              variant="ghost"
              onPress={() => {
                setActivePreviewDraftId(null);
                switchMode('home');
                void refreshDrafts();
              }}
              testID="record-flow-back-from-preview-loading"
            />
          </View>
          <View style={styles.centeredFallback}>
            <SeniorCard
              title={isLoadingReferenceData ? 'Loading Preview…' : 'Settings Required'}
              tone={referenceDataError !== null ? 'warning' : 'default'}
            >
              {isLoadingReferenceData ? (
                <ActivityIndicator size="large" color={COLORS.primary} />
              ) : (
                <Text style={styles.fallbackText}>
                  {referenceDataError ??
                    'Building settings are still loading. Tap Retry to open this draft.'}
                </Text>
              )}
              {!isLoadingReferenceData ? (
                <SeniorButton
                  label="Retry Loading Settings"
                  variant="primary"
                  fullWidth
                  onPress={() => {
                    void loadReferenceData();
                  }}
                  testID="record-flow-retry-reference-data"
                />
              ) : null}
            </SeniorCard>
          </View>
        </View>
      );
    }

    return (
      <View style={styles.container} testID={testID ?? 'record-flow-preview'}>
        <View style={styles.topNavBar}>
          <SeniorButton
            label="Back to Record Home"
            variant="ghost"
            onPress={() => {
              setActivePreviewDraftId(null);
              switchMode('home');
              void refreshDrafts();
            }}
            testID="record-flow-back-from-preview"
          />
        </View>
        <MultiEntryPreviewScreen
          userId={profile.user_id}
          draftId={activePreviewDraftId}
          role={profile.role}
          categories={categories}
          flats={flats}
          appSettings={appSettings}
          isOnline={isOnline}
          draftsRepo={draftsRepo}
          entriesRepo={draftsRepo}
          transactionRepo={previewTransactionCreator ?? transactionRepository}
          rpcClient={previewRpcClient}
          fileSystemPort={fileSystem}
          audioPlayer={audioPlayer}
          openDuesByFlatId={openDuesByFlatId}
          openDuesLoadingFlatId={openDuesLoadingFlatId}
          openDuesError={openDuesError}
          onRequestOpenDues={handleRequestOpenDues}
          onCheckNearDuplicate={(candidate) =>
            transactionRepository.checkNearDuplicate24h(profile.user_id, candidate)
          }
          renderReceiptSection={renderReceiptSection}
          receiptStoragePath={receiptStoragePath}
          uploadLocalReceipt={onUploadLocalReceipt}
          onTransactionSaved={handlePreviewTransactionSaved}
          onDraftDiscarded={() => {
            setActivePreviewDraftId(null);
            switchMode('home');
            void refreshDrafts();
          }}
          onComplete={() => {
            setActivePreviewDraftId(null);
            switchMode('home');
            void refreshDrafts();
          }}
          testID="record-flow-multi-entry-preview"
        />
      </View>
    );
  }

  if (mode === 'queue') {
    return (
      <View style={styles.container} testID={testID ?? 'record-flow-queue'}>
        <View style={styles.topNavBar}>
          <SeniorButton
            label="Back to Record Home"
            variant="ghost"
            onPress={() => switchMode('home')}
            testID="record-flow-back-from-queue"
          />
        </View>
        <PendingDraftsQueueScreen
          items={queueItems}
          role={profile.role}
          openingBalanceDate={appSettings?.opening_balance_date ?? getTodayIst()}
          isOnline={isOnline}
          syncSingleDraft={handleSyncSingleDraft}
          onReviewAndConfirm={(draftId) => {
            setActivePreviewDraftId(draftId);
            switchMode('preview');
          }}
          onEnterManually={() => switchMode('manual')}
          onDiscardDraft={handleDiscardQueueDraft}
          onSyncCompleted={() => {
            void refreshDrafts();
          }}
          testID="record-flow-pending-drafts-queue"
        />
      </View>
    );
  }

  if (mode === 'manual') {
    return (
      <View style={styles.container} testID={testID ?? 'record-flow-manual'}>
        <View style={styles.topNavBar}>
          <SeniorButton
            label="Back to Voice & Text"
            variant="ghost"
            onPress={() => switchMode('home')}
            testID="record-flow-back-from-manual"
          />
        </View>
        <TreasurerManualEntryScreen
          repository={transactionRepository}
          profile={profile}
          isOnline={isOnline}
          initialValues={initialManualValues}
          receiptStoragePath={receiptStoragePath}
          localReceiptUri={localReceiptUri}
          onSubmitOnline={onSubmitOnline}
          onTransactionSaved={onTransactionSaved}
          renderReceiptSection={renderReceiptSection}
          testID="record-flow-manual-entry"
        />
      </View>
    );
  }

  return (
    <View style={styles.container} testID={testID ?? 'record-flow-home'}>
      <TreasurerCaptureHome
        userId={profile.user_id}
        repository={draftsRepo}
        fileStore={fileStore}
        audioCopier={audioCopier}
        recorderPort={audioRecorder}
        isOnline={isOnline}
        pendingDraftsCount={pendingDraftsCount}
        onVoiceDraftCaptured={handleDraftCaptured}
        onTextDraftCaptured={handleDraftCaptured}
        onOpenManualForm={() => switchMode('manual')}
        onOpenPendingDrafts={() => {
          void refreshDrafts();
          switchMode('queue');
        }}
        testID="record-flow-capture-home"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: COLORS.background,
  },
  topNavBar: {
    paddingHorizontal: SPACING.md,
    paddingTop: SPACING.sm,
    alignItems: 'flex-start',
  },
  centeredFallback: {
    flex: 1,
    justifyContent: 'center',
    padding: SPACING.lg,
  },
  fallbackText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textPrimary,
  },
});
