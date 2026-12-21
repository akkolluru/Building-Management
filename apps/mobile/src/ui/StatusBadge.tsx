import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import {
  LINE_HEIGHTS,
  RADII,
  SPACING,
  STATUS_BADGE_PALETTE,
  TYPOGRAPHY,
  type StatusBadgeKind,
} from './theme.js';

export interface StatusBadgeProps {
  status: StatusBadgeKind;
  label?: string | undefined;
  style?: StyleProp<ViewStyle> | undefined;
  testID?: string | undefined;
}

export function StatusBadge({ status, label, style, testID }: StatusBadgeProps) {
  const palette = STATUS_BADGE_PALETTE[status];
  const displayText = label ?? status;

  return (
    <View
      accessibilityRole="text"
      accessibilityLabel={`Status: ${displayText}`}
      {...(testID !== undefined ? { testID } : {})}
      style={[
        styles.badge,
        {
          backgroundColor: palette.backgroundColor,
          borderColor: palette.borderColor,
        },
        style,
      ]}
    >
      <Text style={[styles.label, { color: palette.textColor }]}>{displayText}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    alignSelf: 'flex-start',
    borderWidth: 1.5,
    borderRadius: RADII.pill,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.xs,
  },
  label: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    fontWeight: '700',
  },
});
