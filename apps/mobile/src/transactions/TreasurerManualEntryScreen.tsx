import {
  type CreateTransactionReplayResultDto,
  type FlatOpenDueDto,
  getTodayIst,
} from '@repo/shared';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { CachedUserProfile } from '../contracts/index.js';
import {
  COLORS,
  EmptyState,
  LINE_HEIGHTS,
  OfflineBanner,
  SeniorCard,
  SPACING,
  TYPOGRAPHY,
} from '../ui/index.js';
import {
  type ReceiptSlotContext,
  TransactionEditorForm,
  type TransactionEditorInitialValues,
  type TransactionEditorSubmitPayload,
} from './TransactionEditorForm.js';
import type {
  QueuedOfflineManualDraftResult,
  TransactionReferenceData,
  TransactionRepository,
} from './transaction-repository.js';

export type SavedTransactionEvent =
  | {
      mode: 'online';
      result: CreateTransactionReplayResultDto;
      payload: TransactionEditorSubmitPayload;
    }
  | {
      mode: 'offline_queued';
      queued: QueuedOfflineManualDraftResult;
      payload: TransactionEditorSubmitPayload;
    };

export interface TreasurerManualEntryScreenProps {
  repository: TransactionRepository;
  profile: CachedUserProfile;
  isOnline?: boolean | undefined;
  todayIst?: string | undefined;
  initialValues?: TransactionEditorInitialValues | undefined;
  renderReceiptSection?: ((context: ReceiptSlotContext) => ReactNode) | undefined;
  receiptStoragePath?: string | null | undefined;
  localReceiptUri?: string | null | undefined;
  onSubmitOnline?:
    | ((payload: TransactionEditorSubmitPayload) => Promise<CreateTransactionReplayResultDto>)
    | undefined;
  onTransactionSaved?: ((event: SavedTransactionEvent) => void) | undefined;
  testID?: string | undefined;
}

interface ScreenLoadState {
  data: TransactionReferenceData | null;
  loading: boolean;
  error: string | null;
}

export function TreasurerManualEntryScreen({
  repository,
  profile,
  isOnline = true,
  todayIst,
  initialValues,
  renderReceiptSection,
  receiptStoragePath,
  localReceiptUri,
  onSubmitOnline,
  onTransactionSaved,
  testID,
}: TreasurerManualEntryScreenProps) {
  const effectiveTodayIst = todayIst ?? getTodayIst();
  const [loadState, setLoadState] = useState<ScreenLoadState>({
    data: null,
    loading: true,
    error: null,
  });
  const [openDuesByFlatId, setOpenDuesByFlatId] = useState<
    Record<string, readonly FlatOpenDueDto[]>
  >({});
  const [openDuesLoadingFlatId, setOpenDuesLoadingFlatId] = useState<string | null>(null);
  const [openDuesError, setOpenDuesError] = useState<string | null>(null);
  const [lastSavedNotice, setLastSavedNotice] = useState<string | null>(null);

  const loadReferenceData = useCallback(async () => {
    setLoadState((prev) => ({
      ...prev,
      loading: prev.data === null,
      error: null,
    }));

    try {
      const refData = await repository.fetchReferenceData(profile.user_id);
      setLoadState({
        data: refData,
        loading: false,
        error: null,
      });
    } catch (error) {
      const message =
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : 'Unable to load categories and flats.';
      setLoadState((prev) => ({
        ...prev,
        loading: false,
        error: message,
      }));
    }
  }, [profile.user_id, repository]);

  useEffect(() => {
    void loadReferenceData();
  }, [loadReferenceData]);

  const handleRequestOpenDues = useCallback(
    (flatId: string) => {
      if (!isOnline) {
        return;
      }
      setOpenDuesLoadingFlatId(flatId);
      setOpenDuesError(null);

      void repository
        .fetchFlatOpenDues(flatId)
        .then((dues) => {
          setOpenDuesByFlatId((prev) => ({ ...prev, [flatId]: dues }));
        })
        .catch((error: unknown) => {
          const message =
            error instanceof Error && error.message.trim().length > 0
              ? error.message
              : 'Could not load open maintenance dues.';
          setOpenDuesError(message);
        })
        .finally(() => {
          setOpenDuesLoadingFlatId((prev) => (prev === flatId ? null : prev));
        });
    },
    [isOnline, repository],
  );

  const handleSubmit = useCallback(
    async (payload: TransactionEditorSubmitPayload) => {
      setLastSavedNotice(null);

      if (isOnline) {
        const result = onSubmitOnline
          ? await onSubmitOnline(payload)
          : await repository.createTransaction({
              clientRequestId: payload.clientRequestId,
              fields: payload.fields,
              allocations: payload.allocations,
            });

        setLastSavedNotice(
          result.is_duplicate
            ? 'Entry was already recorded (duplicate submission prevented).'
            : 'Transaction saved to society ledger.',
        );
        onTransactionSaved?.({
          mode: 'online',
          result,
          payload,
        });
        return;
      }

      const queued = await repository.queueOfflineManualEntry({
        userId: profile.user_id,
        clientRequestId: payload.clientRequestId,
        referenceDateIst: effectiveTodayIst,
        type: payload.fields.type,
        transferDirection: payload.fields.transfer_direction,
        paymentMode: payload.fields.payment_mode,
        amountPaise: payload.fields.amount_paise,
        categoryId: payload.fields.category_id,
        categorySlug: payload.categorySlug,
        description: payload.fields.description,
        transactionDate: payload.fields.transaction_date,
        flatId: payload.flatId,
        flatNumber: payload.flatNumber,
        spokenMonths: payload.selectedMonths,
        receiptStoragePath: payload.fields.receipt_storage_path,
        localReceiptUri: localReceiptUri ?? null,
      });

      setLastSavedNotice('Saved offline as a pending draft. It will sync when you are online.');
      onTransactionSaved?.({
        mode: 'offline_queued',
        queued,
        payload,
      });
    },
    [
      effectiveTodayIst,
      isOnline,
      localReceiptUri,
      onSubmitOnline,
      onTransactionSaved,
      profile.user_id,
      repository,
    ],
  );

  return (
    <ScrollView
      {...(testID !== undefined ? { testID } : {})}
      style={styles.screen}
      contentContainerStyle={styles.content}
    >
      <View style={styles.header}>
        <Text accessibilityRole="header" style={styles.screenTitle}>
          Record Transaction
        </Text>
        <Text style={styles.headerSubtitle}>Manual Entry</Text>
      </View>

      {!isOnline || loadState.data?.fromCache ? (
        <OfflineBanner
          cachedAtIso={loadState.data?.cachedAtIso ?? null}
          testID="manual-entry-offline-banner"
        />
      ) : null}

      {lastSavedNotice ? (
        <SeniorCard title="Saved" testID="manual-entry-saved-notice">
          <Text style={styles.noticeText}>{lastSavedNotice}</Text>
        </SeniorCard>
      ) : null}

      {loadState.loading ? (
        <View style={styles.loadingContainer}>
          <ActivityIndicator size="large" color={COLORS.primary} />
          <Text style={styles.loadingText}>Loading entry form…</Text>
        </View>
      ) : null}

      {!loadState.loading && loadState.error !== null && loadState.data === null ? (
        <EmptyState
          title="Could not open entry form"
          description={loadState.error}
          tone="error"
          retryLabel="Try Again"
          onRetry={() => {
            void loadReferenceData();
          }}
          testID="manual-entry-error-state"
        />
      ) : null}

      {loadState.data !== null ? (
        <TransactionEditorForm
          role={profile.role}
          todayIst={effectiveTodayIst}
          categories={loadState.data.categories}
          flats={loadState.data.flats}
          appSettings={loadState.data.appSettings}
          isOnline={isOnline}
          initialValues={initialValues}
          openDuesByFlatId={openDuesByFlatId}
          openDuesLoadingFlatId={openDuesLoadingFlatId}
          openDuesError={openDuesError}
          onRequestOpenDues={handleRequestOpenDues}
          onCheckNearDuplicate={(candidate) =>
            repository.checkNearDuplicate24h(profile.user_id, candidate)
          }
          onSubmit={handleSubmit}
          renderReceiptSection={renderReceiptSection}
          receiptStoragePath={receiptStoragePath}
          testID="manual-entry-form"
        />
      ) : null}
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
  header: {
    gap: SPACING.xs,
  },
  screenTitle: {
    fontSize: TYPOGRAPHY.inrCard,
    lineHeight: LINE_HEIGHTS.inrCard,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  headerSubtitle: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textSecondary,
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
  noticeText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    fontWeight: '600',
    color: COLORS.creditText,
  },
});
