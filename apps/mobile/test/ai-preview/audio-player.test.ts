import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  type AudioPlaybackStatus,
  type ExpoAudioModuleLike,
  ExpoAudioPlayerPort,
  formatAudioDuration,
  InlineAudioReplayBar,
  InMemoryAudioPlayerPort,
} from '../../src/ai-preview/index.js';

describe('formatAudioDuration', () => {
  it('formats milliseconds into zero-padded MM:SS strings', () => {
    expect(formatAudioDuration(0)).toBe('00:00');
    expect(formatAudioDuration(-500)).toBe('00:00');
    expect(formatAudioDuration(Number.NaN)).toBe('00:00');
    expect(formatAudioDuration(5_000)).toBe('00:05');
    expect(formatAudioDuration(65_000)).toBe('01:05');
    expect(formatAudioDuration(125_999)).toBe('02:05');
  });
});

describe('InMemoryAudioPlayerPort', () => {
  it('supports load, play, advance, pause, stop, finish replay, and release lifecycle', async () => {
    const player = new InMemoryAudioPlayerPort({ defaultDurationMs: 20_000 });
    const observed: AudioPlaybackStatus[] = [];
    const unsubscribe = player.subscribeStatus((status) => {
      observed.push(status);
    });

    await player.load('file:///app-sandbox/documents/pending_drafts/u1/draft-1.m4a');
    expect(player.getLoadedUri()).toBe(
      'file:///app-sandbox/documents/pending_drafts/u1/draft-1.m4a',
    );
    expect(player.getStatus()).toMatchObject({
      isLoaded: true,
      isPlaying: false,
      positionMs: 0,
      durationMs: 20_000,
    });

    await player.play();
    expect(player.getStatus().isPlaying).toBe(true);

    player.advancePositionMs(7_500);
    expect(player.getStatus().positionMs).toBe(7_500);

    await player.pause();
    expect(player.getStatus().isPlaying).toBe(false);
    expect(player.getStatus().positionMs).toBe(7_500);

    await player.stop();
    expect(player.getStatus().isPlaying).toBe(false);
    expect(player.getStatus().positionMs).toBe(0);

    await player.play();
    player.simulateFinish();
    expect(player.getStatus()).toMatchObject({
      isPlaying: false,
      didJustFinish: true,
      positionMs: 20_000,
    });

    // Replaying after finish restarts from 0
    await player.play();
    expect(player.getStatus()).toMatchObject({
      isPlaying: true,
      didJustFinish: false,
      positionMs: 0,
    });

    await player.release();
    expect(player.getLoadedUri()).toBeNull();
    expect(player.getReleasedCount()).toBe(1);
    expect(player.getStatus().isLoaded).toBe(false);

    unsubscribe();
    expect(observed.length).toBeGreaterThanOrEqual(8);
  });

  it('rejects play before load and propagates configured load/play errors', async () => {
    const unloaded = new InMemoryAudioPlayerPort();
    await expect(unloaded.play()).rejects.toThrow(/before load/i);

    const failingLoad = new InMemoryAudioPlayerPort({ failOnLoad: true });
    await expect(failingLoad.load('file:///bad.m4a')).rejects.toThrow(/Failed to load/i);
    expect(failingLoad.getStatus().error).toBe('Failed to load local audio file.');

    const failingPlay = new InMemoryAudioPlayerPort({ failOnPlay: true });
    await failingPlay.load('file:///ok.m4a');
    await expect(failingPlay.play()).rejects.toThrow(/Audio playback failed/i);
    expect(failingPlay.getStatus().error).toBe('Audio playback failed.');
  });
});

describe('InlineAudioReplayBar component contract', () => {
  it('constructs with a valid audioUri and cleanly supports null audioUri', () => {
    const player = new InMemoryAudioPlayerPort();
    const withAudio = React.createElement(InlineAudioReplayBar, {
      audioUri: 'file:///app-sandbox/documents/pending_drafts/u1/d1.m4a',
      audioPlayer: player,
      testID: 'replay-bar',
    });
    expect(withAudio.props.audioUri).toContain('d1.m4a');

    const withoutAudio = React.createElement(InlineAudioReplayBar, {
      audioUri: null,
      audioPlayer: player,
      testID: 'replay-bar-disabled',
    });
    expect(withoutAudio.props.audioUri).toBeNull();
  });
});

describe('ExpoAudioPlayerPort async load/release race safety', () => {
  it('aborts stale load() if release() is called while dynamic import is in flight', async () => {
    let resolveImport!: (mod: {
      createAudioPlayer: ReturnType<typeof vi.fn>;
    }) => void;
    const deferredImport = new Promise<{
      createAudioPlayer: ReturnType<typeof vi.fn>;
    }>((resolve) => {
      resolveImport = resolve;
    });

    const createAudioPlayerMock = vi.fn();
    const port = new ExpoAudioPlayerPort(
      () => deferredImport as unknown as Promise<ExpoAudioModuleLike>,
    );

    const loadPromise = port.load('file:///app-sandbox/documents/pending_drafts/u1/d1.m4a');
    await port.release();

    resolveImport({ createAudioPlayer: createAudioPlayerMock });
    await loadPromise;

    expect(createAudioPlayerMock).not.toHaveBeenCalled();
    await expect(port.play()).rejects.toThrow(/before load/i);
  });
});
