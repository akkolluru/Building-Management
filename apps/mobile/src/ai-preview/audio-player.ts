import type { AudioPlayer, AudioStatus, createAudioPlayer } from 'expo-audio';

export interface AudioPlaybackStatus {
  isLoaded: boolean;
  isPlaying: boolean;
  positionMs: number;
  durationMs: number;
  didJustFinish: boolean;
  error: string | null;
}

export type AudioStatusListener = (status: AudioPlaybackStatus) => void;

export interface AudioPlayerPort {
  load(uri: string): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  stop(): Promise<void>;
  release(): Promise<void>;
  subscribeStatus(listener: AudioStatusListener): () => void;
}

export const INITIAL_AUDIO_PLAYBACK_STATUS: AudioPlaybackStatus = {
  isLoaded: false,
  isPlaying: false,
  positionMs: 0,
  durationMs: 0,
  didJustFinish: false,
  error: null,
};

/**
 * Formats milliseconds into a senior-friendly `MM:SS` duration string.
 * Clamps negative/non-finite values to `00:00`.
 */
export function formatAudioDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return '00:00';
  }
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function secondsToMs(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return 0;
  }
  return Math.round(seconds * 1000);
}

export interface ExpoAudioModuleLike {
  createAudioPlayer: typeof createAudioPlayer;
}

export type ExpoAudioModuleLoader = () => Promise<ExpoAudioModuleLike>;

/**
 * Production `AudioPlayerPort` backed by `expo-audio`.
 * Dynamically imports `expo-audio` inside `load()` so Vitest/Node test runs never
 * evaluate React Native native modules.
 */
export class ExpoAudioPlayerPort implements AudioPlayerPort {
  private readonly loadExpoAudio: ExpoAudioModuleLoader;
  private player: AudioPlayer | null = null;
  private statusSubscription: { remove(): void } | null = null;
  private readonly listeners = new Set<AudioStatusListener>();
  private status: AudioPlaybackStatus = { ...INITIAL_AUDIO_PLAYBACK_STATUS };
  private loadGeneration = 0;

  constructor(loadExpoAudio: ExpoAudioModuleLoader = () => import('expo-audio')) {
    this.loadExpoAudio = loadExpoAudio;
  }

  private emit(next: AudioPlaybackStatus): void {
    this.status = next;
    for (const listener of this.listeners) {
      listener(next);
    }
  }

  private detachCurrentPlayer(): void {
    if (this.statusSubscription) {
      this.statusSubscription.remove();
      this.statusSubscription = null;
    }
    if (this.player) {
      this.player.remove();
      this.player = null;
    }
  }

  private mapExpoStatus(raw: AudioStatus): AudioPlaybackStatus {
    return {
      isLoaded: raw.isLoaded,
      isPlaying: raw.playing,
      positionMs: secondsToMs(raw.currentTime),
      durationMs: secondsToMs(raw.duration),
      didJustFinish: raw.didJustFinish,
      error: null,
    };
  }

  async load(uri: string): Promise<void> {
    const trimmed = uri.trim();
    if (trimmed.length === 0) {
      throw new Error('Audio URI must be a non-empty string.');
    }

    const generation = ++this.loadGeneration;
    this.detachCurrentPlayer();
    this.emit({ ...INITIAL_AUDIO_PLAYBACK_STATUS });

    const ExpoAudio = await this.loadExpoAudio();
    if (generation !== this.loadGeneration) {
      return;
    }

    const player = ExpoAudio.createAudioPlayer({ uri: trimmed }, { updateInterval: 250 });
    if (generation !== this.loadGeneration) {
      player.remove();
      return;
    }

    this.player = player;

    this.statusSubscription = player.addListener('playbackStatusUpdate', (rawStatus) => {
      this.emit(this.mapExpoStatus(rawStatus));
    });

    this.emit({
      isLoaded: player.isLoaded,
      isPlaying: player.playing,
      positionMs: secondsToMs(player.currentTime),
      durationMs: secondsToMs(player.duration),
      didJustFinish: false,
      error: null,
    });
  }

  async play(): Promise<void> {
    if (!this.player) {
      throw new Error('Cannot play audio before load(uri) has been called.');
    }
    if (this.status.didJustFinish) {
      await this.player.seekTo(0);
    }
    this.player.play();
    this.emit({
      ...this.status,
      isPlaying: true,
      didJustFinish: false,
      error: null,
    });
  }

  async pause(): Promise<void> {
    if (!this.player) {
      return;
    }
    this.player.pause();
    this.emit({
      ...this.status,
      isPlaying: false,
    });
  }

  async stop(): Promise<void> {
    if (!this.player) {
      return;
    }
    this.player.pause();
    await this.player.seekTo(0);
    this.emit({
      ...this.status,
      isPlaying: false,
      positionMs: 0,
      didJustFinish: false,
    });
  }

  async release(): Promise<void> {
    this.loadGeneration += 1;
    this.detachCurrentPlayer();
    this.emit({ ...INITIAL_AUDIO_PLAYBACK_STATUS });
  }

  subscribeStatus(listener: AudioStatusListener): () => void {
    this.listeners.add(listener);
    listener(this.status);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export interface InMemoryAudioPlayerOptions {
  defaultDurationMs?: number | undefined;
  failOnLoad?: boolean | undefined;
  failOnPlay?: boolean | undefined;
}

/**
 * Deterministic in-memory `AudioPlayerPort` for Vitest unit & integration tests.
 */
export class InMemoryAudioPlayerPort implements AudioPlayerPort {
  private readonly defaultDurationMs: number;
  private readonly failOnLoad: boolean;
  private readonly failOnPlay: boolean;
  private readonly listeners = new Set<AudioStatusListener>();
  private loadedUri: string | null = null;
  private releasedCount = 0;
  private status: AudioPlaybackStatus = { ...INITIAL_AUDIO_PLAYBACK_STATUS };

  constructor(options: InMemoryAudioPlayerOptions = {}) {
    this.defaultDurationMs = options.defaultDurationMs ?? 15_000;
    this.failOnLoad = options.failOnLoad ?? false;
    this.failOnPlay = options.failOnPlay ?? false;
  }

  private emit(next: AudioPlaybackStatus): void {
    this.status = next;
    for (const listener of this.listeners) {
      listener(next);
    }
  }

  getLoadedUri(): string | null {
    return this.loadedUri;
  }

  getReleasedCount(): number {
    return this.releasedCount;
  }

  getStatus(): AudioPlaybackStatus {
    return { ...this.status };
  }

  async load(uri: string): Promise<void> {
    const trimmed = uri.trim();
    if (trimmed.length === 0) {
      throw new Error('Audio URI must be a non-empty string.');
    }
    if (this.failOnLoad) {
      const errMsg = 'Failed to load local audio file.';
      this.emit({
        ...INITIAL_AUDIO_PLAYBACK_STATUS,
        error: errMsg,
      });
      throw new Error(errMsg);
    }

    this.loadedUri = trimmed;
    this.emit({
      isLoaded: true,
      isPlaying: false,
      positionMs: 0,
      durationMs: this.defaultDurationMs,
      didJustFinish: false,
      error: null,
    });
  }

  async play(): Promise<void> {
    if (!this.status.isLoaded) {
      throw new Error('Cannot play audio before load(uri) has been called.');
    }
    if (this.failOnPlay) {
      const errMsg = 'Audio playback failed.';
      this.emit({
        ...this.status,
        isPlaying: false,
        error: errMsg,
      });
      throw new Error(errMsg);
    }
    const nextPos = this.status.didJustFinish ? 0 : this.status.positionMs;
    this.emit({
      ...this.status,
      isPlaying: true,
      positionMs: nextPos,
      didJustFinish: false,
      error: null,
    });
  }

  async pause(): Promise<void> {
    if (!this.status.isLoaded) {
      return;
    }
    this.emit({
      ...this.status,
      isPlaying: false,
    });
  }

  async stop(): Promise<void> {
    if (!this.status.isLoaded) {
      return;
    }
    this.emit({
      ...this.status,
      isPlaying: false,
      positionMs: 0,
      didJustFinish: false,
    });
  }

  async release(): Promise<void> {
    this.loadedUri = null;
    this.releasedCount += 1;
    this.emit({ ...INITIAL_AUDIO_PLAYBACK_STATUS });
  }

  subscribeStatus(listener: AudioStatusListener): () => void {
    this.listeners.add(listener);
    listener(this.status);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Test helper to advance simulated playback position. */
  advancePositionMs(deltaMs: number): void {
    if (!this.status.isLoaded) {
      return;
    }
    const nextPos = Math.min(this.status.durationMs, Math.max(0, this.status.positionMs + deltaMs));
    const finished = nextPos >= this.status.durationMs && this.status.durationMs > 0;
    this.emit({
      ...this.status,
      positionMs: nextPos,
      isPlaying: finished ? false : this.status.isPlaying,
      didJustFinish: finished,
    });
  }

  /** Test helper to simulate audio reaching end of clip. */
  simulateFinish(): void {
    if (!this.status.isLoaded) {
      return;
    }
    this.emit({
      ...this.status,
      positionMs: this.status.durationMs,
      isPlaying: false,
      didJustFinish: true,
    });
  }
}
