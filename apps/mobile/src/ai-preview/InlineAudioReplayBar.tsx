import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { COLORS, LINE_HEIGHTS, SeniorButton, SeniorCard, SPACING, TYPOGRAPHY } from '../ui/index.js';
import {
  type AudioPlaybackStatus,
  type AudioPlayerPort,
  ExpoAudioPlayerPort,
  formatAudioDuration,
  INITIAL_AUDIO_PLAYBACK_STATUS,
} from './audio-player.js';

export interface InlineAudioReplayBarProps {
  audioUri: string | null;
  audioPlayer?: AudioPlayerPort | undefined;
  disabled?: boolean | undefined;
  testID?: string | undefined;
}

/**
 * Senior-friendly inline `.m4a` voice note replay bar.
 * Displays Play / Pause controls alongside elapsed & total duration (`MM:SS / MM:SS`).
 * Disabled cleanly when `audioUri` is null or empty.
 */
export function InlineAudioReplayBar({
  audioUri,
  audioPlayer,
  disabled = false,
  testID,
}: InlineAudioReplayBarProps) {
  const playerRef = useRef<AudioPlayerPort | null>(null);
  if (playerRef.current === null) {
    playerRef.current = audioPlayer ?? new ExpoAudioPlayerPort();
  }
  const activePlayer = audioPlayer ?? playerRef.current;

  const [status, setStatus] = useState<AudioPlaybackStatus>(INITIAL_AUDIO_PLAYBACK_STATUS);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const normalizedUri = audioUri !== null && audioUri.trim().length > 0 ? audioUri.trim() : null;
  const hasAudio = normalizedUri !== null;

  useEffect(() => {
    const unsubscribe = activePlayer.subscribeStatus((next) => {
      setStatus(next);
    });
    return () => {
      unsubscribe();
    };
  }, [activePlayer]);

  useEffect(() => {
    let cancelled = false;
    setLocalError(null);

    if (normalizedUri === null) {
      void activePlayer.release();
      return () => {
        cancelled = true;
      };
    }

    setBusy(true);
    void activePlayer
      .load(normalizedUri)
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }
        const message =
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : 'Unable to load voice recording.';
        setLocalError(message);
      })
      .finally(() => {
        if (!cancelled) {
          setBusy(false);
        }
      });

    return () => {
      cancelled = true;
      void activePlayer.release();
    };
  }, [activePlayer, normalizedUri]);

  const handleTogglePlayPause = async () => {
    if (!hasAudio || disabled || busy) {
      return;
    }
    setLocalError(null);
    setBusy(true);
    try {
      if (status.isPlaying) {
        await activePlayer.pause();
      } else {
        await activePlayer.play();
      }
    } catch (error) {
      const message =
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : 'Unable to play voice recording.';
      setLocalError(message);
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async () => {
    if (!hasAudio || disabled || busy) {
      return;
    }
    setLocalError(null);
    setBusy(true);
    try {
      await activePlayer.stop();
    } catch (error) {
      const message =
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : 'Unable to restart voice recording.';
      setLocalError(message);
    } finally {
      setBusy(false);
    }
  };

  const displayedError = localError ?? status.error;
  const elapsedLabel = formatAudioDuration(status.positionMs);
  const totalLabel = formatAudioDuration(status.durationMs);
  const isControlDisabled = disabled || !hasAudio || busy;

  return (
    <SeniorCard
      title="Voice Recording Replay"
      subtitle={
        hasAudio
          ? `${elapsedLabel} / ${totalLabel}`
          : 'No local voice recording available for replay'
      }
      {...(testID !== undefined ? { testID } : {})}
    >
      <View style={styles.controlsRow}>
        <SeniorButton
          label={status.isPlaying ? 'Pause Audio' : 'Play Audio'}
          variant="secondary"
          disabled={isControlDisabled}
          loading={busy}
          onPress={() => {
            void handleTogglePlayPause();
          }}
          accessibilityLabel={
            status.isPlaying ? 'Pause voice recording' : 'Play voice recording'
          }
          testID="ai-audio-play-pause-button"
        />
        {status.isPlaying || status.positionMs > 0 ? (
          <SeniorButton
            label="Restart"
            variant="ghost"
            disabled={isControlDisabled}
            onPress={() => {
              void handleStop();
            }}
            accessibilityLabel="Restart voice recording from beginning"
            testID="ai-audio-stop-button"
          />
        ) : null}
      </View>

      <Text style={styles.durationText} testID="ai-audio-duration-text">
        {hasAudio ? `${elapsedLabel} / ${totalLabel}` : 'Replay unavailable'}
      </Text>

      {displayedError ? (
        <Text style={styles.errorText} testID="ai-audio-error-text">
          {displayedError}
        </Text>
      ) : null}
    </SeniorCard>
  );
}

const styles = StyleSheet.create({
  controlsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: SPACING.md,
    alignItems: 'center',
  },
  durationText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    fontWeight: '600',
    color: COLORS.textSecondary,
    fontVariant: ['tabular-nums'],
  },
  errorText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    fontWeight: '600',
    color: COLORS.dangerText,
  },
});
