import {
  type AppSettingsRow,
  type CategoryRow,
  type CreateTransactionReplayResultDto,
  type FlatOpenDueDto,
  type FlatRow,
  getTodayIst,
  type UserRole,
} from '@repo/shared';
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { FileSystemPort } from '../storage/file-store.js';
import type { StoredPendingDraftEntry } from '../storage/repositories.js';
import {
  type NearDuplicateCandidate,
  type NearDuplicateGuardrailResult,
  type ReceiptSlotContext,
  TransactionEditorForm,
  type TransactionEditorSubmitPayload,
} from '../transactions/index.js';
import {
  COLORS,
  EmptyState,
  LINE_HEIGHTS,
  MIN_TOUCH_TARGET_DP,
  RADII,
  SeniorButton,
  SeniorCard,
  SPACING,
  StatusBadge,
  TYPOGRAPHY,
} from '../ui/index.js';
import type { AudioPlayerPort } from './audio-player.js';
import { InlineAudioReplayBar } from './InlineAudioReplayBar.js';
import {
  type AiFieldValidationSummary,
  buildConfirmedDiff,
  confirmDraftEntry,
  type ConfirmedDiffRecord,
  discardDraft,
  type DraftEntriesRepositoryPort,
  type DraftPreviewSession,
  type DraftsRepositoryPort,
  loadDraftPreviewSession,
  mapParsedEntryToEditorValues,
  skipDraftEntry,
  type SupabaseAiPreviewRpcClient,
  type TransactionCreatorPort,
} from './preview-controller.js';

export interface PreviewTransactionSavedEvent {
  entry: StoredPendingDraftEntry;
  result: CreateTransactionReplayResultDto;
  payload: TransactionEditorSubmitPayload;
  confirmedDiff: ConfirmedDiffRecord;
  allEntriesComplete: boolean;
}

export interface MultiEntryPreviewScreenProps {
  userId: string;
  draftId: string;
  role: UserRole;
  todayIst?: string | undefined;
  categories: readonly CategoryRow[];
  flats: readonly FlatRow[];
  appSettings: AppSettingsRow;
  isOnline: boolean;
  draftsRepo: DraftsRepositoryPort & Partial<DraftEntriesRepositoryPort>;
  entriesRepo?: DraftEntriesRepositoryPort | undefined;
  transactionRepo: TransactionCreatorPort;
  rpcClient: SupabaseAiPreviewRpcClient;
  fileSystemPort: FileSystemPort;
  audioPlayer?: AudioPlayerPort | undefined;
  openDuesByFlatId?: Readonly<Record<string, readonly FlatOpenDueDto[]>> | undefined;
  openDuesLoadingFlatId?: string | null | undefined;
  openDuesError?: string | null | undefined;
  onRequestOpenDues?: ((flatId: string) => void) | undefined;
  onCheckNearDuplicate?:
    ((candidate: NearDuplicateCandidate) => Promise<NearDuplicateGuardrailResult>) | undefined;
  renderReceiptSection?: ((context: ReceiptSlotContext) => ReactNode) | undefined;
  receiptStoragePath?: string | null | undefined;
  uploadLocalReceipt?:
    ((localReceiptUri: string, entryClientRequestId: string) => Promise<string>) | undefined;
  allowSingleEntrySkip?: boolean | undefined;
  onTransactionSaved?: ((event: PreviewTransactionSavedEvent) => void) | undefined;
  onDraftDiscarded?: ((draftId: string) => void) | undefined;
  onComplete?: ((session: DraftPreviewSession) => void) | undefined;
  testID?: string | undefined;
}

/**
 * Formats the multi-entry preview header title:
 * - `"<N> entries found — Reviewing <X> of <N>"` when `totalCount > 1`
 * - `"Review Entry"` for a single-entry draft
 */
export function getPreviewHeaderTitle(
  totalCount: number,
  activeEntryPosition: number | null,
): string {
  if (totalCount > 1 && activeEntryPosition !== null) {
    return `${String(totalCount)} entries found — Reviewing ${String(activeEntryPosition)} of ${String(totalCount)}`;
  }
  return 'Review Entry';
}

/**
 * "Re-record / Discard" is ONLY permitted when zero entries have been confirmed.
 */
export function canDiscardDraft(confirmedCount: number): boolean {
  return confirmedCount === 0;
}

/**
 * Blocks Confirm & Save whenever `validation.requiresExplicitReviewAck` is true
 * (low confidence `< 0.75` OR any `null`/missing required field) until the Treasurer
 * explicitly checks the review confirmation box.
 * Never relies on diff non-emptiness so silent UI defaults cannot bypass review.
 */
export function shouldBlockLowConfidenceSubmit(input: {
  validation: AiFieldValidationSummary;
  hasReviewedLowConfidence: boolean;
  confirmedDiff?: ConfirmedDiffRecord | undefined;
}): boolean {
  if (!input.validation.requiresExplicitReviewAck) {
    return false;
  }
  return !input.hasReviewedLowConfidence;
}

interface LoadState {
  session: DraftPreviewSession | null;
  loading: boolean;
  error: string | null;
}

export function MultiEntryPreviewScreen({
  userId,
  draftId,
  role,
  todayIst,
  categories,
  flats,
  appSettings,
  isOnline,
  draftsRepo,
  entriesRepo,
  transactionRepo,
  rpcClient,
  fileSystemPort,
  audioPlayer,
  openDuesByFlatId,
  openDuesLoadingFlatId,
  openDuesError,
  onRequestOpenDues,
  onCheckNearDuplicate,
  renderReceiptSection,
  receiptStoragePath,
  uploadLocalReceipt,
  allowSingleEntrySkip = false,
  onTransactionSaved,
  onDraftDiscarded,
  onComplete,
  testID,
}: MultiEntryPreviewScreenProps) {
  const effectiveTodayIst = todayIst ?? getTodayIst();
  const [loadState, setLoadState] = useState<LoadState>({
    session: null,
    loading: true,
    error: null,
  });
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [reviewedEntryIds, setReviewedEntryIds] = useState<Record<string, boolean>>({});

  const refreshSession = useCallback(async () => {
    setLoadState((prev) => ({
      ...prev,
      loading: prev.session === null,
      error: null,
    }));
    try {
      const session = await loadDraftPreviewSession({
        userId,
        draftId,
        draftsRepo,
        entriesRepo,
      });
      setLoadState({
        session,
        loading: false,
        error: null,
      });
    } catch (error) {
      const message =
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : 'Could not load draft preview.';
      setLoadState((prev) => ({
        ...prev,
        loading: false,
        error: message,
      }));
    }
  }, [draftId, draftsRepo, entriesRepo, userId]);

  useEffect(() => {
    void refreshSession();
  }, [refreshSession]);

  const session = loadState.session;
  const activeEntry = session?.activeEntry ?? null;

  const mappedEntry = useMemo(() => {
    if (!activeEntry) {
      return null;
    }
    return mapParsedEntryToEditorValues({
      entry: activeEntry.parsed_entry,
      categories,
      flats,
      fallbackDateIst: session?.draft.reference_date_ist ?? effectiveTodayIst,
      clientRequestId: activeEntry.client_request_id,
      receiptStoragePath: receiptStoragePath ?? activeEntry.uploaded_receipt_path,
    });
  }, [
    activeEntry,
    categories,
    effectiveTodayIst,
    flats,
    receiptStoragePath,
    session?.draft.reference_date_ist,
  ]);

  const hasReviewedActiveEntry = activeEntry ? Boolean(reviewedEntryIds[activeEntry.id]) : false;

  const handleConfirmSubmit = useCallback(
    async (payload: TransactionEditorSubmitPayload) => {
      if (!session || !activeEntry || !mappedEntry) {
        return;
      }
      setActionError(null);

      const confirmedDiff = buildConfirmedDiff(activeEntry.parsed_entry, payload);
      if (
        shouldBlockLowConfidenceSubmit({
          validation: mappedEntry.validation,
          hasReviewedLowConfidence: hasReviewedActiveEntry,
          confirmedDiff,
        })
      ) {
        const msg =
          'Review required: please check the confirmation box above to confirm you reviewed the highlighted details before saving.';
        setActionError(msg);
        throw new Error(msg);
      }

      setActionBusy(true);
      try {
        const outcome = await confirmDraftEntry({
          draft: session.draft,
          entry: activeEntry,
          submitPayload: payload,
          transactionRepo,
          draftsRepo,
          entriesRepo,
          fileSystemPort,
          receiptStoragePath,
          uploadLocalReceipt,
        });

        setLoadState({
          session: outcome.session,
          loading: false,
          error: null,
        });

        onTransactionSaved?.({
          entry: activeEntry,
          result: outcome.result,
          payload,
          confirmedDiff: outcome.confirmedDiff,
          allEntriesComplete: outcome.allEntriesComplete,
        });
      } finally {
        setActionBusy(false);
      }
    },
    [
      activeEntry,
      draftsRepo,
      entriesRepo,
      fileSystemPort,
      hasReviewedActiveEntry,
      mappedEntry,
      onTransactionSaved,
      receiptStoragePath,
      session,
      transactionRepo,
      uploadLocalReceipt,
    ],
  );

  const handleSkipEntry = useCallback(async () => {
    if (!session || !activeEntry || actionBusy) {
      return;
    }
    setActionError(null);
    setActionBusy(true);
    try {
      const outcome = await skipDraftEntry({
        draft: session.draft,
        entry: activeEntry,
        rpcClient,
        draftsRepo,
        entriesRepo,
        fileSystemPort,
      });
      setLoadState({
        session: outcome.session,
        loading: false,
        error: null,
      });
    } catch (error) {
      const message =
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : 'Could not skip this entry. Please try again.';
      setActionError(message);
    } finally {
      setActionBusy(false);
    }
  }, [actionBusy, activeEntry, draftsRepo, entriesRepo, fileSystemPort, rpcClient, session]);

  const handleDiscardDraft = useCallback(async () => {
    if (!session || actionBusy) {
      return;
    }
    if (!canDiscardDraft(session.confirmedCount)) {
      return;
    }
    setActionError(null);
    setActionBusy(true);
    try {
      await discardDraft({
        draft: session.draft,
        entries: session.entries,
        rpcClient,
        draftsRepo,
        fileSystemPort,
      });
      onDraftDiscarded?.(session.draft.id);
    } catch (error) {
      const message =
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : 'Could not discard this draft. Please try again.';
      setActionError(message);
    } finally {
      setActionBusy(false);
    }
  }, [actionBusy, draftsRepo, fileSystemPort, onDraftDiscarded, rpcClient, session]);

  if (loadState.loading) {
    return (
      <View style={styles.centerContainer} {...(testID !== undefined ? { testID } : {})}>
        <ActivityIndicator size="large" color={COLORS.primary} />
        <Text style={styles.loadingText}>Loading AI preview…</Text>
      </View>
    );
  }

  if (loadState.error !== null || session === null) {
    return (
      <View style={styles.centerContainer} {...(testID !== undefined ? { testID } : {})}>
        <EmptyState
          title="Could not open preview"
          description={loadState.error ?? 'Draft is no longer available.'}
          tone="error"
          retryLabel="Try Again"
          onRetry={() => {
            void refreshSession();
          }}
          testID="ai-preview-error-state"
        />
      </View>
    );
  }

  if (session.isComplete || activeEntry === null || mappedEntry === null) {
    return (
      <ScrollView
        style={styles.screen}
        contentContainerStyle={styles.content}
        {...(testID !== undefined ? { testID } : {})}
      >
        <SeniorCard title="All Entries Reviewed" testID="ai-preview-complete-card">
          <Text style={styles.summaryText}>
            Confirmed: {String(session.confirmedCount)} of {String(session.totalCount)}
          </Text>
          {session.skippedCount > 0 ? (
            <Text style={styles.summarySubtext}>Skipped: {String(session.skippedCount)}</Text>
          ) : null}
          <SeniorButton
            label="Done"
            variant="primary"
            fullWidth
            onPress={() => onComplete?.(session)}
            testID="ai-preview-done-button"
          />
        </SeniorCard>
      </ScrollView>
    );
  }

  const headerTitle = getPreviewHeaderTitle(session.totalCount, session.activeEntryPosition);
  const showDiscardButton = canDiscardDraft(session.confirmedCount);
  const showSkipButton = session.totalCount > 1 || allowSingleEntrySkip;
  const confidencePercent = Math.round(mappedEntry.validation.confidence * 100);

  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={styles.content}
      {...(testID !== undefined ? { testID } : {})}
    >
      {/* 1. Multi-Entry Stepper Header */}
      <View style={styles.header} testID="ai-preview-header">
        <Text
          accessibilityRole="header"
          style={styles.headerTitle}
          testID="ai-preview-header-title"
        >
          {headerTitle}
        </Text>
        <View style={styles.badgeRow}>
          <StatusBadge
            status="Paid"
            label={`Confirmed: ${String(session.confirmedCount)}`}
            testID="ai-preview-confirmed-badge"
          />
          {session.skippedCount > 0 ? (
            <StatusBadge
              status="Vacant"
              label={`Skipped: ${String(session.skippedCount)}`}
              testID="ai-preview-skipped-badge"
            />
          ) : null}
          <StatusBadge
            status="Partial"
            label={`Remaining: ${String(session.pendingEntries.length)}`}
            testID="ai-preview-remaining-badge"
          />
        </View>
      </View>

      {/* 2. Verbatim Plain-Text Transcript Card (strictly plain React Text, never HTML) */}
      {session.draft.transcript && session.draft.transcript.trim().length > 0 ? (
        <SeniorCard title="Transcript" testID="ai-preview-transcript-card">
          <Text style={styles.transcriptText} testID="ai-preview-transcript-text">
            {session.draft.transcript}
          </Text>
        </SeniorCard>
      ) : null}

      {/* 3. Parse Warnings Card */}
      {session.draft.parse_warnings.length > 0 ? (
        <SeniorCard title="Notes From AI Parser" tone="warning" testID="ai-preview-warnings-card">
          {session.draft.parse_warnings.map((warning, idx) => (
            <Text key={`${String(idx)}-${warning}`} style={styles.warningText}>
              • {warning}
            </Text>
          ))}
        </SeniorCard>
      ) : null}

      {/* 4. Inline .m4a Audio Replay Bar */}
      {session.draft.local_audio_uri ? (
        <InlineAudioReplayBar
          audioUri={session.draft.local_audio_uri}
          audioPlayer={audioPlayer}
          disabled={actionBusy}
          testID="ai-preview-audio-replay"
        />
      ) : null}

      {/* 5. High-Contrast Amber Low-Confidence & Missing Fields Banner */}
      {mappedEntry.validation.requiresAttention ? (
        <SeniorCard
          title="Please Check Highlighted Details"
          subtitle={`AI confidence: ${String(confidencePercent)}%`}
          tone="warning"
          testID="ai-preview-amber-warning-card"
        >
          {mappedEntry.validation.isLowConfidence ? (
            <Text style={styles.warningText} testID="ai-preview-low-confidence-text">
              Confidence is below 75%. Please verify all fields carefully against the transcript or
              audio recording.
            </Text>
          ) : null}

          {mappedEntry.validation.missingFieldLabels.length > 0 ? (
            <Text style={styles.warningText} testID="ai-preview-missing-fields-text">
              Missing required fields: {mappedEntry.validation.missingFieldLabels.join(', ')}.
            </Text>
          ) : null}

          {mappedEntry.validation.ambiguityNotes ? (
            <Text style={styles.warningText} testID="ai-preview-ambiguity-notes-text">
              Ambiguity note: {mappedEntry.validation.ambiguityNotes}
            </Text>
          ) : null}

          {mappedEntry.validation.requiresExplicitReviewAck ? (
            <Pressable
              accessibilityRole="checkbox"
              accessibilityState={{ checked: hasReviewedActiveEntry, disabled: actionBusy }}
              disabled={actionBusy}
              onPress={() => {
                setActionError(null);
                setReviewedEntryIds((prev) => ({
                  ...prev,
                  [activeEntry.id]: !prev[activeEntry.id],
                }));
              }}
              testID="ai-preview-review-ack-checkbox"
              style={[styles.ackButton, hasReviewedActiveEntry && styles.ackButtonChecked]}
            >
              <Text
                style={[
                  styles.ackButtonText,
                  hasReviewedActiveEntry && styles.ackButtonTextChecked,
                ]}
              >
                {hasReviewedActiveEntry
                  ? '✓ Reviewed — ready to confirm'
                  : 'Tap to confirm you reviewed the highlighted details'}
              </Text>
            </Pressable>
          ) : null}
        </SeniorCard>
      ) : null}

      {actionError ? (
        <SeniorCard title="Action Required" tone="danger" testID="ai-preview-action-error-card">
          <Text style={styles.errorText}>{actionError}</Text>
        </SeniorCard>
      ) : null}

      {/* 6. Keyed TransactionEditorForm for the Active Entry */}
      <TransactionEditorForm
        key={activeEntry.id}
        role={role}
        todayIst={effectiveTodayIst}
        categories={categories}
        flats={flats}
        appSettings={appSettings}
        isOnline={isOnline}
        initialValues={mappedEntry.initialValues}
        openDuesByFlatId={openDuesByFlatId}
        openDuesLoadingFlatId={openDuesLoadingFlatId}
        openDuesError={openDuesError}
        onRequestOpenDues={onRequestOpenDues}
        {...(onCheckNearDuplicate ? { onCheckNearDuplicate } : {})}
        onSubmit={handleConfirmSubmit}
        renderReceiptSection={renderReceiptSection}
        receiptStoragePath={receiptStoragePath ?? activeEntry.uploaded_receipt_path}
        submitLabel={
          session.totalCount > 1 && session.activeEntryPosition !== null
            ? `Confirm & Save Entry ${String(session.activeEntryPosition)} of ${String(session.totalCount)}`
            : 'Confirm & Save'
        }
        resetOnSuccess={false}
        testID={`ai-preview-editor-entry-${String(activeEntry.entry_index)}`}
      />

      {/* 7. Skip This Entry & Re-record / Discard Actions */}
      <View style={styles.secondaryActions}>
        {showSkipButton ? (
          <SeniorButton
            label="Skip This Entry"
            variant="secondary"
            fullWidth
            disabled={actionBusy}
            onPress={() => {
              void handleSkipEntry();
            }}
            testID="ai-preview-skip-entry-button"
          />
        ) : null}

        {showDiscardButton ? (
          <SeniorButton
            label="Re-record / Discard"
            variant="danger"
            fullWidth
            disabled={actionBusy}
            onPress={() => {
              void handleDiscardDraft();
            }}
            testID="ai-preview-discard-draft-button"
          />
        ) : null}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: COLORS.background,
  },
  content: {
    padding: SPACING.lg,
    gap: SPACING.lg,
  },
  centerContainer: {
    flex: 1,
    backgroundColor: COLORS.background,
    padding: SPACING.lg,
    alignItems: 'center',
    justifyContent: 'center',
    gap: SPACING.md,
  },
  loadingText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textSecondary,
  },
  header: {
    gap: SPACING.sm,
  },
  headerTitle: {
    fontSize: TYPOGRAPHY.title,
    lineHeight: LINE_HEIGHTS.title,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  badgeRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: SPACING.sm,
  },
  transcriptText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textPrimary,
  },
  warningText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    fontWeight: '600',
    color: COLORS.warningText,
  },
  ackButton: {
    minHeight: MIN_TOUCH_TARGET_DP,
    paddingHorizontal: SPACING.lg,
    paddingVertical: SPACING.md,
    borderRadius: RADII.md,
    borderWidth: 2,
    borderColor: COLORS.warningBorder,
    backgroundColor: COLORS.surface,
    justifyContent: 'center',
  },
  ackButtonChecked: {
    backgroundColor: COLORS.primary,
    borderColor: COLORS.primary,
  },
  ackButtonText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    fontWeight: '700',
    color: COLORS.warningText,
    textAlign: 'center',
  },
  ackButtonTextChecked: {
    color: COLORS.textOnPrimary,
  },
  errorText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    fontWeight: '600',
    color: COLORS.dangerText,
  },
  secondaryActions: {
    gap: SPACING.md,
    paddingBottom: SPACING.xl,
  },
  summaryText: {
    fontSize: TYPOGRAPHY.bodyLarge,
    lineHeight: LINE_HEIGHTS.bodyLarge,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  summarySubtext: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textSecondary,
  },
});
