import type { RecordingOptions } from 'expo-audio';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CANONICAL_M4A_EXTENSION,
  CANONICAL_M4A_MIME_TYPE,
  CANONICAL_M4A_RECORDING_OPTIONS,
  InMemoryAudioRecorderPort,
  MAX_CLIENT_AUDIO_BYTES,
  MAX_RECORDING_DURATION_MS,
  MIN_RECORDING_DURATION_MS,
  VoiceRecordingController,
  VoiceRecordingError,
  assertSupportedAudioOptions,
  assertSupportedAudioUri,
  formatRecordingDuration,
  normalizeMeteringDb,
} from '../../src/voice/audio-recorder.js';

describe('MOB-10 canonical .m4a recording options & format validation', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('defines canonical MPEG-4 AAC-LC mono 22.05kHz 48kbps .m4a options', () => {
    expect(CANONICAL_M4A_RECORDING_OPTIONS.extension).toBe(CANONICAL_M4A_EXTENSION);
    expect(CANONICAL_M4A_RECORDING_OPTIONS.numberOfChannels).toBe(1);
    expect(CANONICAL_M4A_RECORDING_OPTIONS.sampleRate).toBeGreaterThanOrEqual(16_000);
    expect(CANONICAL_M4A_RECORDING_OPTIONS.sampleRate).toBeLessThanOrEqual(24_000);
    expect(CANONICAL_M4A_RECORDING_OPTIONS.bitRate).toBeGreaterThanOrEqual(32_000);
    expect(CANONICAL_M4A_RECORDING_OPTIONS.bitRate).toBeLessThanOrEqual(48_000);
    expect(CANONICAL_M4A_RECORDING_OPTIONS.android.outputFormat).toBe('mpeg4');
    expect(CANONICAL_M4A_RECORDING_OPTIONS.android.audioEncoder).toBe('aac');
    expect(CANONICAL_M4A_RECORDING_OPTIONS.ios.outputFormat).toBe('aac ');
    expect(CANONICAL_M4A_RECORDING_OPTIONS.web.mimeType).toBe(CANONICAL_M4A_MIME_TYPE);
    expect(CANONICAL_M4A_RECORDING_OPTIONS.isMeteringEnabled).toBe(true);
    expect(MIN_RECORDING_DURATION_MS).toBe(1_000);
    expect(MAX_RECORDING_DURATION_MS).toBe(60_000);
    expect(MAX_CLIENT_AUDIO_BYTES).toBe(1_048_576);
  });

  it('explicitly rejects .opus, .ogg, .3gp, and .amr extensions and codecs', () => {
    for (const forbiddenExt of ['.opus', '.ogg', '.3gp', '.amr'] as const) {
      expect(() =>
        assertSupportedAudioUri(`file:///app-sandbox/tmp/note${forbiddenExt}`),
      ).toThrowError(VoiceRecordingError);

      const badOptions: RecordingOptions = {
        ...CANONICAL_M4A_RECORDING_OPTIONS,
        extension: forbiddenExt,
      };
      expect(() => assertSupportedAudioOptions(badOptions)).toThrowError(VoiceRecordingError);
    }

    const badAndroidCodec: RecordingOptions = {
      ...CANONICAL_M4A_RECORDING_OPTIONS,
      android: {
        outputFormat: '3gp',
        audioEncoder: 'amr_nb',
      },
    };
    expect(() => assertSupportedAudioOptions(badAndroidCodec)).toThrowError(VoiceRecordingError);

    const badWebMime: RecordingOptions = {
      ...CANONICAL_M4A_RECORDING_OPTIONS,
      web: {
        mimeType: 'audio/ogg; codecs=opus',
        bitsPerSecond: 48_000,
      },
    };
    expect(() => assertSupportedAudioOptions(badWebMime)).toThrowError(VoiceRecordingError);
  });

  it('normalizes dBFS metering into [0, 1] and formats MM:SS durations', () => {
    expect(normalizeMeteringDb(undefined)).toBe(0);
    expect(normalizeMeteringDb(-160)).toBe(0);
    expect(normalizeMeteringDb(-60)).toBe(0);
    expect(normalizeMeteringDb(-30)).toBe(0.5);
    expect(normalizeMeteringDb(0)).toBe(1);
    expect(normalizeMeteringDb(12)).toBe(1);

    expect(formatRecordingDuration(0)).toBe('00:00');
    expect(formatRecordingDuration(999)).toBe('00:00');
    expect(formatRecordingDuration(1_000)).toBe('00:01');
    expect(formatRecordingDuration(59_400)).toBe('00:59');
    expect(formatRecordingDuration(60_000)).toBe('01:00');
  });
});

describe('MOB-10 VoiceRecordingController state machine', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('supports Tap-to-Start / Tap-to-Stop with live metering and returns completed .m4a', async () => {
    const port = new InMemoryAudioRecorderPort({
      defaultOutputUri: 'file:///app-sandbox/tmp/voice-note.m4a',
      defaultStopDurationMs: 4_200,
      defaultStopSizeBytes: 25_200,
    });
    const controller = new VoiceRecordingController({ port, meterBarCount: 4 });

    const startResult = await controller.start();
    expect(startResult).toEqual({ started: true });
    expect(controller.getSnapshot().state).toBe('recording');
    expect(controller.getSnapshot().isRecording).toBe(true);
    expect(port.lastOptions).toEqual(CANONICAL_M4A_RECORDING_OPTIONS);

    port.simulateStatus({ isRecording: true, durationMs: 1_500, meteringDb: -30, fileSizeBytes: 9_000 });
    port.simulateStatus({ isRecording: true, durationMs: 4_200, meteringDb: 0, fileSizeBytes: 25_200 });

    const midSnapshot = controller.getSnapshot();
    expect(midSnapshot.elapsedMs).toBe(4_200);
    expect(midSnapshot.formattedElapsed).toBe('00:04');
    expect(midSnapshot.meteringLevels).toEqual([0, 0, 0.5, 1]);

    const stopResult = await controller.stop();
    expect(stopResult).toEqual({
      status: 'completed',
      uri: 'file:///app-sandbox/tmp/voice-note.m4a',
      durationMs: 4_200,
      sizeBytes: 25_200,
      mimeType: CANONICAL_M4A_MIME_TYPE,
      autoStopped: false,
    });
    expect(controller.getSnapshot().state).toBe('idle');
    expect(controller.getSnapshot().isRecording).toBe(false);
    controller.dispose();
  });

  it('discards < 1.0s micro-taps and cleans up temp file without returning a completed recording', async () => {
    const port = new InMemoryAudioRecorderPort();
    const deleteTempFile = vi.fn(async () => {});
    const controller = new VoiceRecordingController({ port, deleteTempFile });

    await controller.start();
    port.simulateStatus({ isRecording: true, durationMs: 650, fileSizeBytes: 4_000 });

    const result = await controller.stop();
    expect(result).toEqual({
      status: 'discarded_too_short',
      durationMs: 650,
    });
    expect(deleteTempFile).toHaveBeenCalledWith('file:///app-sandbox/tmp/recording-001.m4a');
    expect(controller.getSnapshot().state).toBe('idle');
    controller.dispose();
  });

  it('auto-stops at 60s and triggers onAutoStopFeedback + onAutoStop hooks once', async () => {
    vi.useFakeTimers();
    const port = new InMemoryAudioRecorderPort({
      defaultStopDurationMs: 60_000,
      defaultStopSizeBytes: 360_000,
    });
    const onAutoStopFeedback = vi.fn();
    const onAutoStop = vi.fn();
    const controller = new VoiceRecordingController({
      port,
      onAutoStopFeedback,
      onAutoStop,
    });

    await controller.start();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(port.stopCalls).toBe(1);
    expect(onAutoStopFeedback).toHaveBeenCalledTimes(1);
    expect(onAutoStop).toHaveBeenCalledTimes(1);
    expect(onAutoStop).toHaveBeenCalledWith({
      status: 'completed',
      uri: 'file:///app-sandbox/tmp/recording-001.m4a',
      durationMs: 60_000,
      sizeBytes: 360_000,
      mimeType: CANONICAL_M4A_MIME_TYPE,
      autoStopped: true,
    });
    expect(controller.getSnapshot().state).toBe('idle');
    controller.dispose();
  });

  it('rejects recordings > 1 MB with friendly error and deletes oversized temp file', async () => {
    const port = new InMemoryAudioRecorderPort();
    const deleteTempFile = vi.fn(async () => {});
    const controller = new VoiceRecordingController({ port, deleteTempFile });

    await controller.start();
    port.setNextStopResult({
      uri: 'file:///app-sandbox/tmp/huge.m4a',
      durationMs: 45_000,
      sizeBytes: MAX_CLIENT_AUDIO_BYTES + 1,
    });

    const result = await controller.stop();
    expect(result.status).toBe('rejected_too_large');
    if (result.status === 'rejected_too_large') {
      expect(result.sizeBytes).toBe(MAX_CLIENT_AUDIO_BYTES + 1);
      expect(result.errorMessage).toContain('1 MB');
    }
    expect(deleteTempFile).toHaveBeenCalledWith('file:///app-sandbox/tmp/huge.m4a');
    expect(controller.getSnapshot().state).toBe('error');
    controller.dispose();
  });

  it('finalizes .m4a cleanly on AppState/phone interruption if >= 1.0s', async () => {
    const port = new InMemoryAudioRecorderPort();
    const controller = new VoiceRecordingController({ port });

    // Calling handleInterruption when idle is a clean noop.
    expect(await controller.handleInterruption()).toEqual({ status: 'noop' });

    await controller.start();
    port.simulateStatus({ isRecording: true, durationMs: 5_500, fileSizeBytes: 33_000 });

    const interrupted = await controller.handleInterruption();
    expect(interrupted).toEqual({
      status: 'completed',
      uri: 'file:///app-sandbox/tmp/recording-001.m4a',
      durationMs: 5_500,
      sizeBytes: 33_000,
      mimeType: CANONICAL_M4A_MIME_TYPE,
      autoStopped: false,
    });
    expect(controller.getSnapshot().state).toBe('idle');
    controller.dispose();
  });

  it('discards active recording when cancel() is pressed', async () => {
    const port = new InMemoryAudioRecorderPort();
    const controller = new VoiceRecordingController({ port });

    await controller.start();
    port.simulateStatus({ isRecording: true, durationMs: 3_000, meteringDb: -12 });

    await controller.cancel();
    expect(port.cancelCalls).toBe(1);
    expect(port.active).toBe(false);
    expect(port.deletedUris).toEqual(['file:///app-sandbox/tmp/recording-001.m4a']);
    expect(controller.getSnapshot().state).toBe('idle');
    expect(controller.getSnapshot().elapsedMs).toBe(0);
    controller.dispose();
  });

  it('handles denied microphone permissions gracefully with senior-friendly error', async () => {
    const port = new InMemoryAudioRecorderPort({ permissionGranted: false });
    const controller = new VoiceRecordingController({ port });

    const startResult = await controller.start();
    expect(startResult).toEqual({
      started: false,
      reason: 'permission_denied',
      errorMessage: 'Microphone permission is required to record a voice note.',
    });
    expect(port.startCalls).toBe(0);
    expect(controller.getSnapshot().state).toBe('error');
    controller.dispose();
  });
});
