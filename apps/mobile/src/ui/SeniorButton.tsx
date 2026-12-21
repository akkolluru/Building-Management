import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import {
  COLORS,
  LINE_HEIGHTS,
  MIN_TOUCH_TARGET_DP,
  PRIMARY_CTA_HEIGHT_DP,
  RADII,
  SECONDARY_CTA_HEIGHT_DP,
  SPACING,
  TYPOGRAPHY,
} from './theme.js';

export type SeniorButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost';

export interface SeniorButtonProps {
  label: string;
  onPress: () => void;
  variant?: SeniorButtonVariant | undefined;
  disabled?: boolean | undefined;
  loading?: boolean | undefined;
  fullWidth?: boolean | undefined;
  accessibilityLabel?: string | undefined;
  style?: StyleProp<ViewStyle> | undefined;
  testID?: string | undefined;
}

export function resolveButtonMinHeight(variant: SeniorButtonVariant): number {
  const height =
    variant === 'primary' || variant === 'danger' ? PRIMARY_CTA_HEIGHT_DP : SECONDARY_CTA_HEIGHT_DP;
  return Math.max(height, MIN_TOUCH_TARGET_DP);
}

export function SeniorButton({
  label,
  onPress,
  variant = 'primary',
  disabled = false,
  loading = false,
  fullWidth = false,
  accessibilityLabel,
  style,
  testID,
}: SeniorButtonProps) {
  const isDisabled = disabled || loading;
  const minHeight = resolveButtonMinHeight(variant);
  const spinnerColor =
    variant === 'primary' || variant === 'danger' ? COLORS.textOnPrimary : COLORS.primary;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: isDisabled, busy: loading }}
      disabled={isDisabled}
      onPress={onPress}
      {...(testID !== undefined ? { testID } : {})}
      style={({ pressed }) => [
        styles.base,
        { minHeight },
        fullWidth ? styles.fullWidth : null,
        variant === 'primary' && styles.primary,
        variant === 'secondary' && styles.secondary,
        variant === 'danger' && styles.danger,
        variant === 'ghost' && styles.ghost,
        pressed && !isDisabled && variant === 'primary' && styles.primaryPressed,
        pressed && !isDisabled && variant === 'danger' && styles.dangerPressed,
        pressed &&
          !isDisabled &&
          (variant === 'secondary' || variant === 'ghost') &&
          styles.ghostPressed,
        isDisabled && styles.disabled,
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator size="small" color={spinnerColor} />
      ) : (
        <Text
          style={[
            styles.label,
            variant === 'primary' && styles.labelOnDark,
            variant === 'danger' && styles.labelOnDark,
            variant === 'secondary' && styles.labelSecondary,
            variant === 'ghost' && styles.labelGhost,
            isDisabled && styles.labelDisabled,
          ]}
        >
          {label}
        </Text>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: {
    minWidth: MIN_TOUCH_TARGET_DP,
    paddingHorizontal: SPACING.xl,
    paddingVertical: SPACING.md,
    borderRadius: RADII.md,
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
    borderWidth: 2,
    borderColor: 'transparent',
  },
  fullWidth: {
    width: '100%',
  },
  primary: {
    backgroundColor: COLORS.primary,
    borderColor: COLORS.primary,
  },
  primaryPressed: {
    backgroundColor: COLORS.primaryPressed,
    borderColor: COLORS.primaryPressed,
  },
  secondary: {
    backgroundColor: COLORS.secondaryBg,
    borderColor: COLORS.secondaryBorder,
  },
  danger: {
    backgroundColor: COLORS.danger,
    borderColor: COLORS.danger,
  },
  dangerPressed: {
    backgroundColor: COLORS.dangerPressed,
    borderColor: COLORS.dangerPressed,
  },
  ghost: {
    backgroundColor: 'transparent',
    borderColor: 'transparent',
  },
  ghostPressed: {
    backgroundColor: COLORS.ghostPressed,
  },
  disabled: {
    backgroundColor: COLORS.disabledBg,
    borderColor: COLORS.disabledBg,
  },
  label: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    fontWeight: '700',
    textAlign: 'center',
  },
  labelOnDark: {
    color: COLORS.textOnPrimary,
  },
  labelSecondary: {
    color: COLORS.secondaryText,
  },
  labelGhost: {
    color: COLORS.textPrimary,
  },
  labelDisabled: {
    color: COLORS.disabledText,
  },
});
