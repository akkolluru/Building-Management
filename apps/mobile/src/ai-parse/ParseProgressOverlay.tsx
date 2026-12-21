import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import {
  COLORS,
  LINE_HEIGHTS,
  SPACING,
  SeniorButton,
  SeniorCard,
  TYPOGRAPHY,
} from '../ui/index.js';
import {
  PARSE_PROGRESS_STEPS,
  getParseProgressLabel,
  type ParsePipelineErrorCode,
  type ParseProgressStep,
} from './parse-pipeline.js';

export type ParseOverlayStatus = 'in_progress' | 'parse_failed';

export interface ParseProgressOverlayProps {
  readonly status: ParseOverlayStatus;
  readonly currentStep?: ParseProgressStep | undefined;
  readonly showEscapeHatch?: boolean | undefined;
  readonly errorCode?: ParsePipelineErrorCode | null | undefined;
  readonly errorMessage?: string | null | undefined;
  readonly retryAfterSeconds?: number | null | undefined;
  readonly hasSavedAudio?: boolean | undefined;
  readonly onRetry: () => void;
  readonly onEnterManually: () => void;
  readonly testID?: string | undefined;
}

export interface ParseErrorBannerCopy {
  readonly title: string;
  readonly message: string;
  readonly reassurance: string;
}

/**
 * Formats calm, senior-friendly copy for AI parse error states while reassuring
 * the treasurer that their recorded audio or note is safely preserved on device.
 */
export function formatParseErrorBanner(params: {
  readonly errorCode?: ParsePipelineErrorCode | null | undefined;
  readonly errorMessage?: string | null | undefined;
  readonly retryAfterSeconds?: number | null | undefined;
  readonly hasSavedAudio?: boolean | undefined;
}): ParseErrorBannerCopy {
  const reassurance =
    params.hasSavedAudio !== false
      ? 'Your audio recording is safely saved on this device.'
      : 'Your draft note is safely saved on this device.';

  if (params.errorCode === 'RATE_LIMITED') {
    const waitHint =
      typeof params.retryAfterSeconds === 'number' && params.retryAfterSeconds > 0
        ? ` Please wait about ${params.retryAfterSeconds} seconds before trying again.`
        : ' Please wait a moment before trying again.';
    return {
      title: 'Please wait a moment',
      message: `Too many requests right now.${waitHint}`,
      reassurance,
    };
  }

  if (params.errorCode === 'TIMEOUT') {
    return {
      title: 'Taking longer than expected',
      message:
        'The connection timed out while understanding your note. You can try again or enter the details manually.',
      reassurance,
    };
  }

  if (params.errorCode === 'NETWORK_ERROR') {
    return {
      title: 'Unable to reach the server',
      message:
        'Please check your internet connection and try again, or enter the details manually.',
      reassurance,
    };
  }

  const trimmed = params.errorMessage?.trim() ?? '';
  return {
    title: 'Could not understand the note yet',
    message:
      trimmed.length > 0
        ? trimmed
        : 'Something went wrong while preparing your preview. You can try again or enter the details manually.',
    reassurance,
  };
}

export function ParseProgressOverlay({
  status,
  currentStep = 'parsing',
  showEscapeHatch = false,
  errorCode = null,
  errorMessage = null,
  retryAfterSeconds = null,
  hasSavedAudio = true,
  onRetry,
  onEnterManually,
  testID = 'parse-progress-overlay',
}: ParseProgressOverlayProps) {
  if (status === 'parse_failed') {
    const copy = formatParseErrorBanner({
      errorCode,
      errorMessage,
      retryAfterSeconds,
      hasSavedAudio,
    });

    return (
      <View style={styles.container} testID={testID}>
        <SeniorCard
          title={copy.title}
          tone={errorCode === 'RATE_LIMITED' || errorCode === 'TIMEOUT' ? 'warning' : 'danger'}
          testID="parse-error-card"
        >
          <Text style={styles.bodyText} testID="parse-error-message">
            {copy.message}
          </Text>
          <Text style={styles.reassuranceText} testID="parse-audio-reassurance">
            {copy.reassurance}
          </Text>
          <View style={styles.actions}>
            <SeniorButton
              label="Try Again"
              variant="primary"
              fullWidth
              onPress={onRetry}
              testID="parse-retry-button"
            />
            <SeniorButton
              label="Enter Manually"
              variant="secondary"
              fullWidth
              onPress={onEnterManually}
              testID="parse-enter-manually-button"
            />
          </View>
        </SeniorCard>
      </View>
    );
  }

  const activeStepIndex = PARSE_PROGRESS_STEPS.indexOf(currentStep);
  const currentLabel = getParseProgressLabel(currentStep);

  return (
    <View style={styles.container} testID={testID}>
      <SeniorCard title={currentLabel} testID="parse-progress-card">
        <View style={styles.spinnerRow}>
          <ActivityIndicator size="large" color={COLORS.primary} testID="parse-progress-spinner" />
          <Text style={styles.bodyText} testID="parse-progress-label">
            {currentLabel}
          </Text>
        </View>

        <View style={styles.stepsList} testID="parse-progress-steps">
          {PARSE_PROGRESS_STEPS.map((step, index) => {
            const isActive = step === currentStep;
            const isComplete = activeStepIndex > index;
            return (
              <Text
                key={step}
                style={[
                  styles.stepText,
                  isActive && styles.stepTextActive,
                  isComplete && styles.stepTextComplete,
                ]}
                testID={`parse-step-${step}`}
              >
                {isComplete ? '✓ ' : isActive ? '• ' : '○ '}
                {getParseProgressLabel(step)}
              </Text>
            );
          })}
        </View>

        {showEscapeHatch ? (
          <View style={styles.escapeHatchContainer} testID="parse-escape-hatch-container">
            <SeniorButton
              label="Taking too long? Enter Manually"
              variant="secondary"
              fullWidth
              onPress={onEnterManually}
              testID="parse-escape-hatch-button"
            />
          </View>
        ) : null}
      </SeniorCard>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    padding: SPACING.lg,
    backgroundColor: COLORS.background,
  },
  spinnerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.md,
  },
  bodyText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textPrimary,
    flexShrink: 1,
  },
  reassuranceText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    color: COLORS.textSecondary,
    fontWeight: '600',
  },
  stepsList: {
    gap: SPACING.sm,
    paddingTop: SPACING.xs,
  },
  stepText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    color: COLORS.textSecondary,
  },
  stepTextActive: {
    color: COLORS.textPrimary,
    fontWeight: '700',
  },
  stepTextComplete: {
    color: COLORS.creditText,
    fontWeight: '600',
  },
  escapeHatchContainer: {
    paddingTop: SPACING.sm,
  },
  actions: {
    gap: SPACING.md,
    paddingTop: SPACING.sm,
  },
});
