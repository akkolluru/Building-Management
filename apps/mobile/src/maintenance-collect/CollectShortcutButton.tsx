import type { UserRole } from '@repo/shared';
import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { COLORS, LINE_HEIGHTS, SeniorButton, SPACING, TYPOGRAPHY } from '../ui/index.js';
import { type CollectShortcutRow, getCollectButtonState } from './collect-shortcut.js';

export const COLLECT_BUTTON_LABEL = 'Collect' as const;

export interface CollectShortcutButtonProps {
  role: UserRole;
  row: CollectShortcutRow;
  isOnline: boolean;
  onPress: () => void;
  loading?: boolean | undefined;
  flatNumber?: string | undefined;
  style?: StyleProp<ViewStyle> | undefined;
  testID?: string | undefined;
}

/**
 * Senior-friendly 1-tap "Collect" shortcut for Treasurer/Admin on Pending/Partial flats.
 * Renders nothing when the role or row status is ineligible, and shows a calm 1-line
 * offline cue when offline.
 */
export function CollectShortcutButton({
  role,
  row,
  isOnline,
  onPress,
  loading = false,
  flatNumber,
  style,
  testID,
}: CollectShortcutButtonProps) {
  const state = getCollectButtonState({ role, row, isOnline });
  if (!state.visible) {
    return null;
  }

  const accessibilityLabel =
    flatNumber && flatNumber.trim().length > 0
      ? `Collect maintenance for Flat ${flatNumber.trim()}`
      : 'Collect maintenance';

  return (
    <View
      style={[styles.container, style]}
      {...(testID !== undefined ? { testID } : {})}
    >
      <SeniorButton
        label={COLLECT_BUTTON_LABEL}
        variant="primary"
        disabled={state.disabled}
        loading={loading}
        onPress={onPress}
        accessibilityLabel={accessibilityLabel}
        {...(testID !== undefined ? { testID: `${testID}-button` } : {})}
      />
      {state.offlineCue !== null ? (
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={styles.offlineCue}
          {...(testID !== undefined ? { testID: `${testID}-offline-cue` } : {})}
        >
          {state.offlineCue}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: SPACING.xs,
  },
  offlineCue: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    fontWeight: '600',
    color: COLORS.offlineText,
  },
});
