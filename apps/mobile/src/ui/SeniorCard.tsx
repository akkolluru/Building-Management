import type { ReactNode } from 'react';
import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { COLORS, LINE_HEIGHTS, RADII, SPACING, TYPOGRAPHY } from './theme.js';

export type SeniorCardTone = 'default' | 'warning' | 'danger';

export interface SeniorCardProps {
  title?: string | undefined;
  subtitle?: string | undefined;
  tone?: SeniorCardTone | undefined;
  children: ReactNode;
  style?: StyleProp<ViewStyle> | undefined;
  testID?: string | undefined;
}

export function SeniorCard({
  title,
  subtitle,
  tone = 'default',
  children,
  style,
  testID,
}: SeniorCardProps) {
  return (
    <View
      {...(testID !== undefined ? { testID } : {})}
      style={[
        styles.card,
        tone === 'warning' && styles.warningCard,
        tone === 'danger' && styles.dangerCard,
        style,
      ]}
    >
      {title !== undefined && title.length > 0 ? (
        <View style={styles.header}>
          <Text
            style={[
              styles.title,
              tone === 'warning' && styles.warningTitle,
              tone === 'danger' && styles.dangerTitle,
            ]}
          >
            {title}
          </Text>
          {subtitle !== undefined && subtitle.length > 0 ? (
            <Text style={styles.subtitle}>{subtitle}</Text>
          ) : null}
        </View>
      ) : null}
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: COLORS.surface,
    borderColor: COLORS.border,
    borderWidth: 1.5,
    borderRadius: RADII.lg,
    padding: SPACING.lg,
    gap: SPACING.md,
  },
  warningCard: {
    backgroundColor: COLORS.warningSurface,
    borderColor: COLORS.warningBorder,
  },
  dangerCard: {
    backgroundColor: COLORS.dangerSurface,
    borderColor: COLORS.dangerBorder,
  },
  header: {
    gap: SPACING.xs,
  },
  title: {
    fontSize: TYPOGRAPHY.title,
    lineHeight: LINE_HEIGHTS.title,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  warningTitle: {
    color: COLORS.warningText,
  },
  dangerTitle: {
    color: COLORS.dangerText,
  },
  subtitle: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    color: COLORS.textSecondary,
  },
});
