import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import type { AppUpdateInfo } from '../contracts/index.js';
import {
  COLORS,
  LINE_HEIGHTS,
  SENIOR_THEME,
  SeniorButton,
  SeniorCard,
  SPACING,
  TYPOGRAPHY,
} from '../ui/index.js';
import { openApkDownloadInBrowser, type LinkingImpl } from './update-checker.js';

export const UPDATE_DOWNLOAD_BUTTON_LABEL = 'Download Update in Browser' as const;
export const UPDATE_DISMISS_BUTTON_LABEL = 'Dismiss' as const;

export interface UpdateBannerProps {
  updateInfo: AppUpdateInfo | null | undefined;
  onDismiss?: (() => void) | undefined;
  linkingImpl?: LinkingImpl | undefined;
  style?: StyleProp<ViewStyle> | undefined;
  testID?: string | undefined;
}

/** Formats the Senior-friendly title for the update banner. */
export function formatUpdateBannerTitle(versionName: string): string {
  return `Update available: v${versionName}`;
}

/** Returns true only when update metadata explicitly indicates an available update. */
export function shouldRenderUpdateBanner(
  updateInfo: AppUpdateInfo | null | undefined,
): updateInfo is AppUpdateInfo {
  return updateInfo?.available === true;
}

export function UpdateBanner({
  updateInfo,
  onDismiss,
  linkingImpl,
  style,
  testID,
}: UpdateBannerProps) {
  if (!shouldRenderUpdateBanner(updateInfo)) {
    return null;
  }

  const trimmedNotes = updateInfo.releaseNotes.trim();

  const handleDownloadPress = () => {
    void openApkDownloadInBrowser(updateInfo.downloadUrl, linkingImpl).catch(() => undefined);
  };

  return (
    <SeniorCard
      tone="warning"
      title={formatUpdateBannerTitle(updateInfo.versionName)}
      {...(style !== undefined ? { style } : {})}
      {...(testID !== undefined ? { testID } : {})}
    >
      {trimmedNotes.length > 0 ? <Text style={styles.releaseNotes}>{trimmedNotes}</Text> : null}

      <View style={styles.actions}>
        <SeniorButton
          label={UPDATE_DOWNLOAD_BUTTON_LABEL}
          variant="primary"
          fullWidth
          onPress={handleDownloadPress}
          {...(testID !== undefined ? { testID: `${testID}-download` } : {})}
        />

        {onDismiss !== undefined ? (
          <SeniorButton
            label={UPDATE_DISMISS_BUTTON_LABEL}
            variant="secondary"
            fullWidth
            onPress={onDismiss}
            {...(testID !== undefined ? { testID: `${testID}-dismiss` } : {})}
          />
        ) : null}
      </View>
    </SeniorCard>
  );
}

const styles = StyleSheet.create({
  releaseNotes: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textPrimary,
  },
  actions: {
    gap: SPACING.sm,
    marginTop: SENIOR_THEME.spacing.xs,
  },
});
