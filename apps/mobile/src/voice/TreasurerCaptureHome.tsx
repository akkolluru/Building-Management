import { MAX_TEXT_INPUT_CHARS } from '@repo/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { PendingDraftRecord } from '../contracts/index.js';
import type { DocumentFileStore } from '../storage/file-store.js';
import type { PendingDraftsRepository } from '../storage/repositories.js';
import {
  COLORS,
  LINE_HEIGHTS,
  MIN_TOUCH_TARGET_DP,
  OfflineBanner,
  PRIMARY_CTA_HEIGHT_DP,
  RADII,
  SPACING,
  SeniorButton,
  SeniorCard,
  StatusBadge,
  TYPOGRAPHY,
} from '../ui/index.js';
import {
  VoiceRecordingController,
  formatRecordingDuration,
  type AudioRecorderPort,
  type VoiceRecorderState,
  type VoiceRecordingSnapshot,
  type VoiceStopResult,
} from './audio-recorder.js';
import {
  captureTextDraft,
  captureVoiceDraft,
  type AudioFileCopierPort,
  type UuidGenerator,
} from './draft-capture.js';

export interface TreasurerCaptureHomeProps {
  readonly userId: string;
  readonly repository: PendingDraftsRepository;
  readonly fileStore: DocumentFileStore;
  readonly audioCopier: AudioFileCopierPort;
  readonly recorderPort: AudioRecorderPort;
  readonly isOnline: boolean;
  readonly pendingDraftsCount?: number | undefined;
  readonly onVoiceDraftCaptured: (draft: PendingDraftRecord) => void;
  readonly onTextDraftCaptured: (draft: PendingDraftRecord) => void;
  readonly onOpenManualForm: () => void;
  readonly onOpenPendingDrafts?: (() => void) | undefined;
  readonly onAutoStopFeedback?: (() => void | Promise<void>) | undefined;
  readonly referenceDateIst?: string | undefined;
  readonly generateUuid?: UuidGenerator | undefined;
  readonly testID?: string | undefined;
}

export interface TreasurerCaptureHomeViewProps {
  readonly recordingSnapshot: VoiceRecordingSnapshot;
  readonly textInput: string;
  readonly isOnline: boolean;
  readonly isSavingVoice?: boolean | undefined;
  readonly isSavingText?: boolean | undefined;
  readonly pendingDraftsCount?: number | undefined;
  readonly voiceErrorMessage?: string | null | undefined;
  readonly textErrorMessage?: string | null | undefined;
  readonly statusMessage?: string | null | undefined;
  readonly onToggleRecording: () => void;
  readonly onCancelRecording: () => void;
  readonly onChangeText: (value: string) => void;
  readonly onSubmitText: () => void;
  readonly onOpenManualForm: () => void;
  readonly onOpenPendingDrafts?: (() => void) | undefined;
  readonly testID?: string | undefined;
}

const MIN_BAR_HEIGHT_DP = 6;
const MAX_BAR_HEIGHT_DP = 42;
const MIC_BUTTON_MIN_SIZE_DP = 128;

export function resolveMicButtonLabel(state: VoiceRecorderState, isSavingVoice = false): string {
  if (isSavingVoice || state === 'stopping') {
    return 'Saving Recording…';
  }
  if (state === 'starting') {
    return 'Starting Microphone…';
  }
  if (state === 'recording') {
    return 'Tap to Stop & Save';
  }
  return 'Tap to Record Voice Note';
}

export function resolveTextSubmitLabel(isOnline: boolean): string {
  return isOnline ? 'Parse Note' : 'Save Offline Draft';
}

export function formatTextCharacterCounter(text: string): string {
  return `${String(text.length)} / ${String(MAX_TEXT_INPUT_CHARS)} characters`;
}

export function resolveAudioBarHeight(normalizedLevel: number): number {
  const clamped = Number.isFinite(normalizedLevel) ? Math.max(0, Math.min(1, normalizedLevel)) : 0;
  return Math.round(MIN_BAR_HEIGHT_DP + clamped * (MAX_BAR_HEIGHT_DP - MIN_BAR_HEIGHT_DP));
}

export interface PersistVoiceStopParams {
  readonly result: VoiceStopResult;
  readonly userId: string;
  readonly repository: PendingDraftsRepository;
  readonly fileStore: DocumentFileStore;
  readonly audioCopier: AudioFileCopierPort;
  readonly referenceDateIst?: string | undefined;
  readonly generateUuid?: UuidGenerator | undefined;
}

export type PersistVoiceStopOutcome =
  | { readonly kind: 'saved'; readonly draft: PendingDraftRecord; readonly statusMessage: string }
  | { readonly kind: 'discarded'; readonly statusMessage: string }
  | { readonly kind: 'error'; readonly errorMessage: string }
  | { readonly kind: 'noop' };

/**
 * Shared finalization handler used across Tap-to-Stop, 60s auto-stop, and AppState interruptions.
 */
export async function persistVoiceStopResult(
  params: PersistVoiceStopParams,
): Promise<PersistVoiceStopOutcome> {
  const { result } = params;
  if (result.status === 'noop') {
    return { kind: 'noop' };
  }
  if (result.status === 'discarded_too_short') {
    return {
      kind: 'discarded',
      statusMessage: 'Recording was under 1 second and was discarded. Tap once to record.',
    };
  }
  if (result.status === 'rejected_too_large' || result.status === 'error') {
    return {
      kind: 'error',
      errorMessage: result.errorMessage,
    };
  }

  try {
    const draft = await captureVoiceDraft({
      userId: params.userId,
      sourceAudioUri: result.uri,
      sizeBytes: result.sizeBytes,
      repository: params.repository,
      fileStore: params.fileStore,
      audioCopier: params.audioCopier,
      referenceDateIst: params.referenceDateIst,
      generateUuid: params.generateUuid,
    });
    return {
      kind: 'saved',
      draft,
      statusMessage: result.autoStopped
        ? 'Reached 1 minute limit — voice note saved offline.'
        : 'Voice note saved offline.',
    };
  } catch (error) {
    return {
      kind: 'error',
      errorMessage:
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : 'Could not save voice note offline. Please try again.',
    };
  }
}

export function TreasurerCaptureHomeView({
  recordingSnapshot,
  textInput,
  isOnline,
  isSavingVoice = false,
  isSavingText = false,
  pendingDraftsCount = 0,
  voiceErrorMessage,
  textErrorMessage,
  statusMessage,
  onToggleRecording,
  onCancelRecording,
  onChangeText,
  onSubmitText,
  onOpenManualForm,
  onOpenPendingDrafts,
  testID,
}: TreasurerCaptureHomeViewProps) {
  const isRecording = recordingSnapshot.isRecording;
  const isTransitioning =
    recordingSnapshot.state === 'starting' ||
    recordingSnapshot.state === 'stopping' ||
    isSavingVoice;
  const showCancelButton = isRecording || recordingSnapshot.state === 'starting';

  const trimmedLength = textInput.trim().length;
  const isOverTextLimit = textInput.length > MAX_TEXT_INPUT_CHARS;
  const canSubmitText =
    !isSavingText && !isRecording && !isTransitioning && trimmedLength > 0 && !isOverTextLimit;

  const displayedVoiceError = voiceErrorMessage ?? recordingSnapshot.errorMessage;
  const micButtonLabel = resolveMicButtonLabel(recordingSnapshot.state, isSavingVoice);

  return (
    <ScrollView
      {...(testID !== undefined ? { testID } : {})}
      style={styles.screen}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
    >
      <View style={styles.headerRow}>
        <Text accessibilityRole="header" style={styles.screenTitle}>
          Record Entry
        </Text>
        <StatusBadge
          status={isOnline ? 'Paid' : 'Offline'}
          label={isOnline ? 'Online' : 'Offline'}
          testID="capture-connection-badge"
        />
      </View>

      {!isOnline ? <OfflineBanner testID="capture-offline-banner" /> : null}

      {onOpenPendingDrafts !== undefined ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Pending Drafts: ${String(pendingDraftsCount)}`}
          onPress={onOpenPendingDrafts}
          testID="capture-pending-drafts-btn"
          style={({ pressed }) => [
            styles.pendingBadgeButton,
            pressed && styles.pendingBadgeButtonPressed,
          ]}
        >
          <Text style={styles.pendingBadgeLabel}>Pending Drafts</Text>
          <StatusBadge
            status={pendingDraftsCount > 0 ? 'Partial' : 'Offline'}
            label={String(pendingDraftsCount)}
            testID="capture-pending-drafts-count"
          />
        </Pressable>
      ) : null}

      {typeof statusMessage === 'string' && statusMessage.trim().length > 0 ? (
        <View accessibilityRole="alert" style={styles.statusBanner} testID="capture-status-banner">
          <Text style={styles.statusBannerText}>{statusMessage}</Text>
        </View>
      ) : null}

      <SeniorCard
        title="Voice Note"
        subtitle="Tap once to start, tap again to stop (max 60 seconds)"
        testID="voice-capture-card"
      >
        {typeof displayedVoiceError === 'string' && displayedVoiceError.trim().length > 0 ? (
          <View accessibilityRole="alert" style={styles.errorBanner} testID="voice-capture-error">
            <Text style={styles.errorText}>{displayedVoiceError}</Text>
          </View>
        ) : null}

        <View style={styles.recorderCenter}>
          <Text style={styles.timerText} testID="voice-capture-timer">
            {`${recordingSnapshot.formattedElapsed} / ${formatRecordingDuration(60_000)}`}
          </Text>

          <View style={styles.meterRow} testID="voice-capture-level-bars">
            {recordingSnapshot.meteringLevels.map((level, index) => (
              <View
                key={`meter-bar-${String(index)}`}
                style={[
                  styles.meterBar,
                  {
                    height: resolveAudioBarHeight(level),
                    backgroundColor: isRecording ? COLORS.danger : COLORS.borderStrong,
                  },
                ]}
              />
            ))}
          </View>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={micButtonLabel}
            accessibilityState={{ disabled: isTransitioning, busy: isTransitioning }}
            disabled={isTransitioning}
            onPress={onToggleRecording}
            testID="voice-capture-mic-btn"
            style={({ pressed }) => [
              styles.micButton,
              isRecording ? styles.micButtonRecording : styles.micButtonIdle,
              pressed &&
                !isTransitioning &&
                (isRecording ? styles.micButtonRecordingPressed : styles.micButtonIdlePressed),
              isTransitioning && styles.micButtonDisabled,
            ]}
          >
            <Text style={styles.micButtonText}>{micButtonLabel}</Text>
          </Pressable>

          <Text style={styles.helperText}>
            {isRecording
              ? 'Recording in progress — tap the red button when finished.'
              : 'No need to hold the button down. Saved safely on device first.'}
          </Text>

          {showCancelButton ? (
            <SeniorButton
              label="Cancel Recording"
              variant="secondary"
              fullWidth
              disabled={isSavingVoice || recordingSnapshot.state === 'stopping'}
              onPress={onCancelRecording}
              testID="voice-capture-cancel-btn"
            />
          ) : null}
        </View>
      </SeniorCard>

      <SeniorCard
        title="Text Note"
        subtitle="Type or paste a quick transaction note"
        testID="text-capture-card"
      >
        {typeof textErrorMessage === 'string' && textErrorMessage.trim().length > 0 ? (
          <View accessibilityRole="alert" style={styles.errorBanner} testID="text-capture-error">
            <Text style={styles.errorText}>{textErrorMessage}</Text>
          </View>
        ) : null}

        <TextInput
          accessibilityLabel="Transaction note text input"
          multiline
          value={textInput}
          onChangeText={onChangeText}
          editable={!isSavingText && !isRecording}
          placeholder="Example: Received ₹2,500 cash from Flat 101 for December maintenance"
          placeholderTextColor={COLORS.textSecondary}
          style={[styles.textInput, isOverTextLimit && styles.textInputError]}
          testID="text-capture-input"
        />

        <Text
          style={[styles.counterText, isOverTextLimit && styles.counterTextError]}
          testID="text-capture-counter"
        >
          {formatTextCharacterCounter(textInput)}
        </Text>

        <SeniorButton
          label={resolveTextSubmitLabel(isOnline)}
          variant="primary"
          fullWidth
          loading={isSavingText}
          disabled={!canSubmitText}
          onPress={onSubmitText}
          testID="text-capture-submit-btn"
        />
      </SeniorCard>

      <SeniorCard
        title="Manual Form"
        subtitle="Prefer filling fields directly?"
        testID="manual-fallback-card"
      >
        <SeniorButton
          label="Enter Manually"
          variant="secondary"
          fullWidth
          onPress={onOpenManualForm}
          testID="capture-manual-entry-btn"
        />
      </SeniorCard>
    </ScrollView>
  );
}

function formatVoiceActionError(error: unknown, fallbackMessage: string): string {
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : fallbackMessage;
}

const INITIAL_SNAPSHOT: VoiceRecordingSnapshot = {
  state: 'idle',
  isRecording: false,
  elapsedMs: 0,
  formattedElapsed: '00:00',
  meteringLevels: Array.from({ length: 16 }, () => 0),
  errorMessage: null,
};

export function TreasurerCaptureHome({
  userId,
  repository,
  fileStore,
  audioCopier,
  recorderPort,
  isOnline,
  pendingDraftsCount = 0,
  onVoiceDraftCaptured,
  onTextDraftCaptured,
  onOpenManualForm,
  onOpenPendingDrafts,
  onAutoStopFeedback,
  referenceDateIst,
  generateUuid,
  testID,
}: TreasurerCaptureHomeProps) {
  const [recordingSnapshot, setRecordingSnapshot] =
    useState<VoiceRecordingSnapshot>(INITIAL_SNAPSHOT);
  const [textInput, setTextInput] = useState('');
  const [isSavingVoice, setIsSavingVoice] = useState(false);
  const [isSavingText, setIsSavingText] = useState(false);
  const [voiceErrorMessage, setVoiceErrorMessage] = useState<string | null>(null);
  const [textErrorMessage, setTextErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const controllerRef = useRef<VoiceRecordingController | null>(null);
  const mountedRef = useRef(true);

  const handleStopOutcome = useCallback(
    async (result: VoiceStopResult) => {
      if (result.status === 'noop') {
        return;
      }
      if (mountedRef.current) {
        setIsSavingVoice(true);
      }
      try {
        const outcome = await persistVoiceStopResult({
          result,
          userId,
          repository,
          fileStore,
          audioCopier,
          referenceDateIst,
          generateUuid,
        });

        if (!mountedRef.current) {
          if (outcome.kind === 'saved') {
            onVoiceDraftCaptured(outcome.draft);
          }
          return;
        }

        if (outcome.kind === 'saved') {
          setVoiceErrorMessage(null);
          setStatusMessage(outcome.statusMessage);
          onVoiceDraftCaptured(outcome.draft);
        } else if (outcome.kind === 'discarded') {
          setVoiceErrorMessage(null);
          setStatusMessage(outcome.statusMessage);
        } else if (outcome.kind === 'error') {
          setVoiceErrorMessage(outcome.errorMessage);
        }
      } finally {
        if (mountedRef.current) {
          setIsSavingVoice(false);
        }
      }
    },
    [
      audioCopier,
      fileStore,
      generateUuid,
      onVoiceDraftCaptured,
      referenceDateIst,
      repository,
      userId,
    ],
  );

  const handleStopOutcomeRef = useRef(handleStopOutcome);
  handleStopOutcomeRef.current = handleStopOutcome;

  const onAutoStopFeedbackRef = useRef(onAutoStopFeedback);
  onAutoStopFeedbackRef.current = onAutoStopFeedback;

  useEffect(() => {
    mountedRef.current = true;
    const controller = new VoiceRecordingController({
      port: recorderPort,
      deleteTempFile: (uri) => audioCopier.deleteIfExists(uri),
      onAutoStopFeedback: () => onAutoStopFeedbackRef.current?.(),
      onAutoStop: async (result) => {
        await handleStopOutcomeRef.current(result);
      },
      onStateChange: (snapshot) => {
        if (mountedRef.current) {
          setRecordingSnapshot(snapshot);
        }
      },
    });
    controllerRef.current = controller;
    setRecordingSnapshot(controller.getSnapshot());

    const appStateSubscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'background' || nextState === 'inactive') {
        void controller
          .handleInterruption()
          .then((result) => handleStopOutcomeRef.current(result))
          .catch((error: unknown) => {
            if (!mountedRef.current) {
              return;
            }
            setIsSavingVoice(false);
            setVoiceErrorMessage(
              formatVoiceActionError(error, 'Could not save interrupted voice recording.'),
            );
          });
      }
    });

    return () => {
      mountedRef.current = false;
      appStateSubscription.remove();
      controller.dispose();
      controllerRef.current = null;
    };
  }, [recorderPort, audioCopier]);

  const handleToggleRecording = useCallback(() => {
    const controller = controllerRef.current;
    if (!controller) {
      return;
    }

    setStatusMessage(null);
    setVoiceErrorMessage(null);

    const currentState = controller.getSnapshot().state;
    if (currentState === 'recording' || currentState === 'starting') {
      void controller
        .stop()
        .then((result) => handleStopOutcomeRef.current(result))
        .catch((error: unknown) => {
          if (!mountedRef.current) {
            return;
          }
          setIsSavingVoice(false);
          setVoiceErrorMessage(
            formatVoiceActionError(error, 'Could not stop and save voice recording.'),
          );
        });
      return;
    }

    void controller.start().catch((error: unknown) => {
      if (!mountedRef.current) {
        return;
      }
      setIsSavingVoice(false);
      setVoiceErrorMessage(formatVoiceActionError(error, 'Could not start voice recording.'));
    });
  }, []);

  const handleCancelRecording = useCallback(() => {
    const controller = controllerRef.current;
    if (!controller) {
      return;
    }
    setVoiceErrorMessage(null);
    setStatusMessage('Recording cancelled.');
    void controller.cancel().catch(() => {
      if (mountedRef.current) {
        setIsSavingVoice(false);
      }
    });
  }, []);

  const handleChangeText = useCallback((value: string) => {
    setTextInput(value);
    setTextErrorMessage(null);
    setStatusMessage(null);
  }, []);

  const handleSubmitText = useCallback(() => {
    if (isSavingText) {
      return;
    }
    setIsSavingText(true);
    setTextErrorMessage(null);
    setStatusMessage(null);

    void captureTextDraft({
      userId,
      rawTextInput: textInput,
      repository,
      referenceDateIst,
      generateUuid,
    })
      .then((draft) => {
        if (mountedRef.current) {
          setTextInput('');
          setStatusMessage('Text note saved offline.');
        }
        onTextDraftCaptured(draft);
      })
      .catch((error: unknown) => {
        if (!mountedRef.current) {
          return;
        }
        setTextErrorMessage(
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : 'Could not save text note. Please try again.',
        );
      })
      .finally(() => {
        if (mountedRef.current) {
          setIsSavingText(false);
        }
      });
  }, [
    generateUuid,
    isSavingText,
    onTextDraftCaptured,
    referenceDateIst,
    repository,
    textInput,
    userId,
  ]);

  return (
    <TreasurerCaptureHomeView
      recordingSnapshot={recordingSnapshot}
      textInput={textInput}
      isOnline={isOnline}
      isSavingVoice={isSavingVoice}
      isSavingText={isSavingText}
      pendingDraftsCount={pendingDraftsCount}
      voiceErrorMessage={voiceErrorMessage}
      textErrorMessage={textErrorMessage}
      statusMessage={statusMessage}
      onToggleRecording={handleToggleRecording}
      onCancelRecording={handleCancelRecording}
      onChangeText={handleChangeText}
      onSubmitText={handleSubmitText}
      onOpenManualForm={onOpenManualForm}
      onOpenPendingDrafts={onOpenPendingDrafts}
      testID={testID}
    />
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
    paddingBottom: SPACING.xxl,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: SPACING.md,
  },
  screenTitle: {
    fontSize: TYPOGRAPHY.inrCard,
    lineHeight: LINE_HEIGHTS.inrCard,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  pendingBadgeButton: {
    minHeight: Math.max(PRIMARY_CTA_HEIGHT_DP, MIN_TOUCH_TARGET_DP),
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: COLORS.surface,
    borderColor: COLORS.secondaryBorder,
    borderWidth: 1.5,
    borderRadius: RADII.md,
    paddingHorizontal: SPACING.lg,
    paddingVertical: SPACING.md,
  },
  pendingBadgeButtonPressed: {
    backgroundColor: COLORS.ghostPressed,
  },
  pendingBadgeLabel: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    fontWeight: '700',
    color: COLORS.secondaryText,
  },
  statusBanner: {
    backgroundColor: COLORS.surfaceMuted,
    borderColor: COLORS.borderStrong,
    borderWidth: 1.5,
    borderRadius: RADII.md,
    padding: SPACING.md,
  },
  statusBannerText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    fontWeight: '600',
    color: COLORS.textPrimary,
  },
  errorBanner: {
    backgroundColor: COLORS.dangerSurface,
    borderColor: COLORS.dangerBorder,
    borderWidth: 1.5,
    borderRadius: RADII.md,
    padding: SPACING.md,
  },
  errorText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    fontWeight: '600',
    color: COLORS.dangerText,
  },
  recorderCenter: {
    alignItems: 'center',
    gap: SPACING.md,
  },
  timerText: {
    fontSize: TYPOGRAPHY.inrCard,
    lineHeight: LINE_HEIGHTS.inrCard,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  meterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    height: MAX_BAR_HEIGHT_DP + SPACING.xs,
    gap: SPACING.xs,
    width: '100%',
  },
  meterBar: {
    width: 8,
    borderRadius: RADII.pill,
  },
  micButton: {
    minHeight: MIC_BUTTON_MIN_SIZE_DP,
    minWidth: MIC_BUTTON_MIN_SIZE_DP,
    width: '100%',
    borderRadius: RADII.lg,
    paddingHorizontal: SPACING.xl,
    paddingVertical: SPACING.lg,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2,
  },
  micButtonIdle: {
    backgroundColor: COLORS.primary,
    borderColor: COLORS.primary,
  },
  micButtonIdlePressed: {
    backgroundColor: COLORS.primaryPressed,
    borderColor: COLORS.primaryPressed,
  },
  micButtonRecording: {
    backgroundColor: COLORS.danger,
    borderColor: COLORS.danger,
  },
  micButtonRecordingPressed: {
    backgroundColor: COLORS.dangerPressed,
    borderColor: COLORS.dangerPressed,
  },
  micButtonDisabled: {
    backgroundColor: COLORS.disabledBg,
    borderColor: COLORS.disabledBg,
  },
  micButtonText: {
    fontSize: TYPOGRAPHY.bodyLarge,
    lineHeight: LINE_HEIGHTS.bodyLarge,
    fontWeight: '700',
    color: COLORS.textOnPrimary,
    textAlign: 'center',
  },
  helperText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    color: COLORS.textSecondary,
    textAlign: 'center',
  },
  textInput: {
    minHeight: 112,
    borderWidth: 1.5,
    borderColor: COLORS.borderStrong,
    borderRadius: RADII.md,
    padding: SPACING.md,
    backgroundColor: COLORS.surface,
    color: COLORS.textPrimary,
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    textAlignVertical: 'top',
  },
  textInputError: {
    borderColor: COLORS.dangerBorder,
  },
  counterText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    color: COLORS.textSecondary,
    textAlign: 'right',
    fontWeight: '600',
  },
  counterTextError: {
    color: COLORS.dangerText,
  },
});
