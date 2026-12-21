import { ScrollView, StyleSheet, Text } from 'react-native';
import { COLORS, LINE_HEIGHTS, SeniorCard, SPACING, TYPOGRAPHY } from '../ui/index.js';

export interface TreasurerRecordPlaceholderScreenProps {
  testID?: string | undefined;
}

export function TreasurerRecordPlaceholderScreen({
  testID,
}: TreasurerRecordPlaceholderScreenProps) {
  return (
    <ScrollView
      {...(testID !== undefined ? { testID } : {})}
      style={styles.screen}
      contentContainerStyle={styles.content}
    >
      <Text accessibilityRole="header" style={styles.screenTitle}>
        Record Entry
      </Text>

      <SeniorCard
        title="Coming in Sprint 10"
        subtitle="Treasurer & Admin Capture"
        testID="treasurer-record-placeholder-card"
      >
        <Text style={styles.bodyText}>
          Manual and voice-assisted transaction recording with offline draft queuing will be
          available in Sprint 10.
        </Text>
        <Text style={styles.secondaryText}>
          In this release, you can review live balances, inspect the full transaction ledger, and
          check the 20-flat maintenance status offline or online.
        </Text>
      </SeniorCard>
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
  screenTitle: {
    fontSize: TYPOGRAPHY.inrCard,
    lineHeight: LINE_HEIGHTS.inrCard,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  bodyText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textPrimary,
  },
  secondaryText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    color: COLORS.textSecondary,
  },
});
