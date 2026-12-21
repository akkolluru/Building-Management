import type { AudioModule, RecordingOptions } from 'expo-audio';

export const CANONICAL_M4A_EXTENSION = '.m4a' as const;
export const CANONICAL_M4A_MIME_TYPE = 'audio/mp4' as const;
export const CANONICAL_SAMPLE_RATE_HZ = 22_050 as const;
export const CANONICAL_BIT_RATE_BPS = 48_000 as const;
export const CANONICAL_CHANNELS = 1 as const;

export const MIN_SAMPLE_RATE_HZ = 16_000 as const;
export const MAX_SAMPLE_RATE_HZ = 24_000 as const;
export const MIN_BIT_RATE_BPS = 32_000 as const;
export const MAX_BIT_RATE_BPS = 48_000 as const;

export const MIN_RECORDING_DURATION_MS = 1_000 as const;
export const MAX_RECORDING_DURATION_MS = 60_000 as const;
export const MAX_CLIENT_AUDIO_BYTES = 1_048_576 as const;

export const FORBIDDEN_AUDIO_EXTENSIONS = ['.opus', '.ogg', '.3gp', '.amr'] as const;
export const FORBIDDEN_AUDIO_OUTPUT_FORMATS = [
  '3gp',
  'amrnb',
  'amrwb',
  'amr_nb',
  'amr_wb',
  'webm',
  'opus',
  'ogg',
  'samr',
  'sawb',
] as const;

const FORBIDDEN_AUDIO_MIME_SUBSTRINGS = ['opus', 'ogg', '3gp', 'amr', 'webm'] as const;
const DEFAULT_METER_BAR_COUNT = 16;
const EXPO_STATUS_POLL_INTERVAL_MS = 100;

/**
 * Canonical `.m4a` recording preset for voice note capture:
 * - MPEG-4 container (`mpeg4` / `MPEG4AAC`)
 * - AAC-LC codec (`aac` / `'aac '`)
 * - Mono (1 channel), 22.05 kHz (16–24 kHz), 48 kbps (32–48 kbps)
 * - `.m4a` extension, `audio/mp4` MIME type
 */
export const CANONICAL_M4A_RECORDING_OPTIONS = {
  directory: 'document',
  isMeteringEnabled: true,
  extension: CANONICAL_M4A_EXTENSION,
  sampleRate: CANONICAL_SAMPLE_RATE_HZ,
  numberOfChannels: CANONICAL_CHANNELS,
  bitRate: CANONICAL_BIT_RATE_BPS,
  android: {
    extension: CANONICAL_M4A_EXTENSION,
    sampleRate: CANONICAL_SAMPLE_RATE_HZ,
    outputFormat: 'mpeg4',
    audioEncoder: 'aac',
  },
  ios: {
    extension: CANONICAL_M4A_EXTENSION,
    sampleRate: CANONICAL_SAMPLE_RATE_HZ,
    // IOSOutputFormat.MPEG4AAC === 'aac ', AudioQuality.MEDIUM === 64 (kept literal to avoid Node native import)
    outputFormat: 'aac ',
    audioQuality: 64,
    linearPCMBitDepth: 16,
    linearPCMIsBigEndian: false,
    linearPCMIsFloat: false,
  },
  web: {
    mimeType: CANONICAL_M4A_MIME_TYPE,
    bitsPerSecond: CANONICAL_BIT_RATE_BPS,
  },
} as const satisfies RecordingOptions;

export type VoiceRecordingErrorCode =
  | 'PERMISSION_DENIED'
  | 'FORBIDDEN_AUDIO_FORMAT'
  | 'AUDIO_TOO_LARGE'
  | 'INVALID_STATE'
  | 'RECORDER_FAILURE';

export class VoiceRecordingError extends Error {
  readonly code: VoiceRecordingErrorCode;

  constructor(code: VoiceRecordingErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'VoiceRecordingError';
    this.code = code;
  }
}

export interface AudioRecorderStatusSnapshot {
  readonly isRecording: boolean;
  readonly durationMs: number;
  readonly meteringDb?: number | undefined;
  readonly fileSizeBytes?: number | undefined;
  readonly isFinished?: boolean | undefined;
  readonly hasError?: boolean | undefined;
  readonly error?: string | null | undefined;
  readonly mediaServicesDidReset?: boolean | undefined;
}

export interface StoppedRecordingResult {
  readonly uri: string;
  readonly durationMs: number;
  readonly sizeBytes: number;
  readonly mimeType: string;
}

export interface AudioRecorderPort {
  requestPermissions(): Promise<boolean>;
  startRecording(options: RecordingOptions): Promise<void>;
  stopRecording(): Promise<StoppedRecordingResult>;
  cancelRecording(): Promise<void>;
  subscribeStatus(listener: (status: AudioRecorderStatusSnapshot) => void): () => void;
}

function stripUriQueryAndFragment(uri: string): string {
  const hashIndex = uri.indexOf('#');
  const withoutHash = hashIndex >= 0 ? uri.slice(0, hashIndex) : uri;
  const queryIndex = withoutHash.indexOf('?');
  return queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
}

/**
 * Validates that a recording file URI uses `.m4a` and rejects `.opus`, `.ogg`, `.3gp`, `.amr`.
 */
export function assertSupportedAudioUri(uri: string): string {
  if (typeof uri !== 'string' || uri.trim().length === 0) {
    throw new VoiceRecordingError('RECORDER_FAILURE', 'Recorded audio URI must be non-empty');
  }
  const trimmed = uri.trim();
  const cleanPath = stripUriQueryAndFragment(trimmed).toLowerCase();

  for (const forbiddenExt of FORBIDDEN_AUDIO_EXTENSIONS) {
    if (cleanPath.endsWith(forbiddenExt)) {
      throw new VoiceRecordingError(
        'FORBIDDEN_AUDIO_FORMAT',
        `Audio format "${forbiddenExt}" is forbidden; recordings must use canonical .m4a (AAC-LC / MPEG-4)`,
      );
    }
  }

  if (!cleanPath.endsWith(CANONICAL_M4A_EXTENSION)) {
    throw new VoiceRecordingError(
      'FORBIDDEN_AUDIO_FORMAT',
      `Unsupported audio extension in "${trimmed}"; expected ${CANONICAL_M4A_EXTENSION}`,
    );
  }

  return trimmed;
}

/**
 * Validates recording options against the canonical `.m4a` AAC-LC contract and rejects
 * `.opus`, `.ogg`, `.3gp`, `.amr` or out-of-range bitrate/sample-rate settings.
 */
export function assertSupportedAudioOptions(options: RecordingOptions): RecordingOptions {
  const ext = options.extension.toLowerCase();
  const androidExt = options.android.extension?.toLowerCase();
  const iosExt = options.ios.extension?.toLowerCase();
  for (const candidate of [ext, androidExt, iosExt]) {
    if (!candidate) {
      continue;
    }
    if (
      FORBIDDEN_AUDIO_EXTENSIONS.includes(candidate as (typeof FORBIDDEN_AUDIO_EXTENSIONS)[number])
    ) {
      throw new VoiceRecordingError(
        'FORBIDDEN_AUDIO_FORMAT',
        `Audio format "${candidate}" is forbidden; recordings must use ${CANONICAL_M4A_EXTENSION}`,
      );
    }
    if (candidate !== CANONICAL_M4A_EXTENSION) {
      throw new VoiceRecordingError(
        'FORBIDDEN_AUDIO_FORMAT',
        `Audio extension "${candidate}" is invalid; expected ${CANONICAL_M4A_EXTENSION}`,
      );
    }
  }

  const androidFormat = options.android.outputFormat.toLowerCase();
  const androidEncoder = options.android.audioEncoder.toLowerCase();
  const iosFormat =
    typeof options.ios.outputFormat === 'string'
      ? options.ios.outputFormat.toLowerCase().trim()
      : String(options.ios.outputFormat ?? '');

  for (const token of [androidFormat, androidEncoder, iosFormat]) {
    if (
      FORBIDDEN_AUDIO_OUTPUT_FORMATS.includes(
        token as (typeof FORBIDDEN_AUDIO_OUTPUT_FORMATS)[number],
      )
    ) {
      throw new VoiceRecordingError(
        'FORBIDDEN_AUDIO_FORMAT',
        `Audio codec/container "${token}" is forbidden; expected MPEG-4 AAC-LC (.m4a)`,
      );
    }
  }

  if (androidFormat !== 'mpeg4' || androidEncoder !== 'aac') {
    throw new VoiceRecordingError(
      'FORBIDDEN_AUDIO_FORMAT',
      `Android recorder must use outputFormat='mpeg4' and audioEncoder='aac' (received ${androidFormat}/${androidEncoder})`,
    );
  }

  if (options.ios.outputFormat !== 'aac ') {
    throw new VoiceRecordingError(
      'FORBIDDEN_AUDIO_FORMAT',
      `iOS recorder must use MPEG4AAC ('aac ') outputFormat`,
    );
  }

  const webMime = (options.web.mimeType ?? '').toLowerCase();
  for (const forbidden of FORBIDDEN_AUDIO_MIME_SUBSTRINGS) {
    if (webMime.includes(forbidden)) {
      throw new VoiceRecordingError(
        'FORBIDDEN_AUDIO_FORMAT',
        `MIME type "${webMime}" is forbidden; expected ${CANONICAL_M4A_MIME_TYPE}`,
      );
    }
  }
  if (webMime !== CANONICAL_M4A_MIME_TYPE) {
    throw new VoiceRecordingError(
      'FORBIDDEN_AUDIO_FORMAT',
      `MIME type "${webMime}" is invalid; expected ${CANONICAL_M4A_MIME_TYPE}`,
    );
  }

  if (options.numberOfChannels !== CANONICAL_CHANNELS) {
    throw new VoiceRecordingError(
      'FORBIDDEN_AUDIO_FORMAT',
      `Recording must be mono (1 channel), received ${String(options.numberOfChannels)}`,
    );
  }

  if (options.sampleRate < MIN_SAMPLE_RATE_HZ || options.sampleRate > MAX_SAMPLE_RATE_HZ) {
    throw new VoiceRecordingError(
      'FORBIDDEN_AUDIO_FORMAT',
      `Sample rate must be between ${String(MIN_SAMPLE_RATE_HZ)} and ${String(MAX_SAMPLE_RATE_HZ)} Hz (received ${String(options.sampleRate)})`,
    );
  }

  if (options.bitRate < MIN_BIT_RATE_BPS || options.bitRate > MAX_BIT_RATE_BPS) {
    throw new VoiceRecordingError(
      'FORBIDDEN_AUDIO_FORMAT',
      `Bit rate must be between ${String(MIN_BIT_RATE_BPS)} and ${String(MAX_BIT_RATE_BPS)} bps (received ${String(options.bitRate)})`,
    );
  }

  return options;
}

/**
 * Normalizes `expo-audio` dBFS metering (-60 dB .. 0 dB) into `[0, 1]` for level bar rendering.
 */
export function normalizeMeteringDb(meteringDb: number | undefined): number {
  if (meteringDb === undefined || !Number.isFinite(meteringDb)) {
    return 0;
  }
  const minDb = -60;
  const maxDb = 0;
  const clamped = Math.max(minDb, Math.min(maxDb, meteringDb));
  return Number(((clamped - minDb) / (maxDb - minDb)).toFixed(3));
}

/**
 * Formats recording elapsed milliseconds as `MM:SS` (e.g. `00:00`, `01:00`).
 */
export function formatRecordingDuration(durationMs: number): string {
  const safeMs = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  const totalSeconds = Math.floor(safeMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/**
 * Flattens nested `RecordingOptions` (`android`, `ios`, `web`) for the active platform
 * to match `expo-audio`'s `createRecordingOptions()` contract before constructing `AudioRecorder`.
 */
export function flattenRecordingOptionsForPlatform(
  options: RecordingOptions,
  platformOs: string,
): Partial<RecordingOptions> & Record<string, unknown> {
  const commonOptions: Record<string, unknown> = {
    extension: options.extension,
    sampleRate: options.sampleRate,
    numberOfChannels: options.numberOfChannels,
    bitRate: options.bitRate,
    isMeteringEnabled: options.isMeteringEnabled ?? false,
  };

  if (platformOs === 'ios') {
    return {
      ...commonOptions,
      ...(options.directory !== undefined ? { directory: options.directory } : {}),
      ...(options.fileName !== undefined ? { fileName: options.fileName } : {}),
      ...options.ios,
    };
  }
  if (platformOs === 'android') {
    return {
      ...commonOptions,
      ...(options.directory !== undefined ? { directory: options.directory } : {}),
      ...(options.fileName !== undefined ? { fileName: options.fileName } : {}),
      ...options.android,
    };
  }
  return {
    ...commonOptions,
    ...options.web,
  };
}

type ExpoAudioRecorderInstance = InstanceType<(typeof AudioModule)['AudioRecorder']>;

/**
 * Production `AudioRecorderPort` backed by `expo-audio` via dynamic `import('expo-audio')`
 * so Node/Vitest environments never load React Native native bindings at module import time.
 */
export class ExpoAudioRecorderPort implements AudioRecorderPort {
  private recorder: ExpoAudioRecorderInstance | null = null;
  private statusSubscription: { remove(): void } | null = null;
  private pollInterval: ReturnType<typeof setInterval> | null = null;
  private lastObservedDurationMs = 0;
  private recordingStartedAtMs = 0;
  private readonly listeners = new Set<(status: AudioRecorderStatusSnapshot) => void>();

  async requestPermissions(): Promise<boolean> {
    const ExpoAudio = await import('expo-audio');
    const response = await ExpoAudio.requestRecordingPermissionsAsync();
    return Boolean(response.granted);
  }

  async startRecording(options: RecordingOptions): Promise<void> {
    const validatedOptions = assertSupportedAudioOptions(options);
    const ExpoAudio = await import('expo-audio');
    const { Platform } = await import('react-native');

    await ExpoAudio.setAudioModeAsync({
      allowsRecording: true,
      playsInSilentMode: true,
    });

    const flattenedOptions = flattenRecordingOptionsForPlatform(validatedOptions, Platform.OS);
    const recorder = new ExpoAudio.AudioModule.AudioRecorder(flattenedOptions);
    this.recorder = recorder;
    this.lastObservedDurationMs = 0;
    this.recordingStartedAtMs = 0;

    this.statusSubscription = recorder.addListener('recordingStatusUpdate', (event) => {
      const status = recorder.getStatus();
      if (status.durationMillis > this.lastObservedDurationMs) {
        this.lastObservedDurationMs = status.durationMillis;
      }
      const observedDurationMs =
        status.durationMillis > 0 ? status.durationMillis : this.lastObservedDurationMs;

      this.emitStatus({
        isRecording: status.isRecording,
        durationMs: observedDurationMs,
        meteringDb: status.metering,
        fileSizeBytes: status.fileSize,
        isFinished: event.isFinished,
        hasError: event.hasError,
        error: event.error,
        mediaServicesDidReset: event.mediaServicesDidReset ?? status.mediaServicesDidReset,
      });
    });

    await recorder.prepareToRecordAsync(validatedOptions);
    this.recordingStartedAtMs = Date.now();
    recorder.record({ forDuration: MAX_RECORDING_DURATION_MS / 1000 });

    this.startPolling(recorder);
  }

  async stopRecording(): Promise<StoppedRecordingResult> {
    const recorder = this.recorder;
    if (!recorder) {
      throw new VoiceRecordingError('INVALID_STATE', 'No active audio recorder to stop');
    }

    this.stopPollingAndSubscriptions();

    try {
      const statusBeforeStop = recorder.getStatus();
      if (statusBeforeStop.durationMillis > this.lastObservedDurationMs) {
        this.lastObservedDurationMs = statusBeforeStop.durationMillis;
      }
      await recorder.stop();
      const statusAfterStop = recorder.getStatus();
      const rawUri = statusAfterStop.url ?? recorder.uri ?? statusBeforeStop.url;
      if (!rawUri) {
        throw new VoiceRecordingError(
          'RECORDER_FAILURE',
          'Recorder stopped without producing an output file URI',
        );
      }

      const validUri = assertSupportedAudioUri(rawUri);
      const FileSystem = await import('expo-file-system');
      const outputFile = new FileSystem.File(validUri);
      const fileSize =
        outputFile.exists && outputFile.size > 0
          ? outputFile.size
          : Math.max(statusAfterStop.fileSize, statusBeforeStop.fileSize);

      const reportedDurationMs = Math.max(
        this.lastObservedDurationMs,
        statusBeforeStop.durationMillis,
        statusAfterStop.durationMillis,
      );
      const wallClockElapsedMsFallbackIfZero =
        reportedDurationMs > 0 || this.recordingStartedAtMs === 0
          ? 0
          : Math.max(0, Date.now() - this.recordingStartedAtMs);
      const durationMs = Math.max(reportedDurationMs, wallClockElapsedMsFallbackIfZero);

      return {
        uri: validUri,
        durationMs,
        sizeBytes: fileSize,
        mimeType: CANONICAL_M4A_MIME_TYPE,
      };
    } finally {
      this.recorder = null;
      this.lastObservedDurationMs = 0;
      this.recordingStartedAtMs = 0;
      await this.resetAudioModeSafe();
    }
  }

  async cancelRecording(): Promise<void> {
    const recorder = this.recorder;
    this.stopPollingAndSubscriptions();
    this.recorder = null;
    this.lastObservedDurationMs = 0;
    this.recordingStartedAtMs = 0;

    if (!recorder) {
      return;
    }

    let uriToDelete: string | null = recorder.uri;
    try {
      if (recorder.isRecording) {
        await recorder.stop();
      }
      uriToDelete = recorder.uri ?? uriToDelete;
    } catch {
      // Ignore stop errors during explicit cancel; proceed with best-effort file cleanup.
    } finally {
      await this.resetAudioModeSafe();
    }

    if (uriToDelete) {
      try {
        const FileSystem = await import('expo-file-system');
        const tempFile = new FileSystem.File(uriToDelete);
        if (tempFile.exists) {
          tempFile.delete();
        }
      } catch {
        // Best-effort cleanup of canceled recording artifact.
      }
    }
  }

  subscribeStatus(listener: (status: AudioRecorderStatusSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private startPolling(recorder: ExpoAudioRecorderInstance): void {
    this.stopPollingOnly();
    this.pollInterval = setInterval(() => {
      const status = recorder.getStatus();
      if (status.durationMillis > this.lastObservedDurationMs) {
        this.lastObservedDurationMs = status.durationMillis;
      }
      const observedDurationMs =
        status.durationMillis > 0 ? status.durationMillis : this.lastObservedDurationMs;
      this.emitStatus({
        isRecording: status.isRecording,
        durationMs: observedDurationMs,
        meteringDb: status.metering,
        fileSizeBytes: status.fileSize,
        mediaServicesDidReset: status.mediaServicesDidReset,
      });
    }, EXPO_STATUS_POLL_INTERVAL_MS);
  }

  private stopPollingOnly(): void {
    if (this.pollInterval !== null) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
  }

  private stopPollingAndSubscriptions(): void {
    this.stopPollingOnly();
    if (this.statusSubscription !== null) {
      this.statusSubscription.remove();
      this.statusSubscription = null;
    }
  }

  private emitStatus(status: AudioRecorderStatusSnapshot): void {
    for (const listener of this.listeners) {
      listener(status);
    }
  }

  private async resetAudioModeSafe(): Promise<void> {
    try {
      const ExpoAudio = await import('expo-audio');
      await ExpoAudio.setAudioModeAsync({
        allowsRecording: false,
        playsInSilentMode: true,
      });
    } catch {
      // Best-effort audio session reset.
    }
  }
}

export interface InMemoryRecorderConfig {
  readonly permissionGranted?: boolean | undefined;
  readonly defaultOutputUri?: string | undefined;
  readonly defaultStopDurationMs?: number | undefined;
  readonly defaultStopSizeBytes?: number | undefined;
}

/**
 * Deterministic in-memory `AudioRecorderPort` for Vitest tests.
 */
export class InMemoryAudioRecorderPort implements AudioRecorderPort {
  permissionGranted: boolean;
  defaultOutputUri: string;
  defaultStopDurationMs: number;
  defaultStopSizeBytes: number;
  startError: Error | null = null;
  stopError: Error | null = null;

  active = false;
  lastOptions: RecordingOptions | null = null;
  startCalls = 0;
  stopCalls = 0;
  cancelCalls = 0;
  readonly deletedUris: string[] = [];

  private currentDurationMs = 0;
  private currentSizeBytes = 0;
  private currentOutputUri: string;
  private nextStopOverride: Partial<StoppedRecordingResult> | null = null;
  private readonly listeners = new Set<(status: AudioRecorderStatusSnapshot) => void>();

  constructor(config: InMemoryRecorderConfig = {}) {
    this.permissionGranted = config.permissionGranted ?? true;
    this.defaultOutputUri = config.defaultOutputUri ?? 'file:///app-sandbox/tmp/recording-001.m4a';
    this.defaultStopDurationMs = config.defaultStopDurationMs ?? 3_500;
    this.defaultStopSizeBytes = config.defaultStopSizeBytes ?? 21_000;
    this.currentOutputUri = this.defaultOutputUri;
  }

  async requestPermissions(): Promise<boolean> {
    return this.permissionGranted;
  }

  async startRecording(options: RecordingOptions): Promise<void> {
    assertSupportedAudioOptions(options);
    if (this.startError !== null) {
      throw this.startError;
    }
    this.startCalls += 1;
    this.active = true;
    this.lastOptions = options;
    this.currentDurationMs = 0;
    this.currentSizeBytes = 0;
    this.currentOutputUri = this.defaultOutputUri;
  }

  setNextStopResult(override: Partial<StoppedRecordingResult>): void {
    this.nextStopOverride = override;
  }

  simulateStatus(status: Partial<AudioRecorderStatusSnapshot>): void {
    if (status.durationMs !== undefined) {
      this.currentDurationMs = status.durationMs;
    }
    if (status.fileSizeBytes !== undefined) {
      this.currentSizeBytes = status.fileSizeBytes;
    }
    const snapshot: AudioRecorderStatusSnapshot = {
      isRecording: status.isRecording ?? this.active,
      durationMs: status.durationMs ?? this.currentDurationMs,
      meteringDb: status.meteringDb,
      fileSizeBytes: status.fileSizeBytes ?? this.currentSizeBytes,
      isFinished: status.isFinished,
      hasError: status.hasError,
      error: status.error,
      mediaServicesDidReset: status.mediaServicesDidReset,
    };
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  async stopRecording(): Promise<StoppedRecordingResult> {
    this.stopCalls += 1;
    if (!this.active) {
      throw new VoiceRecordingError('INVALID_STATE', 'InMemoryAudioRecorderPort is not recording');
    }
    this.active = false;
    if (this.stopError !== null) {
      throw this.stopError;
    }
    const override = this.nextStopOverride;
    this.nextStopOverride = null;

    const uri = override?.uri ?? this.currentOutputUri;
    const durationMs =
      override?.durationMs ??
      (this.currentDurationMs > 0 ? this.currentDurationMs : this.defaultStopDurationMs);
    const sizeBytes =
      override?.sizeBytes ??
      (this.currentSizeBytes > 0 ? this.currentSizeBytes : this.defaultStopSizeBytes);

    return {
      uri,
      durationMs,
      sizeBytes,
      mimeType: override?.mimeType ?? CANONICAL_M4A_MIME_TYPE,
    };
  }

  async cancelRecording(): Promise<void> {
    this.cancelCalls += 1;
    if (this.active) {
      this.active = false;
      this.deletedUris.push(this.currentOutputUri);
    }
    this.currentDurationMs = 0;
    this.currentSizeBytes = 0;
  }

  subscribeStatus(listener: (status: AudioRecorderStatusSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export type VoiceRecorderState = 'idle' | 'starting' | 'recording' | 'stopping' | 'error';

export interface VoiceRecordingSnapshot {
  readonly state: VoiceRecorderState;
  readonly isRecording: boolean;
  readonly elapsedMs: number;
  readonly formattedElapsed: string;
  readonly meteringLevels: readonly number[];
  readonly errorMessage: string | null;
}

export type VoiceStartResult =
  | { readonly started: true }
  | {
      readonly started: false;
      readonly reason: 'permission_denied' | 'already_active' | 'error';
      readonly errorMessage?: string | undefined;
    };

export type VoiceStopResult =
  | {
      readonly status: 'completed';
      readonly uri: string;
      readonly durationMs: number;
      readonly sizeBytes: number;
      readonly mimeType: string;
      readonly autoStopped: boolean;
    }
  | {
      readonly status: 'discarded_too_short';
      readonly durationMs: number;
    }
  | {
      readonly status: 'rejected_too_large';
      readonly sizeBytes: number;
      readonly errorMessage: string;
    }
  | {
      readonly status: 'noop';
    }
  | {
      readonly status: 'error';
      readonly errorMessage: string;
    };

export interface VoiceRecordingControllerOptions {
  readonly port: AudioRecorderPort;
  readonly recordingOptions?: RecordingOptions | undefined;
  readonly minDurationMs?: number | undefined;
  readonly maxDurationMs?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly meterBarCount?: number | undefined;
  readonly deleteTempFile?: ((uri: string) => Promise<void>) | undefined;
  readonly onAutoStopFeedback?: (() => void | Promise<void>) | undefined;
  readonly onAutoStop?: ((result: VoiceStopResult) => void | Promise<void>) | undefined;
  readonly onStateChange?: ((snapshot: VoiceRecordingSnapshot) => void) | undefined;
}

/**
 * Pure/injectable state machine for senior-friendly Tap-to-Start / Tap-to-Stop `.m4a` recording.
 * Enforces:
 * - Canonical `.m4a` AAC-LC options (explicitly rejecting `.opus`, `.ogg`, `.3gp`, `.amr`)
 * - `< 1.0s` micro-tap discard guard
 * - `60s` automatic stop with feedback hook
 * - `<= 1 MB` client file size cap
 * - Clean `AppState` / phone-call interruption finalization
 */
export class VoiceRecordingController {
  private readonly port: AudioRecorderPort;
  private readonly recordingOptions: RecordingOptions;
  private readonly minDurationMs: number;
  private readonly maxDurationMs: number;
  private readonly maxBytes: number;
  private readonly meterBarCount: number;
  private readonly deleteTempFile?: ((uri: string) => Promise<void>) | undefined;
  private readonly onAutoStopFeedback?: (() => void | Promise<void>) | undefined;
  private readonly onAutoStop?: ((result: VoiceStopResult) => void | Promise<void>) | undefined;
  private readonly onStateChange?: ((snapshot: VoiceRecordingSnapshot) => void) | undefined;

  private readonly subscribers = new Set<(snapshot: VoiceRecordingSnapshot) => void>();
  private unsubscribePortStatus: (() => void) | null = null;
  private maxDurationTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlightStop: Promise<VoiceStopResult> | null = null;
  private startSequence = 0;
  private lastObservedElapsedMs = 0;
  private startedAtMs = 0;

  private snapshot: VoiceRecordingSnapshot;

  constructor(options: VoiceRecordingControllerOptions) {
    this.port = options.port;
    this.recordingOptions = assertSupportedAudioOptions(
      options.recordingOptions ?? CANONICAL_M4A_RECORDING_OPTIONS,
    );
    this.minDurationMs = options.minDurationMs ?? MIN_RECORDING_DURATION_MS;
    this.maxDurationMs = options.maxDurationMs ?? MAX_RECORDING_DURATION_MS;
    this.maxBytes = options.maxBytes ?? MAX_CLIENT_AUDIO_BYTES;
    this.meterBarCount = options.meterBarCount ?? DEFAULT_METER_BAR_COUNT;
    this.deleteTempFile = options.deleteTempFile;
    this.onAutoStopFeedback = options.onAutoStopFeedback;
    this.onAutoStop = options.onAutoStop;
    this.onStateChange = options.onStateChange;

    this.snapshot = this.createIdleSnapshot(null);
  }

  getSnapshot(): VoiceRecordingSnapshot {
    return this.snapshot;
  }

  subscribe(listener: (snapshot: VoiceRecordingSnapshot) => void): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  async toggle(): Promise<VoiceStartResult | VoiceStopResult> {
    if (this.snapshot.state === 'recording' || this.snapshot.state === 'starting') {
      return this.stop();
    }
    return this.start();
  }

  async start(): Promise<VoiceStartResult> {
    if (
      this.snapshot.state === 'starting' ||
      this.snapshot.state === 'recording' ||
      this.snapshot.state === 'stopping'
    ) {
      return { started: false, reason: 'already_active' };
    }

    assertSupportedAudioOptions(this.recordingOptions);
    this.startSequence += 1;
    const currentSequence = this.startSequence;

    this.updateSnapshot({
      state: 'starting',
      isRecording: false,
      elapsedMs: 0,
      formattedElapsed: formatRecordingDuration(0),
      meteringLevels: this.createZeroMeterBars(),
      errorMessage: null,
    });

    try {
      const granted = await this.port.requestPermissions();
      if (currentSequence !== this.startSequence) {
        return { started: false, reason: 'error', errorMessage: 'Recording start was cancelled' };
      }

      if (!granted) {
        const message = 'Microphone permission is required to record a voice note.';
        this.updateSnapshot(this.createErrorSnapshot(message));
        return { started: false, reason: 'permission_denied', errorMessage: message };
      }

      this.clearStatusAndTimer();
      this.unsubscribePortStatus = this.port.subscribeStatus((status) => {
        this.handlePortStatus(status);
      });

      await this.port.startRecording(this.recordingOptions);
      if (currentSequence !== this.startSequence) {
        await this.port.cancelRecording();
        this.clearStatusAndTimer();
        return { started: false, reason: 'error', errorMessage: 'Recording start was cancelled' };
      }

      this.lastObservedElapsedMs = 0;
      this.startedAtMs = Date.now();
      this.maxDurationTimer = setTimeout(() => {
        void this.triggerAutoStop();
      }, this.maxDurationMs);

      this.updateSnapshot({
        state: 'recording',
        isRecording: true,
        elapsedMs: 0,
        formattedElapsed: formatRecordingDuration(0),
        meteringLevels: this.createZeroMeterBars(),
        errorMessage: null,
      });

      return { started: true };
    } catch (error) {
      this.clearStatusAndTimer();
      this.lastObservedElapsedMs = 0;
      this.startedAtMs = 0;
      if (error instanceof VoiceRecordingError && error.code === 'FORBIDDEN_AUDIO_FORMAT') {
        throw error;
      }
      const message =
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : 'Could not start voice recording. Please try again.';
      this.updateSnapshot(this.createErrorSnapshot(message));
      return { started: false, reason: 'error', errorMessage: message };
    }
  }

  async stop(): Promise<VoiceStopResult> {
    if (this.snapshot.state === 'starting') {
      await this.cancel();
      return { status: 'noop' };
    }
    if (this.inFlightStop !== null) {
      return this.inFlightStop;
    }
    if (this.snapshot.state !== 'recording') {
      return { status: 'noop' };
    }
    return this.finalizeRecording(false);
  }

  /**
   * Cleanly finalizes an active recording when `AppState` backgrounds or a phone call
   * interrupts audio focus, preserving the `.m4a` (`moov` atom intact) if `>= 1.0s`.
   */
  async handleInterruption(): Promise<VoiceStopResult> {
    if (this.inFlightStop !== null) {
      return { status: 'noop' };
    }
    if (this.snapshot.state !== 'recording') {
      return { status: 'noop' };
    }
    return this.finalizeRecording(false);
  }

  async cancel(): Promise<void> {
    this.startSequence += 1;
    this.clearStatusAndTimer();
    this.lastObservedElapsedMs = 0;
    this.startedAtMs = 0;

    if (this.inFlightStop !== null) {
      try {
        const result = await this.inFlightStop;
        if (result.status === 'completed') {
          await this.safeDeleteTempFile(result.uri);
        }
      } catch {
        // Ignore errors while cancelling an in-flight stop.
      }
    }

    try {
      await this.port.cancelRecording();
    } catch {
      // Best-effort cancel cleanup.
    }

    this.updateSnapshot(this.createIdleSnapshot(null));
  }

  dispose(): void {
    this.startSequence += 1;
    this.clearStatusAndTimer();
    this.lastObservedElapsedMs = 0;
    this.startedAtMs = 0;
    this.subscribers.clear();
  }

  private handlePortStatus(status: AudioRecorderStatusSnapshot): void {
    if (this.snapshot.state !== 'recording' || this.inFlightStop !== null) {
      return;
    }

    if (status.mediaServicesDidReset || status.hasError) {
      void this.handleInterruption();
      return;
    }

    if (status.durationMs > this.lastObservedElapsedMs) {
      this.lastObservedElapsedMs = status.durationMs;
    }
    const observedElapsedMs =
      status.durationMs > 0 ? status.durationMs : this.lastObservedElapsedMs;
    const elapsedMs = Math.max(0, Math.min(this.maxDurationMs, observedElapsedMs));
    const nextLevel = normalizeMeteringDb(status.meteringDb);
    const nextBars = [...this.snapshot.meteringLevels.slice(1), nextLevel];

    this.updateSnapshot({
      state: 'recording',
      isRecording: status.isRecording,
      elapsedMs,
      formattedElapsed: formatRecordingDuration(elapsedMs),
      meteringLevels: nextBars,
      errorMessage: null,
    });

    if (status.isFinished || observedElapsedMs >= this.maxDurationMs) {
      void this.triggerAutoStop();
    }
  }

  private async triggerAutoStop(): Promise<VoiceStopResult> {
    const result = await this.finalizeRecording(true);
    if (this.onAutoStop && result.status !== 'noop') {
      try {
        await this.onAutoStop(result);
      } catch {
        // Never allow UI auto-stop callback errors to corrupt controller state.
      }
    }
    return result;
  }

  private finalizeRecording(isAutoStop: boolean): Promise<VoiceStopResult> {
    if (this.inFlightStop !== null) {
      return this.inFlightStop;
    }

    const task = (async (): Promise<VoiceStopResult> => {
      this.startSequence += 1;
      this.clearStatusAndTimer();

      this.updateSnapshot({
        ...this.snapshot,
        state: 'stopping',
        isRecording: false,
      });

      try {
        const stopped = await this.port.stopRecording();
        assertSupportedAudioUri(stopped.uri);

        const wallClockElapsedMsFallbackIfZero =
          stopped.durationMs > 0 || this.startedAtMs === 0
            ? 0
            : Math.max(0, Date.now() - this.startedAtMs);
        const effectiveDurationMs = Math.max(
          stopped.durationMs,
          this.lastObservedElapsedMs,
          wallClockElapsedMsFallbackIfZero,
        );

        if (effectiveDurationMs < this.minDurationMs) {
          await this.safeDeleteTempFile(stopped.uri);
          this.updateSnapshot(this.createIdleSnapshot(null));
          return {
            status: 'discarded_too_short',
            durationMs: effectiveDurationMs,
          };
        }

        if (stopped.sizeBytes > this.maxBytes) {
          await this.safeDeleteTempFile(stopped.uri);
          const actualKb = Math.ceil(stopped.sizeBytes / 1024);
          const limitMb = Math.round(this.maxBytes / 1_048_576);
          const errorMessage = `Voice recording (${String(actualKb)} KB) exceeds the ${String(limitMb)} MB limit. Please record a shorter note.`;
          this.updateSnapshot(this.createErrorSnapshot(errorMessage));
          return {
            status: 'rejected_too_large',
            sizeBytes: stopped.sizeBytes,
            errorMessage,
          };
        }

        if (isAutoStop) {
          await this.safeInvokeAutoStopFeedback();
        }

        this.updateSnapshot(this.createIdleSnapshot(null));
        return {
          status: 'completed',
          uri: stopped.uri,
          durationMs: effectiveDurationMs,
          sizeBytes: stopped.sizeBytes,
          mimeType: stopped.mimeType,
          autoStopped: isAutoStop,
        };
      } catch (error) {
        if (error instanceof VoiceRecordingError && error.code === 'FORBIDDEN_AUDIO_FORMAT') {
          this.updateSnapshot(this.createErrorSnapshot(error.message));
          throw error;
        }
        const errorMessage =
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : 'Could not save voice recording. Please try again.';
        this.updateSnapshot(this.createErrorSnapshot(errorMessage));
        return {
          status: 'error',
          errorMessage,
        };
      } finally {
        this.inFlightStop = null;
        this.lastObservedElapsedMs = 0;
        this.startedAtMs = 0;
      }
    })();

    this.inFlightStop = task;
    return task;
  }

  private async safeDeleteTempFile(uri: string): Promise<void> {
    if (!this.deleteTempFile) {
      return;
    }
    try {
      await this.deleteTempFile(uri);
    } catch {
      // Best-effort temp file cleanup.
    }
  }

  private async safeInvokeAutoStopFeedback(): Promise<void> {
    if (!this.onAutoStopFeedback) {
      return;
    }
    try {
      await this.onAutoStopFeedback();
    } catch {
      // Feedback errors (e.g. haptics disabled) must not block recording finalization.
    }
  }

  private clearStatusAndTimer(): void {
    if (this.maxDurationTimer !== null) {
      clearTimeout(this.maxDurationTimer);
      this.maxDurationTimer = null;
    }
    if (this.unsubscribePortStatus !== null) {
      this.unsubscribePortStatus();
      this.unsubscribePortStatus = null;
    }
  }

  private createZeroMeterBars(): number[] {
    return Array.from({ length: this.meterBarCount }, () => 0);
  }

  private createIdleSnapshot(errorMessage: string | null): VoiceRecordingSnapshot {
    return {
      state: 'idle',
      isRecording: false,
      elapsedMs: 0,
      formattedElapsed: formatRecordingDuration(0),
      meteringLevels: this.createZeroMeterBars(),
      errorMessage,
    };
  }

  private createErrorSnapshot(errorMessage: string): VoiceRecordingSnapshot {
    return {
      state: 'error',
      isRecording: false,
      elapsedMs: 0,
      formattedElapsed: formatRecordingDuration(0),
      meteringLevels: this.createZeroMeterBars(),
      errorMessage,
    };
  }

  private updateSnapshot(next: VoiceRecordingSnapshot): void {
    this.snapshot = next;
    this.onStateChange?.(next);
    for (const subscriber of this.subscribers) {
      subscriber(next);
    }
  }
}
