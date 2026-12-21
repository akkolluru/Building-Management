import { ACCOUNTING_TIMEZONE, getTodayIst, type UserRole } from '@repo/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import type { PendingDraftRecord, PendingDraftStatus } from '../contracts/index.js';
import {
  COLORS,
  EmptyState,
  LINE_HEIGHTS,
  RADII,
  SeniorButton,
  SeniorCard,
  SPACING,
  StatusBadge,
  type StatusBadgeKind,
  TYPOGRAPHY,
} from '../ui/index.js';
import {
  isInFlightDraftStatus,
  isSyncableDraftStatus,
  runSequentialDraftSync,
  type DraftSyncProgress,
  type SequentialDraftSyncSummary,
  type SingleDraftSyncResult,
} from './sequential-sync.js';
import {
  buildAdminShareMessage,
  evaluateDraftStaleness,
  type DraftStalenessResult,
  ReactNativeSharePort,
  type SharePort,
} from './stale-draft-guard.js';

export type DraftInputDisplayMode = 'Voice' | 'Text' | 'Manual';

export interface DraftQueueItem {
  draft: PendingDraftRecord;
  entrySummary?: string | null | undefined;
  transactionDateIst?: string | undefined;
  inputModeLabel?: DraftInputDisplayMode | undefined;
}

export interface DraftStatusBadgeConfig {
  status: StatusBadgeKind;
  label: string;
}

const IST_TIMESTAMP_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: ACCOUNTING_TIMEZONE,
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/**
 * Filters out `confirmed` drafts so only active queue items are displayed.
 */
export function filterActiveDraftQueueItems(
  items: readonly DraftQueueItem[],
): DraftQueueItem[] {
  return items.filter((item) => item.draft.status !== 'confirmed');
}

/**
 * Maps a `PendingDraftStatus` to a high-contrast `StatusBadgeKind` and plain-English label.
 */
export function getDraftStatusBadgeConfig(status: PendingDraftStatus): DraftStatusBadgeConfig {
  switch (status) {
    case 'captured_offline':
      return { status: 'Offline', label: 'Saved Offline' };
    case 'uploading':
      return { status: 'Partial', label: 'Uploading Audio...' };
    case 'parsing':
      return { status: 'Partial', label: 'Parsing Entry...' };
    case 'parse_failed':
      return { status: 'Pending', label: 'Needs Attention' };
    case 'parsed_ready':
      return { status: 'Paid', label: 'Ready to Review' };
    case 'submitting':
      return { status: 'Partial', label: 'Confirming...' };
    case 'confirmed':
      return { status: 'Paid', label: 'Confirmed' };
    default: {
      const exhaustiveCheck: never = status;
      throw new Error(`Unhandled draft status: ${String(exhaustiveCheck)}`);
    }
  }
}

/**
 * Formats the human-readable input mode (`Voice`, `Text`, or `Manual`).
 */
export function formatDraftInputModeLabel(
  draft: Pick<PendingDraftRecord, 'input_mode'>,
  overrideLabel?: DraftInputDisplayMode,
): DraftInputDisplayMode {
  if (overrideLabel !== undefined) {
    return overrideLabel;
  }
  switch (draft.input_mode) {
    case 'voice':
      return 'Voice';
    case 'text':
      return 'Text';
    default: {
      const exhaustiveCheck: never = draft.input_mode;
      throw new Error(`Unhandled input_mode: ${String(exhaustiveCheck)}`);
    }
  }
}

/**
 * Formats an ISO-8601 timestamp into IST display text (e.g. `"18 Dec 2026, 14:30 IST"`).
 */
export function formatDraftRecordedTimestampIst(createdAtIso: string): string {
  const parsedMs = Date.parse(createdAtIso);
  if (!Number.isFinite(parsedMs)) {
    return createdAtIso;
  }
  return `${IST_TIMESTAMP_FORMATTER.format(new Date(parsedMs))} IST`;
}

/**
 * Resolves the primary preview text shown on a queue card.
 */
export function getDraftPreviewText(
  draft: Pick<PendingDraftRecord, 'input_mode' | 'transcript' | 'raw_text_input'>,
): string {
  const transcript = draft.transcript?.trim();
  if (transcript && transcript.length > 0) {
    return transcript;
  }
  const rawText = draft.raw_text_input?.trim();
  if (rawText && rawText.length > 0) {
    return rawText;
  }
  return draft.input_mode === 'voice'
    ? 'Voice recording saved offline'
    : 'Text note saved offline';
}

/**
 * Formats the top Sync CTA label, including sequential progress `"Syncing 1 of N..."`.
 */
export function formatSyncCtaLabel(
  isSyncing: boolean,
  syncProgress: DraftSyncProgress | null | undefined,
): string {
  if (!isSyncing) {
    return 'Sync Pending Drafts';
  }
  if (syncProgress && syncProgress.totalCount > 0) {
    return `Syncing ${syncProgress.currentIndex} of ${syncProgress.totalCount}...`;
  }
  return 'Syncing Pending Drafts...';
}

export interface PendingDraftsQueueViewProps {
  items: readonly DraftQueueItem[];
  role: UserRole;
  todayIst: string;
  openingBalanceDate: string;
  nowMs: number;
  isOnline: boolean;
  isSyncing: boolean;
  syncProgress?: DraftSyncProgress | null | undefined;
  lastSyncSummary?: SequentialDraftSyncSummary | null | undefined;
  actionError?: string | null | undefined;
  discardingDraftId?: string | null | undefined;
  onSyncPendingDrafts: () => void;
  onReviewAndConfirm: (draftId: string) => void;
  onRetryDraft: (draftId: string) => void;
  onEnterManually: (draftId: string) => void;
  onShareToAdmin: (item: DraftQueueItem, staleness: DraftStalenessResult) => void;
  onDiscardDraft: (draftId: string) => void;
  testID?: string | undefined;
}

/**
 * Stateless presentation view for the MOB-13 Pending Drafts Queue screen.
 */
export function PendingDraftsQueueView({
  items,
  role,
  todayIst,
  openingBalanceDate,
  nowMs,
  isOnline,
  isSyncing,
  syncProgress,
  lastSyncSummary,
  actionError,
  discardingDraftId,
  onSyncPendingDrafts,
  onReviewAndConfirm,
  onRetryDraft,
  onEnterManually,
  onShareToAdmin,
  onDiscardDraft,
  testID = 'pending-drafts-queue-screen',
}: PendingDraftsQueueViewProps) {
  const activeItems = filterActiveDraftQueueItems(items);
  const syncableCount = activeItems.filter((item) => isSyncableDraftStatus(item.draft.status)).length;
  const syncDisabled = !isOnline || isSyncing || syncableCount === 0;
  const syncCtaLabel = formatSyncCtaLabel(isSyncing, syncProgress);

  return (
    <ScrollView
      testID={testID}
      style={styles.screen}
      contentContainerStyle={styles.content}
    >
      <View style={styles.headerBlock}>
        <Text style={styles.heading}>Pending Drafts</Text>
        <Text style={styles.subheading}>
          Review and confirm each draft before it is added to the ledger.
        </Text>
      </View>

      {activeItems.length > 0 ? (
        <View style={styles.syncSection}>
          <SeniorButton
            label={syncCtaLabel}
            variant="primary"
            fullWidth
            disabled={syncDisabled}
            onPress={onSyncPendingDrafts}
            testID="sync-pending-drafts-button"
          />

          {isSyncing && syncProgress ? (
            <Text style={styles.progressText} testID="sync-progress-indicator">
              {`Syncing ${syncProgress.currentIndex} of ${syncProgress.totalCount}...`}
            </Text>
          ) : null}

          {!isOnline ? (
            <View style={styles.offlineNote} testID="queue-offline-cue">
              <Text style={styles.offlineNoteText}>
                You are offline. Connect to the internet to sync pending drafts.
              </Text>
            </View>
          ) : null}

          {lastSyncSummary && lastSyncSummary.errorMessage ? (
            <View style={styles.warningBanner} testID="sync-summary-error">
              <Text style={styles.warningBannerText}>{lastSyncSummary.errorMessage}</Text>
            </View>
          ) : null}

          {lastSyncSummary &&
          lastSyncSummary.stoppedReason === 'completed' &&
          lastSyncSummary.syncedDraftIds.length > 0 ? (
            <View style={styles.infoBanner} testID="sync-summary-success">
              <Text style={styles.infoBannerText}>
                {lastSyncSummary.syncedDraftIds.length === 1
                  ? '1 draft is parsed and ready for your review.'
                  : `${lastSyncSummary.syncedDraftIds.length} drafts are parsed and ready for your review.`}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {actionError ? (
        <View style={styles.errorBanner} testID="queue-action-error">
          <Text style={styles.errorBannerText}>{actionError}</Text>
        </View>
      ) : null}

      {activeItems.length === 0 ? (
        <EmptyState
          title="No Pending Drafts"
          description="Offline voice notes and text entries waiting to sync will appear here."
          testID="pending-drafts-empty-state"
        />
      ) : (
        <View style={styles.list}>
          {activeItems.map((item) => {
            const { draft } = item;
            const statusBadge = getDraftStatusBadgeConfig(draft.status);
            const modeLabel = formatDraftInputModeLabel(draft, item.inputModeLabel);
            const previewText = getDraftPreviewText(draft);
            const timestampLabel = formatDraftRecordedTimestampIst(draft.created_at_iso);
            const effectiveTxDate = item.transactionDateIst ?? draft.reference_date_ist;
            const staleness = evaluateDraftStaleness({
              createdAtIso: draft.created_at_iso,
              transactionDateIst: effectiveTxDate,
              role,
              todayIst,
              openingBalanceDate,
              nowMs,
            });
            const isInFlight = isInFlightDraftStatus(draft.status);
            const isDiscarding = discardingDraftId === draft.id;
            const canDiscard = !isInFlight && !isSyncing && !isDiscarding;

            return (
              <SeniorCard
                key={draft.id}
                tone={staleness.isClosedMonthForTreasurer ? 'warning' : 'default'}
                testID={`draft-card-${draft.id}`}
              >
                <View style={styles.cardTopRow}>
                  <StatusBadge
                    status={statusBadge.status}
                    label={statusBadge.label}
                    testID={`draft-status-badge-${draft.id}`}
                  />
                  <View style={styles.modeChip} testID={`draft-mode-${draft.id}`}>
                    <Text style={styles.modeChipText}>{modeLabel}</Text>
                  </View>
                </View>

                <Text style={styles.previewText} testID={`draft-preview-${draft.id}`}>
                  {previewText}
                </Text>

                {item.entrySummary && item.entrySummary.trim().length > 0 ? (
                  <Text style={styles.entrySummaryText} testID={`draft-entry-summary-${draft.id}`}>
                    {item.entrySummary}
                  </Text>
                ) : null}

                <Text style={styles.timestampText} testID={`draft-timestamp-${draft.id}`}>
                  {timestampLabel}
                </Text>

                {draft.status === 'parse_failed' && draft.error_message ? (
                  <View style={styles.errorBanner} testID={`draft-parse-error-${draft.id}`}>
                    <Text style={styles.errorBannerText}>{draft.error_message}</Text>
                  </View>
                ) : null}

                {staleness.isOver24Hours && staleness.over24HoursBanner ? (
                  <View style={styles.warningBanner} testID={`draft-stale-24h-banner-${draft.id}`}>
                    <Text style={styles.warningBannerText}>{staleness.over24HoursBanner}</Text>
                  </View>
                ) : null}

                {staleness.isClosedMonthForTreasurer && staleness.closedMonthMessage ? (
                  <View
                    style={styles.closedMonthBox}
                    testID={`draft-closed-month-card-${draft.id}`}
                  >
                    <Text style={styles.closedMonthText}>{staleness.closedMonthMessage}</Text>
                    <View style={styles.actionsColumn}>
                      <SeniorButton
                        label="Share to Admin (WhatsApp/Copy)"
                        variant="primary"
                        fullWidth
                        onPress={() => onShareToAdmin(item, staleness)}
                        testID={`draft-share-admin-btn-${draft.id}`}
                      />
                      <SeniorButton
                        label="Discard Draft"
                        variant="danger"
                        fullWidth
                        disabled={!canDiscard}
                        loading={isDiscarding}
                        onPress={() => onDiscardDraft(draft.id)}
                        testID={`draft-discard-btn-${draft.id}`}
                      />
                    </View>
                  </View>
                ) : (
                  <View style={styles.actionsColumn}>
                    {draft.status === 'parsed_ready' ? (
                      <SeniorButton
                        label="Review & Confirm"
                        variant="primary"
                        fullWidth
                        disabled={isSyncing}
                        onPress={() => onReviewAndConfirm(draft.id)}
                        testID={`draft-review-btn-${draft.id}`}
                      />
                    ) : null}

                    {draft.status === 'parse_failed' ? (
                      <>
                        <SeniorButton
                          label="Retry Sync"
                          variant="primary"
                          fullWidth
                          disabled={!isOnline || isSyncing}
                          onPress={() => onRetryDraft(draft.id)}
                          testID={`draft-retry-btn-${draft.id}`}
                        />
                        <SeniorButton
                          label="Enter Manually"
                          variant="secondary"
                          fullWidth
                          disabled={isSyncing}
                          onPress={() => onEnterManually(draft.id)}
                          testID={`draft-manual-btn-${draft.id}`}
                        />
                      </>
                    ) : null}

                    {!isInFlight ? (
                      <SeniorButton
                        label="Discard Draft"
                        variant="danger"
                        fullWidth
                        disabled={!canDiscard}
                        loading={isDiscarding}
                        onPress={() => onDiscardDraft(draft.id)}
                        testID={`draft-discard-btn-${draft.id}`}
                      />
                    ) : null}
                  </View>
                )}
              </SeniorCard>
            );
          })}
        </View>
      )}
    </ScrollView>
  );
}

export interface PendingDraftsQueueScreenProps {
  items: readonly DraftQueueItem[];
  role: UserRole;
  todayIst?: string | undefined;
  openingBalanceDate: string;
  nowMs?: (() => number) | undefined;
  isOnline: boolean;
  syncSingleDraft: (
    draft: PendingDraftRecord,
    currentIndex: number,
    totalCount: number,
  ) => Promise<SingleDraftSyncResult>;
  sharePort?: SharePort | undefined;
  onReviewAndConfirm: (draftId: string) => void;
  onEnterManually: (draftId: string) => void;
  onDiscardDraft: (draftId: string) => Promise<void> | void;
  onSyncCompleted?: ((summary: SequentialDraftSyncSummary) => void) | undefined;
  testID?: string | undefined;
}

/**
 * Stateful container for the Pending Drafts Queue screen that orchestrates sequential sync,
 * Admin WhatsApp/Copy sharing via `SharePort`, and draft discard actions.
 */
export function PendingDraftsQueueScreen({
  items,
  role,
  todayIst,
  openingBalanceDate,
  nowMs = Date.now,
  isOnline,
  syncSingleDraft,
  sharePort,
  onReviewAndConfirm,
  onEnterManually,
  onDiscardDraft,
  onSyncCompleted,
  testID,
}: PendingDraftsQueueScreenProps) {
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncProgress, setSyncProgress] = useState<DraftSyncProgress | null>(null);
  const [lastSyncSummary, setLastSyncSummary] = useState<SequentialDraftSyncSummary | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [discardingDraftId, setDiscardingDraftId] = useState<string | null>(null);

  const abortControllerRef = useRef<AbortController | null>(null);
  const isSyncingRef = useRef(false);
  const defaultSharePortRef = useRef<SharePort | null>(null);
  if (defaultSharePortRef.current === null) {
    defaultSharePortRef.current = new ReactNativeSharePort();
  }
  const activeSharePort = sharePort ?? defaultSharePortRef.current;

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  const runSyncForDrafts = useCallback(
    async (draftsToSync: readonly PendingDraftRecord[]) => {
      if (isSyncingRef.current) {
        return;
      }
      isSyncingRef.current = true;
      const controller = new AbortController();
      abortControllerRef.current = controller;
      setIsSyncing(true);
      setSyncProgress(null);
      setActionError(null);

      try {
        const summary = await runSequentialDraftSync({
          drafts: draftsToSync,
          isOnline,
          syncSingleDraft,
          onDraftProgress: (progress) => setSyncProgress(progress),
          signal: controller.signal,
        });
        setLastSyncSummary(summary);
        onSyncCompleted?.(summary);
      } catch (error) {
        const message =
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : 'Unable to sync pending drafts.';
        setActionError(message);
      } finally {
        abortControllerRef.current = null;
        isSyncingRef.current = false;
        setIsSyncing(false);
        setSyncProgress(null);
      }
    },
    [isOnline, onSyncCompleted, syncSingleDraft],
  );

  const handleSyncPendingDrafts = useCallback(() => {
    void runSyncForDrafts(items.map((item) => item.draft));
  }, [items, runSyncForDrafts]);

  const handleRetryDraft = useCallback(
    (draftId: string) => {
      const target = items.find((item) => item.draft.id === draftId);
      if (!target) {
        return;
      }
      void runSyncForDrafts([target.draft]);
    },
    [items, runSyncForDrafts],
  );

  const handleShareToAdmin = useCallback(
    async (item: DraftQueueItem) => {
      setActionError(null);
      try {
        const message = buildAdminShareMessage({
          draft: item.draft,
          entrySummary: item.entrySummary,
          transactionDateIst: item.transactionDateIst,
        });
        await activeSharePort.shareText({
          title: 'Pending Society Entry',
          message,
        });
      } catch (error) {
        const message =
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : 'Unable to open share sheet.';
        setActionError(message);
      }
    },
    [activeSharePort],
  );

  const handleDiscardDraft = useCallback(
    async (draftId: string) => {
      setActionError(null);
      setDiscardingDraftId(draftId);
      try {
        await onDiscardDraft(draftId);
      } catch (error) {
        const message =
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : 'Unable to discard draft.';
        setActionError(message);
      } finally {
        setDiscardingDraftId(null);
      }
    },
    [onDiscardDraft],
  );

  const resolvedNowMs = nowMs();
  const effectiveTodayIst = todayIst ?? getTodayIst(new Date(resolvedNowMs));

  return (
    <PendingDraftsQueueView
      items={items}
      role={role}
      todayIst={effectiveTodayIst}
      openingBalanceDate={openingBalanceDate}
      nowMs={resolvedNowMs}
      isOnline={isOnline}
      isSyncing={isSyncing}
      syncProgress={syncProgress}
      lastSyncSummary={lastSyncSummary}
      actionError={actionError}
      discardingDraftId={discardingDraftId}
      onSyncPendingDrafts={handleSyncPendingDrafts}
      onReviewAndConfirm={onReviewAndConfirm}
      onRetryDraft={handleRetryDraft}
      onEnterManually={onEnterManually}
      onShareToAdmin={(item) => {
        void handleShareToAdmin(item);
      }}
      onDiscardDraft={(draftId) => {
        void handleDiscardDraft(draftId);
      }}
      testID={testID}
    />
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
    paddingBottom: SPACING.xxl,
  },
  headerBlock: {
    gap: SPACING.xs,
  },
  heading: {
    fontSize: TYPOGRAPHY.title,
    lineHeight: LINE_HEIGHTS.title,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  subheading: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    color: COLORS.textSecondary,
  },
  syncSection: {
    gap: SPACING.md,
  },
  progressText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    fontWeight: '700',
    color: COLORS.primary,
    textAlign: 'center',
  },
  offlineNote: {
    backgroundColor: COLORS.offlineSurface,
    borderColor: COLORS.offlineBorder,
    borderWidth: 1.5,
    borderRadius: RADII.md,
    padding: SPACING.md,
  },
  offlineNoteText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    fontWeight: '600',
    color: COLORS.offlineText,
  },
  list: {
    gap: SPACING.lg,
  },
  cardTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: SPACING.sm,
  },
  modeChip: {
    backgroundColor: COLORS.surfaceMuted,
    borderColor: COLORS.border,
    borderWidth: 1,
    borderRadius: RADII.pill,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.xs,
  },
  modeChipText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    fontWeight: '700',
    color: COLORS.textSecondary,
  },
  previewText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    fontWeight: '600',
    color: COLORS.textPrimary,
  },
  entrySummaryText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    color: COLORS.textSecondary,
  },
  timestampText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    color: COLORS.textSecondary,
  },
  warningBanner: {
    backgroundColor: COLORS.warningSurface,
    borderColor: COLORS.warningBorder,
    borderWidth: 1.5,
    borderRadius: RADII.md,
    padding: SPACING.md,
  },
  warningBannerText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    fontWeight: '700',
    color: COLORS.warningText,
  },
  infoBanner: {
    backgroundColor: '#EFF6FF',
    borderColor: COLORS.primary,
    borderWidth: 1.5,
    borderRadius: RADII.md,
    padding: SPACING.md,
  },
  infoBannerText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    fontWeight: '600',
    color: COLORS.primary,
  },
  errorBanner: {
    backgroundColor: COLORS.dangerSurface,
    borderColor: COLORS.dangerBorder,
    borderWidth: 1.5,
    borderRadius: RADII.md,
    padding: SPACING.md,
  },
  errorBannerText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    fontWeight: '700',
    color: COLORS.dangerText,
  },
  closedMonthBox: {
    gap: SPACING.md,
  },
  closedMonthText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    fontWeight: '700',
    color: COLORS.warningText,
  },
  actionsColumn: {
    gap: SPACING.sm,
  },
});
