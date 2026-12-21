import { Pressable, StyleSheet, Text, type StyleProp, type ViewStyle } from 'react-native';
import type { PendingDraftRecord } from '../contracts/index.js';
import {
  COLORS,
  LINE_HEIGHTS,
  MIN_TOUCH_TARGET_DP,
  RADII,
  SECONDARY_CTA_HEIGHT_DP,
  SPACING,
  TYPOGRAPHY,
} from '../ui/index.js';

/**
 * Counts all non-`confirmed` drafts waiting in the offline queue.
 */
export function countPendingDrafts(drafts: readonly Pick<PendingDraftRecord, 'status'>[]): number {
  let count = 0;
  for (const draft of drafts) {
    if (draft.status !== 'confirmed') {
      count += 1;
    }
  }
  return count;
}

/**
 * Formats the senior-friendly badge label (e.g. `"1 Pending Draft"`, `"3 Pending Drafts"`).
 */
export function formatPendingDraftsBadgeLabel(pendingCount: number): string {
  if (pendingCount === 1) {
    return '1 Pending Draft';
  }
  return `${pendingCount} Pending Drafts`;
}

export interface PendingDraftsBadgeProps {
  pendingCount: number;
  onPress: () => void;
  disabled?: boolean | undefined;
  style?: StyleProp<ViewStyle> | undefined;
  testID?: string | undefined;
}

/**
 * Senior-friendly Home badge / banner button showing the number of pending (non-confirmed)
 * offline drafts. Hidden when `pendingCount <= 0` and enforces a `>= 48dp` touch target.
 */
export function PendingDraftsBadge({
  pendingCount,
  onPress,
  disabled = false,
  style,
  testID = 'pending-drafts-badge',
}: PendingDraftsBadgeProps) {
  if (pendingCount <= 0) {
    return null;
  }

  const label = formatPendingDraftsBadgeLabel(pendingCount);
  const minHeight = Math.max(SECONDARY_CTA_HEIGHT_DP, MIN_TOUCH_TARGET_DP);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${label}. Tap to review or sync pending drafts.`}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      testID={testID}
      style={({ pressed }) => [
        styles.badge,
        { minHeight },
        pressed && !disabled && styles.badgePressed,
        disabled && styles.badgeDisabled,
        style,
      ]}
    >
      <Text style={styles.label}>{label}</Text>
      <Text style={styles.ctaHint}>Open Queue</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  badge: {
    minWidth: MIN_TOUCH_TARGET_DP,
    backgroundColor: COLORS.warningSurface,
    borderColor: COLORS.warningBorder,
    borderWidth: 2,
    borderRadius: RADII.md,
    paddingHorizontal: SPACING.lg,
    paddingVertical: SPACING.md,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: SPACING.md,
  },
  badgePressed: {
    backgroundColor: '#FEF3C7',
  },
  badgeDisabled: {
    opacity: 0.6,
  },
  label: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    fontWeight: '700',
    color: COLORS.warningText,
    flexShrink: 1,
  },
  ctaHint: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    fontWeight: '700',
    color: COLORS.primary,
  },
});
