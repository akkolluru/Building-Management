import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { COLORS, LINE_HEIGHTS, RADII, SPACING, TYPOGRAPHY } from './theme.js';

export interface OfflineBannerProps {
  cachedAtIso?: string | null | undefined;
  style?: StyleProp<ViewStyle> | undefined;
  testID?: string | undefined;
}

const IST_TIME_FORMATTER = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/**
 * Formats the calm offline banner message.
 * Returns "Offline — showing data from HH:MM" (IST) when a valid ISO timestamp is given,
 * or "Offline mode" otherwise.
 */
export function formatOfflineBannerMessage(cachedAtIso?: string | null): string {
  if (!cachedAtIso || cachedAtIso.trim().length === 0) {
    return 'Offline mode';
  }
  const parsed = new Date(cachedAtIso);
  if (Number.isNaN(parsed.getTime())) {
    return 'Offline mode';
  }
  const hhmm = IST_TIME_FORMATTER.format(parsed);
  return `Offline — showing data from ${hhmm}`;
}

export function OfflineBanner({ cachedAtIso, style, testID }: OfflineBannerProps) {
  const message = formatOfflineBannerMessage(cachedAtIso);

  return (
    <View
      accessibilityRole="alert"
      {...(testID !== undefined ? { testID } : {})}
      style={[styles.banner, style]}
    >
      <Text style={styles.text}>{message}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    backgroundColor: COLORS.offlineSurface,
    borderColor: COLORS.offlineBorder,
    borderWidth: 1.5,
    borderRadius: RADII.md,
    paddingHorizontal: SPACING.lg,
    paddingVertical: SPACING.md,
  },
  text: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    fontWeight: '700',
    color: COLORS.offlineText,
  },
});
