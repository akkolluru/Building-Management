import { formatPaiseToInr } from '@repo/shared';
import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { CachedUserProfile } from '../contracts/index.js';
import {
  buildDisplayNameLookup,
  deduplicateLedgerItems,
  formatIstDateLabel,
  formatLedgerEntrySubtitle,
  formatPaymentMode,
  type LedgerCursor,
  type LedgerItemDto,
  type MobileReadRepository,
} from '../data/index.js';
import {
  COLORS,
  EmptyState,
  InrAmountText,
  type InrAmountTone,
  LINE_HEIGHTS,
  MIN_TOUCH_TARGET_DP,
  OfflineBanner,
  RADII,
  SeniorButton,
  SPACING,
  StatusBadge,
  TYPOGRAPHY,
} from '../ui/index.js';
import {
  executeFlagTransaction,
  executeQuickUndo,
  FlagMistakeModal,
  type SupabaseUndoFlagClient,
  TransactionUndoFlagControls,
  UndoReasonModal,
} from '../undo/index.js';
import { LedgerDetailSheet } from './LedgerDetailSheet.js';

export interface LedgerScreenProps {
  repository: MobileReadRepository;
  profile: CachedUserProfile;
  onViewReceipt?: ((receiptStoragePath: string) => void | Promise<void>) | undefined;
  undoFlagClient?: SupabaseUndoFlagClient | undefined;
  clockSkewMs?: number | undefined;
  onAppendReceipt?: ((item: LedgerItemDto) => Promise<void>) | undefined;
  onEntryMutated?: (() => void) | undefined;
  testID?: string | undefined;
}

interface LedgerState {
  items: LedgerItemDto[];
  nextCursor: LedgerCursor | null;
  hasMore: boolean;
  displayNameLookup: Record<string, string>;
  fromCache: boolean;
  cachedAtIso: string | null;
  loading: boolean;
  refreshing: boolean;
  loadingMore: boolean;
  error: string | null;
}

function resolveRowAmountDisplay(item: LedgerItemDto): {
  paise: number;
  tone: InrAmountTone;
  showPlusSign: boolean;
} {
  switch (item.type) {
    case 'credit':
      return { paise: Math.abs(item.amount_paise), tone: 'credit', showPlusSign: true };
    case 'debit':
      return { paise: -Math.abs(item.amount_paise), tone: 'debit', showPlusSign: false };
    case 'transfer':
      return { paise: Math.abs(item.amount_paise), tone: 'neutral', showPlusSign: false };
    default: {
      const exhaustiveCheck: never = item.type;
      return exhaustiveCheck;
    }
  }
}

export function LedgerScreen({
  repository,
  profile,
  onViewReceipt,
  undoFlagClient,
  clockSkewMs = 0,
  onAppendReceipt,
  onEntryMutated,
  testID,
}: LedgerScreenProps) {
  const [state, setState] = useState<LedgerState>({
    items: [],
    nextCursor: null,
    hasMore: false,
    displayNameLookup: {},
    fromCache: false,
    cachedAtIso: null,
    loading: true,
    refreshing: false,
    loadingMore: false,
    error: null,
  });
  const [selectedItem, setSelectedItem] = useState<LedgerItemDto | null>(null);
  const [rowUndoItem, setRowUndoItem] = useState<LedgerItemDto | null>(null);
  const [rowFlagItem, setRowFlagItem] = useState<LedgerItemDto | null>(null);
  const [appendingReceipt, setAppendingReceipt] = useState(false);
  const [appendReceiptError, setAppendReceiptError] = useState<string | null>(null);

  const loadInitialPage = useCallback(
    async (isRefresh: boolean) => {
      setState((prev) => ({
        ...prev,
        loading: !isRefresh && prev.items.length === 0,
        refreshing: isRefresh,
        error: null,
      }));

      try {
        const [pageResult, namesResult] = await Promise.all([
          repository.fetchLedgerPage(profile.user_id),
          repository.fetchActiveUserDisplayNames(profile.user_id).catch(() => null),
        ]);

        const lookup = namesResult !== null ? buildDisplayNameLookup(namesResult.data) : {};

        setState((prev) => ({
          items: deduplicateLedgerItems([], pageResult.data.items),
          nextCursor: pageResult.data.next_cursor,
          hasMore: pageResult.data.has_more,
          displayNameLookup: Object.keys(lookup).length > 0 ? lookup : prev.displayNameLookup,
          fromCache: pageResult.fromCache,
          cachedAtIso: pageResult.cachedAtIso,
          loading: false,
          refreshing: false,
          loadingMore: false,
          error: null,
        }));
      } catch (err) {
        const message =
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : 'Unable to load ledger entries.';
        setState((prev) => ({
          ...prev,
          loading: false,
          refreshing: false,
          loadingMore: false,
          error: message,
        }));
      }
    },
    [profile.user_id, repository],
  );

  const loadMore = useCallback(async () => {
    if (!state.hasMore || state.nextCursor === null || state.fromCache || state.loadingMore) {
      return;
    }

    setState((prev) => ({ ...prev, loadingMore: true, error: null }));

    try {
      const nextPage = await repository.fetchLedgerPage(profile.user_id, {
        cursor: state.nextCursor,
      });

      setState((prev) => ({
        ...prev,
        items: deduplicateLedgerItems(prev.items, nextPage.data.items),
        nextCursor: nextPage.data.next_cursor,
        hasMore: nextPage.data.has_more,
        loadingMore: false,
        error: null,
      }));
    } catch (err) {
      const message =
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : 'Unable to load older entries.';
      setState((prev) => ({
        ...prev,
        loadingMore: false,
        error: message,
      }));
    }
  }, [
    profile.user_id,
    repository,
    state.fromCache,
    state.hasMore,
    state.loadingMore,
    state.nextCursor,
  ]);

  useEffect(() => {
    void loadInitialPage(false);
  }, [loadInitialPage]);

  return (
    <View {...(testID !== undefined ? { testID } : {})} style={styles.screen}>
      <ScrollView style={styles.scroll} contentContainerStyle={styles.content}>
        <View style={styles.header}>
          <Text accessibilityRole="header" style={styles.screenTitle}>
            Ledger
          </Text>
          <SeniorButton
            label="Refresh"
            variant="secondary"
            loading={state.refreshing}
            onPress={() => {
              void loadInitialPage(true);
            }}
            testID="ledger-refresh-button"
          />
        </View>

        {state.fromCache ? (
          <OfflineBanner cachedAtIso={state.cachedAtIso} testID="ledger-offline-banner" />
        ) : null}

        {state.loading ? (
          <View style={styles.loadingContainer}>
            <ActivityIndicator size="large" color={COLORS.primary} />
            <Text style={styles.loadingText}>Loading ledger entries…</Text>
          </View>
        ) : null}

        {!state.loading && state.error !== null && state.items.length === 0 ? (
          <EmptyState
            title="Could not load ledger"
            description={state.error}
            tone="error"
            retryLabel="Try Again"
            onRetry={() => {
              void loadInitialPage(false);
            }}
            testID="ledger-error-state"
          />
        ) : null}

        {!state.loading && state.error === null && state.items.length === 0 ? (
          <EmptyState
            title="No entries yet"
            description="Recorded society transactions will appear here."
            testID="ledger-empty-state"
          />
        ) : null}

        {state.items.map((item) => {
          const amountDisplay = resolveRowAmountDisplay(item);
          const subtitle = formatLedgerEntrySubtitle(item);
          const paymentModeLabel = formatPaymentMode(item.payment_mode);

          return (
            <Pressable
              key={item.id}
              accessibilityRole="button"
              accessibilityLabel={`${subtitle}, ${item.description}, tap for details`}
              onPress={() => setSelectedItem(item)}
              testID={`ledger-row-${item.id}`}
              style={({ pressed }) => [styles.rowCard, pressed && styles.rowCardPressed]}
            >
              <View style={styles.rowTop}>
                <View style={styles.rowHeaderLeft}>
                  <Text style={styles.rowDate}>{formatIstDateLabel(item.transaction_date)}</Text>
                  <Text style={styles.rowSubtitle}>{subtitle}</Text>
                </View>
                <InrAmountText
                  paise={amountDisplay.paise}
                  size="row"
                  tone={amountDisplay.tone}
                  showPlusSign={amountDisplay.showPlusSign}
                />
              </View>

              <Text style={styles.rowDescription} numberOfLines={2}>
                {item.description}
              </Text>

              <View style={styles.rowFooter}>
                {paymentModeLabel !== null ? (
                  <Text style={styles.rowMeta}>{paymentModeLabel}</Text>
                ) : (
                  <Text style={styles.rowMeta}>Internal Transfer</Text>
                )}
                {item.is_flagged ? <StatusBadge status="Flagged" /> : null}
              </View>

              {undoFlagClient !== undefined ? (
                <TransactionUndoFlagControls
                  createdAtIso={item.created_at}
                  createdByUserId={item.created_by}
                  actorUserId={profile.user_id}
                  actorRole={profile.role}
                  isFlagged={item.is_flagged}
                  clockSkewMs={clockSkewMs}
                  showFlaggedBadge={false}
                  onPressUndo={() => setRowUndoItem(item)}
                  onPressFlag={() => setRowFlagItem(item)}
                  testID={`ledger-row-undo-flag-${item.id}`}
                />
              ) : null}
            </Pressable>
          );
        })}

        {state.error !== null && state.items.length > 0 ? (
          <Text style={styles.inlineErrorText}>{state.error}</Text>
        ) : null}

        {state.hasMore ? (
          <SeniorButton
            label={state.fromCache ? 'Load More (Offline)' : 'Load More'}
            variant="secondary"
            fullWidth
            disabled={state.fromCache}
            loading={state.loadingMore}
            onPress={() => {
              void loadMore();
            }}
            testID="ledger-load-more-button"
          />
        ) : null}
      </ScrollView>

      <LedgerDetailSheet
        item={selectedItem}
        displayNameLookup={state.displayNameLookup}
        onClose={() => {
          setSelectedItem(null);
          setAppendReceiptError(null);
        }}
        onViewReceipt={onViewReceipt}
        actorProfile={profile}
        undoFlagClient={undoFlagClient}
        clockSkewMs={clockSkewMs}
        onUndoSuccess={() => {
          void loadInitialPage(true);
          onEntryMutated?.();
        }}
        onFlagSuccess={() => {
          void loadInitialPage(true);
          onEntryMutated?.();
        }}
        onAppendReceipt={
          onAppendReceipt !== undefined
            ? async (entry) => {
                setAppendingReceipt(true);
                setAppendReceiptError(null);
                try {
                  await onAppendReceipt(entry);
                  setSelectedItem(null);
                  void loadInitialPage(true);
                  onEntryMutated?.();
                } catch (err: unknown) {
                  const message =
                    err instanceof Error && err.message.trim().length > 0
                      ? err.message
                      : 'Could not attach receipt photo. Please try again.';
                  setAppendReceiptError(message);
                } finally {
                  setAppendingReceipt(false);
                }
              }
            : undefined
        }
        appendingReceipt={appendingReceipt}
        appendReceiptError={appendReceiptError}
        testID="ledger-detail-sheet"
      />

      {undoFlagClient !== undefined && rowUndoItem !== null ? (
        <UndoReasonModal
          visible
          entrySummary={`${formatPaiseToInr(rowUndoItem.amount_paise)} · ${rowUndoItem.description}`}
          onConfirmUndo={async (reason) => {
            await executeQuickUndo({
              client: undoFlagClient,
              transactionId: rowUndoItem.id,
              expectedVersion: rowUndoItem.version,
              reason,
            });
            setRowUndoItem(null);
            void loadInitialPage(true);
            onEntryMutated?.();
          }}
          onCancel={() => setRowUndoItem(null)}
          testID="ledger-row-undo-modal"
        />
      ) : null}

      {undoFlagClient !== undefined && rowFlagItem !== null ? (
        <FlagMistakeModal
          visible
          entrySummary={`${formatPaiseToInr(rowFlagItem.amount_paise)} · ${rowFlagItem.description}`}
          onSubmitFlag={async (flagNote) => {
            await executeFlagTransaction({
              client: undoFlagClient,
              transactionId: rowFlagItem.id,
              expectedVersion: rowFlagItem.version,
              flagNote,
            });
            setRowFlagItem(null);
            void loadInitialPage(true);
            onEntryMutated?.();
          }}
          onCancel={() => setRowFlagItem(null)}
          testID="ledger-row-flag-modal"
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: COLORS.background,
  },
  scroll: {
    flex: 1,
  },
  content: {
    padding: SPACING.lg,
    gap: SPACING.md,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: SPACING.md,
  },
  screenTitle: {
    fontSize: TYPOGRAPHY.inrCard,
    lineHeight: LINE_HEIGHTS.inrCard,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  loadingContainer: {
    paddingVertical: SPACING.xxl,
    alignItems: 'center',
    gap: SPACING.md,
  },
  loadingText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textSecondary,
  },
  rowCard: {
    minHeight: MIN_TOUCH_TARGET_DP,
    backgroundColor: COLORS.surface,
    borderColor: COLORS.border,
    borderWidth: 1.5,
    borderRadius: RADII.lg,
    padding: SPACING.lg,
    gap: SPACING.sm,
  },
  rowCardPressed: {
    backgroundColor: COLORS.surfaceMuted,
    borderColor: COLORS.primary,
  },
  rowTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: SPACING.md,
  },
  rowHeaderLeft: {
    flex: 1,
    gap: SPACING.xs,
  },
  rowDate: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    color: COLORS.textSecondary,
    fontWeight: '600',
  },
  rowSubtitle: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textPrimary,
    fontWeight: '700',
  },
  rowDescription: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textPrimary,
  },
  rowFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: SPACING.sm,
    marginTop: SPACING.xs,
  },
  rowMeta: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    color: COLORS.textSecondary,
    fontWeight: '600',
  },
  inlineErrorText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    color: COLORS.dangerText,
    fontWeight: '600',
  },
});
