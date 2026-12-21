import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { SeniorButton } from './SeniorButton.js';
import { COLORS, LINE_HEIGHTS, RADII, SPACING, TYPOGRAPHY } from './theme.js';

export type EmptyStateTone = 'neutral' | 'error';

export interface EmptyStateProps {
  title: string;
  description?: string | undefined;
  tone?: EmptyStateTone | undefined;
  retryLabel?: string | undefined;
  onRetry?: (() => void) | undefined;
  style?: StyleProp<ViewStyle> | undefined;
  testID?: string | undefined;
}

export function EmptyState({
  title,
  description,
  tone = 'neutral',
  retryLabel = 'Try Again',
  onRetry,
  style,
  testID,
}: EmptyStateProps) {
  return (
    <View
      {...(testID !== undefined ? { testID } : {})}
      style={[
        styles.container,
        tone === 'error' && styles.errorContainer,
        style,
      ]}
    >
      <Text style={[styles.title, tone === 'error' && styles.errorTitle]}>{title}</Text>
      {description !== undefined && description.length > 0 ? (
        <Text style={styles.description}>{description}</Text>
      ) : null}
      {onRetry !== undefined ? (
        <View style={styles.actionWrapper}>
          <SeniorButton label={retryLabel} onPress={onRetry} variant="primary" />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    backgroundColor: COLORS.surface,
    borderColor: COLORS.border,
    borderWidth: 1.5,
    borderRadius: RADII.lg,
    padding: SPACING.xxl,
    alignItems: 'center',
    gap: SPACING.md,
  },
  errorContainer: {
    backgroundColor: COLORS.dangerSurface,
    borderColor: COLORS.dangerBorder,
  },
  title: {
    fontSize: TYPOGRAPHY.title,
    lineHeight: LINE_HEIGHTS.title,
    fontWeight: '700',
    color: COLORS.textPrimary,
    textAlign: 'center',
  },
  errorTitle: {
    color: COLORS.dangerText,
  },
  description: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textSecondary,
    textAlign: 'center',
  },
  actionWrapper: {
    marginTop: SPACING.sm,
    width: '100%',
  },
});
