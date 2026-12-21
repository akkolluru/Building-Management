import { compareYm, getCurrentIstMonth } from '@repo/shared';
import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { CachedUserProfile } from '../contracts/index.js';
import {
  clampBillingMonth,
  type FlatMaintenanceGridDto,
  type FlatMaintenanceGridRowDto,
  formatCollectionRate,
  formatYearMonthLabel,
  getFlatDisplayBadges,
  getMaintenanceMonthBounds,
  type MaintenanceMonthBounds,
  type MobileReadRepository,
  stepBillingMonth,
} from '../data/index.js';
import { CollectShortcutButton } from '../maintenance-collect/index.js';
import {
  COLORS,
  EmptyState,
  InrAmountText,
  LINE_HEIGHTS,
  OfflineBanner,
  RADII,
  SeniorButton,
  SeniorCard,
  SPACING,
  StatusBadge,
  TYPOGRAPHY,
} from '../ui/index.js';

export interface MaintenanceScreenProps {
  repository: MobileReadRepository;
  profile: CachedUserProfile;
  currentIstMonth?: string | undefined;
  isOnline?: boolean | undefined;
  onCollectFlat?:
    | ((row: FlatMaintenanceGridRowDto, selectedMonth: string) => void | Promise<void>)
    | undefined;
  collectingFlatId?: string | null | undefined;
  testID?: string | undefined;
}

interface MaintenanceState {
  bounds: MaintenanceMonthBounds;
  selectedMonth: string;
  grid: FlatMaintenanceGridDto | null;
  fromCache: boolean;
  cachedAtIso: string | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
}

export function MaintenanceScreen({
  repository,
  profile,
  currentIstMonth,
  isOnline,
  onCollectFlat,
  collectingFlatId = null,
  testID,
}: MaintenanceScreenProps) {
  const effectiveCurrentMonth = currentIstMonth ?? getCurrentIstMonth();
  const initialBounds = getMaintenanceMonthBounds(effectiveCurrentMonth, effectiveCurrentMonth);

  const [state, setState] = useState<MaintenanceState>({
    bounds: initialBounds,
    selectedMonth: effectiveCurrentMonth,
    grid: null,
    fromCache: false,
    cachedAtIso: null,
    loading: true,
    refreshing: false,
    error: null,
  });

  const loadMonthGrid = useCallback(
    async (monthToLoad: string, boundsToUse: MaintenanceMonthBounds, isRefresh: boolean) => {
      const clampedMonth = clampBillingMonth(
        monthToLoad,
        boundsToUse.minMonth,
        boundsToUse.maxMonth,
      );

      setState((prev) => ({
        ...prev,
        bounds: boundsToUse,
        selectedMonth: clampedMonth,
        loading: !isRefresh && prev.grid === null,
        refreshing: isRefresh,
        error: null,
      }));

      try {
        const result = await repository.fetchMaintenanceGrid(profile.user_id, clampedMonth);
        setState({
          bounds: boundsToUse,
          selectedMonth: clampedMonth,
          grid: result.data,
          fromCache: result.fromCache,
          cachedAtIso: result.cachedAtIso,
          loading: false,
          refreshing: false,
          error: null,
        });
      } catch (err) {
        const message =
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : 'Unable to load maintenance grid.';
        setState((prev) => ({
          ...prev,
          bounds: boundsToUse,
          selectedMonth: clampedMonth,
          loading: false,
          refreshing: false,
          error: message,
        }));
      }
    },
    [profile.user_id, repository],
  );

  useEffect(() => {
    let active = true;

    async function bootstrap() {
      let billingStartMonth = effectiveCurrentMonth;
      try {
        const settingsResult = await repository.fetchBillingStartMonth(profile.user_id);
        billingStartMonth = settingsResult.data;
      } catch {
        // Keep default effectiveCurrentMonth when offline with no cached app_settings.
      }

      if (!active) {
        return;
      }

      const nextBounds = getMaintenanceMonthBounds(billingStartMonth, effectiveCurrentMonth);
      const initialMonth = clampBillingMonth(
        effectiveCurrentMonth,
        nextBounds.minMonth,
        nextBounds.maxMonth,
      );
      await loadMonthGrid(initialMonth, nextBounds, false);
    }

    void bootstrap();

    return () => {
      active = false;
    };
  }, [effectiveCurrentMonth, loadMonthGrid, profile.user_id, repository]);

  const canGoPrevious = compareYm(state.selectedMonth, state.bounds.minMonth) > 0;
  const canGoNext = compareYm(state.selectedMonth, state.bounds.maxMonth) < 0;

  const handleStepMonth = (delta: -1 | 1) => {
    const nextMonth = stepBillingMonth(
      state.selectedMonth,
      delta,
      state.bounds.minMonth,
      state.bounds.maxMonth,
    );
    if (nextMonth === state.selectedMonth) {
      return;
    }
    void loadMonthGrid(nextMonth, state.bounds, true);
  };

  return (
    <ScrollView
      {...(testID !== undefined ? { testID } : {})}
      style={styles.screen}
      contentContainerStyle={styles.content}
    >
      <View style={styles.header}>
        <Text accessibilityRole="header" style={styles.screenTitle}>
          Flat Maintenance
        </Text>
        <SeniorButton
          label="Refresh"
          variant="secondary"
          loading={state.refreshing}
          onPress={() => {
            void loadMonthGrid(state.selectedMonth, state.bounds, true);
          }}
          testID="maintenance-refresh-button"
        />
      </View>

      {state.fromCache ? (
        <OfflineBanner cachedAtIso={state.cachedAtIso} testID="maintenance-offline-banner" />
      ) : null}

      <View style={styles.monthPicker} testID="maintenance-month-picker">
        <SeniorButton
          label="Previous"
          variant="secondary"
          disabled={!canGoPrevious || state.refreshing}
          onPress={() => handleStepMonth(-1)}
          accessibilityLabel="Previous billing month"
          testID="maintenance-prev-month-button"
        />
        <Text style={styles.monthLabel} testID="maintenance-month-label">
          {formatYearMonthLabel(state.selectedMonth)}
        </Text>
        <SeniorButton
          label="Next"
          variant="secondary"
          disabled={!canGoNext || state.refreshing}
          onPress={() => handleStepMonth(1)}
          accessibilityLabel="Next billing month"
          testID="maintenance-next-month-button"
        />
      </View>

      {state.loading ? (
        <View style={styles.loadingContainer}>
          <ActivityIndicator size="large" color={COLORS.primary} />
          <Text style={styles.loadingText}>Loading flat maintenance…</Text>
        </View>
      ) : null}

      {!state.loading && state.error !== null && state.grid === null ? (
        <EmptyState
          title="Could not load maintenance grid"
          description={state.error}
          tone="error"
          retryLabel="Try Again"
          onRetry={() => {
            void loadMonthGrid(state.selectedMonth, state.bounds, false);
          }}
          testID="maintenance-error-state"
        />
      ) : null}

      {state.grid !== null ? (
        <>
          <SeniorCard
            title={`Summary · ${formatYearMonthLabel(state.grid.billing_month)}`}
            testID="maintenance-summary-card"
          >
            <View style={styles.summaryGrid}>
              <View style={styles.summaryCell}>
                <Text style={styles.summaryLabel}>Collected</Text>
                <InrAmountText paise={state.grid.total_collected_paise} size="row" tone="credit" />
              </View>
              <View style={styles.summaryCell}>
                <Text style={styles.summaryLabel}>Due</Text>
                <InrAmountText paise={state.grid.total_due_paise} size="row" />
              </View>
              <View style={styles.summaryCell}>
                <Text style={styles.summaryLabel}>Pending</Text>
                <InrAmountText
                  paise={state.grid.total_pending_dues_paise}
                  size="row"
                  tone={state.grid.total_pending_dues_paise > 0 ? 'debit' : 'neutral'}
                />
              </View>
              <View style={styles.summaryCell}>
                <Text style={styles.summaryLabel}>Collection Rate</Text>
                <Text style={styles.collectionRateText} testID="maintenance-collection-rate">
                  {formatCollectionRate(
                    state.grid.collection_rate_percent,
                    state.grid.total_due_paise,
                  )}
                </Text>
              </View>
            </View>
          </SeniorCard>

          {state.error !== null ? <Text style={styles.inlineErrorText}>{state.error}</Text> : null}

          <View style={styles.flatList}>
            {state.grid.rows.map((row) => {
              const badges = getFlatDisplayBadges(row);
              const isOwnFlat = profile.flat_id !== null && row.flat_id === profile.flat_id;

              return (
                <View
                  key={row.flat_id}
                  style={[styles.flatCard, isOwnFlat && styles.ownFlatCard]}
                  testID={`maintenance-flat-${row.flat_number}`}
                >
                  <View style={styles.flatHeader}>
                    <View style={styles.flatTitleBlock}>
                      <Text style={styles.flatNumber}>
                        Flat {row.flat_number}
                        {isOwnFlat ? ' (Your Flat)' : ''}
                      </Text>
                      <Text style={styles.residentName}>{row.resident_name_snapshot}</Text>
                    </View>
                    <View style={styles.badgeRow}>
                      {badges.map((badge) => (
                        <StatusBadge key={badge} status={badge} />
                      ))}
                    </View>
                  </View>

                  <View style={styles.flatAmountsRow}>
                    <View style={styles.flatAmountCell}>
                      <Text style={styles.flatAmountLabel}>Due</Text>
                      <InrAmountText paise={row.due_paise} size="row" />
                    </View>
                    <View style={styles.flatAmountCell}>
                      <Text style={styles.flatAmountLabel}>Paid</Text>
                      <InrAmountText
                        paise={row.net_paid_paise}
                        size="row"
                        tone={row.net_paid_paise > 0 ? 'credit' : 'neutral'}
                      />
                    </View>
                  </View>

                  {row.cumulative_arrears_paise > 0 ? (
                    <View style={styles.arrearsBanner}>
                      <Text style={styles.arrearsLabel}>Cumulative Arrears:</Text>
                      <InrAmountText paise={row.cumulative_arrears_paise} size="row" tone="debit" />
                    </View>
                  ) : null}

                  {onCollectFlat !== undefined ? (
                    <CollectShortcutButton
                      role={profile.role}
                      row={row}
                      isOnline={isOnline ?? !state.fromCache}
                      loading={collectingFlatId === row.flat_id}
                      onPress={() => {
                        void onCollectFlat(row, state.selectedMonth);
                      }}
                      testID={`maintenance-collect-${row.flat_number}`}
                    />
                  ) : null}
                </View>
              );
            })}
          </View>
        </>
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
  monthPicker: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: SPACING.sm,
    backgroundColor: COLORS.surface,
    borderColor: COLORS.border,
    borderWidth: 1.5,
    borderRadius: RADII.lg,
    padding: SPACING.sm,
  },
  monthLabel: {
    flex: 1,
    fontSize: TYPOGRAPHY.title,
    lineHeight: LINE_HEIGHTS.title,
    fontWeight: '700',
    color: COLORS.textPrimary,
    textAlign: 'center',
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
  summaryGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: SPACING.md,
  },
  summaryCell: {
    minWidth: '45%',
    flex: 1,
    gap: SPACING.xs,
  },
  summaryLabel: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    color: COLORS.textSecondary,
    fontWeight: '600',
  },
  collectionRateText: {
    fontSize: TYPOGRAPHY.inrRow,
    lineHeight: LINE_HEIGHTS.inrRow,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  flatList: {
    gap: SPACING.md,
  },
  flatCard: {
    backgroundColor: COLORS.surface,
    borderColor: COLORS.border,
    borderWidth: 1.5,
    borderRadius: RADII.lg,
    padding: SPACING.lg,
    gap: SPACING.md,
  },
  ownFlatCard: {
    borderColor: COLORS.primary,
    borderWidth: 2,
  },
  flatHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: SPACING.md,
  },
  flatTitleBlock: {
    flex: 1,
    gap: SPACING.xs,
  },
  flatNumber: {
    fontSize: TYPOGRAPHY.bodyLarge,
    lineHeight: LINE_HEIGHTS.bodyLarge,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  residentName: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textSecondary,
  },
  badgeRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    gap: SPACING.xs,
  },
  flatAmountsRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: SPACING.md,
  },
  flatAmountCell: {
    flex: 1,
    gap: SPACING.xs,
  },
  flatAmountLabel: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    color: COLORS.textSecondary,
    fontWeight: '600',
  },
  arrearsBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: COLORS.dangerSurface,
    borderColor: COLORS.dangerBorder,
    borderWidth: 1,
    borderRadius: RADII.md,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
    gap: SPACING.sm,
  },
  arrearsLabel: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    fontWeight: '700',
    color: COLORS.dangerText,
  },
  inlineErrorText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    color: COLORS.dangerText,
    fontWeight: '600',
  },
});
