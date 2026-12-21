import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { CachedUserProfile } from '../contracts/index.js';
import {
  buildNegativeBalanceWarnings,
  formatIstDateLabel,
  type LiveBalancesDto,
  type MobileReadRepository,
} from '../data/index.js';
import {
  COLORS,
  EmptyState,
  InrAmountText,
  LINE_HEIGHTS,
  OfflineBanner,
  SeniorButton,
  SeniorCard,
  SPACING,
  TYPOGRAPHY,
} from '../ui/index.js';

export interface BalancesScreenProps {
  repository: MobileReadRepository;
  profile: CachedUserProfile;
  onSignOut: () => void | Promise<void>;
  testID?: string | undefined;
}

interface BalancesState {
  data: LiveBalancesDto | null;
  fromCache: boolean;
  cachedAtIso: string | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
}

export function BalancesScreen({ repository, profile, onSignOut, testID }: BalancesScreenProps) {
  const [state, setState] = useState<BalancesState>({
    data: null,
    fromCache: false,
    cachedAtIso: null,
    loading: true,
    refreshing: false,
    error: null,
  });

  const loadBalances = useCallback(
    async (isRefresh: boolean) => {
      setState((prev) => ({
        ...prev,
        loading: !isRefresh && prev.data === null,
        refreshing: isRefresh,
        error: null,
      }));

      try {
        const result = await repository.fetchLiveBalances(profile.user_id);
        setState({
          data: result.data,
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
            : 'Unable to load society balances.';
        setState((prev) => ({
          ...prev,
          loading: false,
          refreshing: false,
          error: message,
        }));
      }
    },
    [profile.user_id, repository],
  );

  useEffect(() => {
    void loadBalances(false);
  }, [loadBalances]);

  const warnings = state.data ? buildNegativeBalanceWarnings(state.data) : [];

  return (
    <ScrollView
      {...(testID !== undefined ? { testID } : {})}
      style={styles.screen}
      contentContainerStyle={styles.content}
    >
      <View style={styles.header}>
        <View style={styles.headerText}>
          <Text accessibilityRole="header" style={styles.screenTitle}>
            Balances
          </Text>
          <Text style={styles.headerSubtitle}>{profile.full_name}</Text>
        </View>
        <SeniorButton
          label="Sign Out"
          variant="secondary"
          onPress={() => {
            void Promise.resolve(onSignOut()).catch(() => undefined);
          }}
          accessibilityLabel="Sign out of account"
          testID="balances-sign-out-button"
        />
      </View>

      {state.fromCache ? (
        <OfflineBanner cachedAtIso={state.cachedAtIso} testID="balances-offline-banner" />
      ) : null}

      {state.loading ? (
        <View style={styles.loadingContainer}>
          <ActivityIndicator size="large" color={COLORS.primary} />
          <Text style={styles.loadingText}>Loading live balances…</Text>
        </View>
      ) : null}

      {!state.loading && state.error !== null && state.data === null ? (
        <EmptyState
          title="Could not load balances"
          description={state.error}
          tone="error"
          retryLabel="Try Again"
          onRetry={() => {
            void loadBalances(false);
          }}
          testID="balances-error-state"
        />
      ) : null}

      {state.data !== null ? (
        <>
          {warnings.map((warning) => (
            <SeniorCard
              key={warning.bucket}
              title="Balance Check Needed"
              tone="warning"
              testID={`balances-warning-${warning.bucket}`}
            >
              <Text style={styles.warningText}>{warning.message}</Text>
            </SeniorCard>
          ))}

          <SeniorCard
            title="Total Balance"
            subtitle={`As of ${formatIstDateLabel(state.data.as_of_date)}`}
            testID="balances-total-card"
          >
            <InrAmountText paise={state.data.total_paise} size="hero" />
          </SeniorCard>

          <SeniorCard title="Cash in Hand" testID="balances-cash-card">
            <InrAmountText paise={state.data.cash_paise} size="card" />
          </SeniorCard>

          <SeniorCard title="Bank / UPI" testID="balances-bank-card">
            <InrAmountText paise={state.data.bank_paise} size="card" />
          </SeniorCard>

          {state.error !== null ? <Text style={styles.inlineErrorText}>{state.error}</Text> : null}

          <SeniorButton
            label="Refresh Balances"
            variant="primary"
            fullWidth
            loading={state.refreshing}
            onPress={() => {
              void loadBalances(true);
            }}
            testID="balances-refresh-button"
          />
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
  headerText: {
    flex: 1,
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
  warningText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.warningText,
    fontWeight: '600',
  },
  inlineErrorText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    color: COLORS.dangerText,
    fontWeight: '600',
  },
});
