import { MAX_TEXT_INPUT_CHARS } from '@repo/shared';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  DocumentFileStore,
  InMemoryFileSystemPort,
  InMemorySqliteExecutor,
  MobileStorageService,
} from '../../src/storage/index.js';
import { MIN_TOUCH_TARGET_DP } from '../../src/ui/index.js';
import {
  InMemoryAudioFileCopierPort,
  InMemoryAudioRecorderPort,
  TreasurerCaptureHome,
  TreasurerCaptureHomeView,
  VoiceRecordingController,
  formatTextCharacterCounter,
  persistVoiceStopResult,
  resolveAudioBarHeight,
  resolveMicButtonLabel,
  resolveTextSubmitLabel,
  type VoiceRecordingSnapshot,
} from '../../src/voice/index.js';

interface ElementNode {
  type: unknown;
  props: Record<string, unknown>;
}

function collectElements(node: unknown, out: ElementNode[] = []): ElementNode[] {
  if (node === null || node === undefined || typeof node !== 'object') {
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      collectElements(item, out);
    }
    return out;
  }
  if (React.isValidElement(node)) {
    const props = node.props as Record<string, unknown>;
    out.push({ type: node.type, props });
    if (typeof node.type === 'function') {
      const rendered = (node.type as (p: Record<string, unknown>) => unknown)(props);
      collectElements(rendered, out);
    } else if (props.children !== undefined) {
      collectElements(props.children, out);
    }
  }
  return out;
}

function findByTestId(elements: readonly ElementNode[], testID: string): ElementNode | undefined {
  return elements.find((el) => el.props.testID === testID);
}

function collectText(node: unknown): string[] {
  if (typeof node === 'string' || typeof node === 'number') {
    return [String(node)];
  }
  if (node === null || node === undefined || typeof node !== 'object') {
    return [];
  }
  if (Array.isArray(node)) {
    return node.flatMap((child) => collectText(child));
  }
  const el = node as Partial<ElementNode>;
  return collectText(el.props?.children);
}

function makeSnapshot(overrides: Partial<VoiceRecordingSnapshot> = {}): VoiceRecordingSnapshot {
  return {
    state: 'idle',
    isRecording: false,
    elapsedMs: 0,
    formattedElapsed: '00:00',
    meteringLevels: Array.from({ length: 16 }, () => 0),
    errorMessage: null,
    ...overrides,
  };
}

describe('MOB-10 TreasurerCaptureHomeView UI & senior accessibility', () => {
  it('renders Tap-to-Start mic button (not Hold-to-Record), timer, level bars, text box, and 1-tap Enter Manually', () => {
    const onToggleRecording = vi.fn();
    const onCancelRecording = vi.fn();
    const onChangeText = vi.fn();
    const onSubmitText = vi.fn();
    const onOpenManualForm = vi.fn();

    const tree = TreasurerCaptureHomeView({
      recordingSnapshot: makeSnapshot(),
      textInput: '',
      isOnline: true,
      onToggleRecording,
      onCancelRecording,
      onChangeText,
      onSubmitText,
      onOpenManualForm,
      testID: 'treasurer-capture-home',
    });

    const elements = collectElements(tree);

    // Offline banner is hidden when online
    expect(findByTestId(elements, 'capture-offline-banner')).toBeUndefined();

    // Giant Tap-to-Start mic button uses onPress only (no onPressIn/onPressOut hold-to-record)
    const micBtn = findByTestId(elements, 'voice-capture-mic-btn');
    expect(micBtn).toBeDefined();
    expect(micBtn?.props.onPress).toBe(onToggleRecording);
    expect(micBtn?.props.onPressIn).toBeUndefined();
    expect(micBtn?.props.onPressOut).toBeUndefined();
    expect(micBtn?.props.accessibilityLabel).toBe('Tap to Record Voice Note');

    // Touch target >= 48dp
    const styleFn = micBtn?.props.style as ((arg: { pressed: boolean }) => unknown[]) | undefined;
    expect(typeof styleFn).toBe('function');
    const resolvedStyles = (styleFn?.({ pressed: false }) ?? []).filter(
      (s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'),
    );
    const micMinHeight = resolvedStyles.find((s) => typeof s.minHeight === 'number')?.minHeight as number;
    expect(micMinHeight).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_DP);

    // Timer & audio bars
    const timer = findByTestId(elements, 'voice-capture-timer');
    expect(collectText(timer)).toEqual(['00:00 / 01:00']);

    const barsContainer = findByTestId(elements, 'voice-capture-level-bars');
    expect(Array.isArray(barsContainer?.props.children)).toBe(true);
    expect((barsContainer?.props.children as unknown[]).length).toBe(16);

    // Cancel button hidden while idle
    expect(findByTestId(elements, 'voice-capture-cancel-btn')).toBeUndefined();

    // Text mode & character counter
    const textInputEl = findByTestId(elements, 'text-capture-input');
    expect(textInputEl).toBeDefined();
    const counterEl = findByTestId(elements, 'text-capture-counter');
    expect(collectText(counterEl)).toEqual([`0 / ${String(MAX_TEXT_INPUT_CHARS)} characters`]);

    const submitTextBtn = findByTestId(elements, 'text-capture-submit-btn');
    expect(submitTextBtn?.props.label).toBe('Parse Note');
    expect(submitTextBtn?.props.disabled).toBe(true);

    // 1-tap Enter Manually fallback always reachable
    const manualBtn = findByTestId(elements, 'capture-manual-entry-btn');
    expect(manualBtn).toBeDefined();
    expect(manualBtn?.props.label).toBe('Enter Manually');
    (manualBtn?.props.onPress as () => void)();
    expect(onOpenManualForm).toHaveBeenCalledTimes(1);
  });

  it('shows OfflineBanner, Cancel button while recording, Save Offline Draft label, and Pending Drafts badge', () => {
    const onToggleRecording = vi.fn();
    const onCancelRecording = vi.fn();
    const onSubmitText = vi.fn();
    const onOpenPendingDrafts = vi.fn();

    const tree = TreasurerCaptureHomeView({
      recordingSnapshot: makeSnapshot({
        state: 'recording',
        isRecording: true,
        elapsedMs: 12_000,
        formattedElapsed: '00:12',
        meteringLevels: Array.from({ length: 16 }, (_, i) => (i % 2 === 0 ? 0.8 : 0.2)),
      }),
      textInput: 'Paid ₹500 for plumber',
      isOnline: false,
      pendingDraftsCount: 3,
      onToggleRecording,
      onCancelRecording,
      onChangeText: vi.fn(),
      onSubmitText,
      onOpenManualForm: vi.fn(),
      onOpenPendingDrafts,
    });

    const elements = collectElements(tree);

    expect(findByTestId(elements, 'capture-offline-banner')).toBeDefined();

    const pendingBtn = findByTestId(elements, 'capture-pending-drafts-btn');
    expect(pendingBtn).toBeDefined();
    expect(findByTestId(elements, 'capture-pending-drafts-count')?.props.label).toBe('3');
    (pendingBtn?.props.onPress as () => void)();
    expect(onOpenPendingDrafts).toHaveBeenCalledTimes(1);

    const micBtn = findByTestId(elements, 'voice-capture-mic-btn');
    expect(micBtn?.props.accessibilityLabel).toBe('Tap to Stop & Save');
    (micBtn?.props.onPress as () => void)();
    expect(onToggleRecording).toHaveBeenCalledTimes(1);

    const cancelBtn = findByTestId(elements, 'voice-capture-cancel-btn');
    expect(cancelBtn).toBeDefined();
    expect(cancelBtn?.props.label).toBe('Cancel Recording');
    (cancelBtn?.props.onPress as () => void)();
    expect(onCancelRecording).toHaveBeenCalledTimes(1);

    expect(collectText(findByTestId(elements, 'voice-capture-timer'))).toEqual(['00:12 / 01:00']);
    expect(findByTestId(elements, 'text-capture-submit-btn')?.props.label).toBe(
      'Save Offline Draft',
    );
  });

  it('disables text submit when note exceeds 1,000 characters and exposes clean helper functions', () => {
    const overLimit = 'x'.repeat(MAX_TEXT_INPUT_CHARS + 1);
    const tree = TreasurerCaptureHomeView({
      recordingSnapshot: makeSnapshot(),
      textInput: overLimit,
      isOnline: true,
      onToggleRecording: vi.fn(),
      onCancelRecording: vi.fn(),
      onChangeText: vi.fn(),
      onSubmitText: vi.fn(),
      onOpenManualForm: vi.fn(),
    });

    const elements = collectElements(tree);
    expect(findByTestId(elements, 'text-capture-submit-btn')?.props.disabled).toBe(true);
    expect(collectText(findByTestId(elements, 'text-capture-counter'))).toEqual([
      `${String(MAX_TEXT_INPUT_CHARS + 1)} / ${String(MAX_TEXT_INPUT_CHARS)} characters`,
    ]);

    expect(resolveMicButtonLabel('idle')).toBe('Tap to Record Voice Note');
    expect(resolveMicButtonLabel('recording')).toBe('Tap to Stop & Save');
    expect(resolveMicButtonLabel('stopping')).toBe('Saving Recording…');
    expect(resolveTextSubmitLabel(true)).toBe('Parse Note');
    expect(resolveTextSubmitLabel(false)).toBe('Save Offline Draft');
    expect(formatTextCharacterCounter('hello')).toBe('5 / 1000 characters');
    expect(resolveAudioBarHeight(0)).toBe(6);
    expect(resolveAudioBarHeight(1)).toBe(42);
  });
});

describe('MOB-10 TreasurerCaptureHome controller & offline persistence integration', () => {
  it('persists finalized .m4a via persistVoiceStopResult on Tap-to-Stop and AppState interruption, and skips micro-taps', async () => {
    const executor = new InMemorySqliteExecutor();
    const fs = new InMemoryFileSystemPort('file:///app-sandbox/documents/');
    const fileStore = new DocumentFileStore(fs);
    const storage = new MobileStorageService({ executor, fileStore, fileSystem: fs });
    await storage.initialize();
    const audioCopier = new InMemoryAudioFileCopierPort(fs);
    const recorderPort = new InMemoryAudioRecorderPort();

    const controller = new VoiceRecordingController({
      port: recorderPort,
      deleteTempFile: (uri) => audioCopier.deleteIfExists(uri),
    });

    // 1) Micro-tap (< 1.0s) is discarded with zero SQLite drafts
    await controller.start();
    recorderPort.simulateStatus({ isRecording: true, durationMs: 400, fileSizeBytes: 2_000 });
    const shortStop = await controller.stop();
    const shortOutcome = await persistVoiceStopResult({
      result: shortStop,
      userId: 'treasurer-1',
      repository: storage.drafts,
      fileStore,
      audioCopier,
    });
    expect(shortOutcome.kind).toBe('discarded');
    expect(await storage.drafts.listDraftsByUser('treasurer-1')).toHaveLength(0);

    // 2) AppState interruption after >= 1.0s cleanly finalizes .m4a and stores offline draft
    const interruptedTempUri = 'file:///app-sandbox/tmp/interrupted.m4a';
    recorderPort.defaultOutputUri = interruptedTempUri;
    audioCopier.registerSourceFile(interruptedTempUri, 28_000);

    await controller.start();
    recorderPort.simulateStatus({ isRecording: true, durationMs: 4_500, fileSizeBytes: 28_000 });
    const interruptedStop = await controller.handleInterruption();
    const interruptedOutcome = await persistVoiceStopResult({
      result: interruptedStop,
      userId: 'treasurer-1',
      repository: storage.drafts,
      fileStore,
      audioCopier,
    });

    expect(interruptedOutcome.kind).toBe('saved');
    if (interruptedOutcome.kind === 'saved') {
      expect(interruptedOutcome.draft.status).toBe('captured_offline');
      expect(interruptedOutcome.draft.local_audio_uri).toContain(
        '/pending_drafts/treasurer-1/',
      );
      expect(await fs.existsAsync(interruptedOutcome.draft.local_audio_uri!)).toBe(true);
    }

    const drafts = await storage.drafts.listDraftsByUser('treasurer-1');
    expect(drafts).toHaveLength(1);
    controller.dispose();

    // Verify stateful TreasurerCaptureHome component constructs cleanly with typed props
    const homeEl = React.createElement(TreasurerCaptureHome, {
      userId: 'treasurer-1',
      repository: storage.drafts,
      fileStore,
      audioCopier,
      recorderPort,
      isOnline: false,
      pendingDraftsCount: 1,
      onVoiceDraftCaptured: vi.fn(),
      onTextDraftCaptured: vi.fn(),
      onOpenManualForm: vi.fn(),
      onOpenPendingDrafts: vi.fn(),
      testID: 'capture-home',
    });
    expect(homeEl.props.userId).toBe('treasurer-1');
    expect(homeEl.props.pendingDraftsCount).toBe(1);
  });

  it('does not dispose active VoiceRecordingController when callback or isOnline props change on re-render', async () => {
    const executor = new InMemorySqliteExecutor();
    const fs = new InMemoryFileSystemPort('file:///app-sandbox/documents/');
    const fileStore = new DocumentFileStore(fs);
    const storage = new MobileStorageService({ executor, fileStore, fileSystem: fs });
    await storage.initialize();
    const audioCopier = new InMemoryAudioFileCopierPort(fs);
    const recorderPort = new InMemoryAudioRecorderPort({
      defaultOutputUri: 'file:///app-sandbox/tmp/rerender-test.m4a',
      defaultStopDurationMs: 3_200,
      defaultStopSizeBytes: 19_200,
    });
    audioCopier.registerSourceFile('file:///app-sandbox/tmp/rerender-test.m4a', 19_200);

    // Minimal deterministic React hook runner for TreasurerCaptureHome lifecycle testing
    const internals = (
      React as unknown as {
        __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
      }
    ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

    const states: unknown[] = [];
    const refs: Array<{ current: unknown }> = [];
    const callbacks: Array<{ fn: unknown; deps: readonly unknown[] }> = [];
    const effects: Array<{
      deps: readonly unknown[] | undefined;
      cleanup: (() => void) | void;
    }> = [];
    let pendingEffects: Array<{ index: number; create: () => (() => void) | void }> = [];
    let hookIndex = 0;

    function depsEqual(
      a: readonly unknown[] | undefined,
      b: readonly unknown[] | undefined,
    ): boolean {
      if (a === undefined || b === undefined || a.length !== b.length) {
        return false;
      }
      return a.every((val, idx) => Object.is(val, b[idx]));
    }

    const dispatcher = {
      useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
        const idx = hookIndex++;
        if (!(idx in states)) {
          states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
        }
        const setState = (next: T | ((prev: T) => T)) => {
          states[idx] =
            typeof next === 'function'
              ? (next as (prev: T) => T)(states[idx] as T)
              : next;
        };
        return [states[idx] as T, setState];
      },
      useRef<T>(initial: T): { current: T } {
        const idx = hookIndex++;
        if (!(idx in refs)) {
          refs[idx] = { current: initial };
        }
        return refs[idx] as { current: T };
      },
      useCallback<T>(fn: T, deps: readonly unknown[]): T {
        const idx = hookIndex++;
        const prev = callbacks[idx];
        if (!prev || !depsEqual(prev.deps, deps)) {
          callbacks[idx] = { fn, deps };
        }
        return callbacks[idx]!.fn as T;
      },
      useEffect(create: () => (() => void) | void, deps?: readonly unknown[]): void {
        const idx = hookIndex++;
        const prev = effects[idx];
        if (!prev || !depsEqual(prev.deps, deps)) {
          effects[idx] = { deps, cleanup: prev?.cleanup };
          pendingEffects.push({ index: idx, create });
        }
      },
    };

    const renderHome = (props: React.ComponentProps<typeof TreasurerCaptureHome>) => {
      const prevH = internals.H;
      internals.H = dispatcher;
      hookIndex = 0;
      pendingEffects = [];
      let tree: React.ReactElement | null;
      try {
        tree = TreasurerCaptureHome(props);
      } finally {
        internals.H = prevH;
      }
      for (const eff of pendingEffects) {
        const prevCleanup = effects[eff.index]?.cleanup;
        if (typeof prevCleanup === 'function') {
          prevCleanup();
        }
        effects[eff.index]!.cleanup = eff.create();
      }
      return tree;
    };

    const unmountAll = () => {
      for (const eff of effects) {
        if (eff !== undefined && typeof eff.cleanup === 'function') {
          eff.cleanup();
        }
      }
    };

    const firstVoiceCb = vi.fn();
    const secondVoiceCb = vi.fn();

    const firstTree = renderHome({
      userId: 'treasurer-1',
      repository: storage.drafts,
      fileStore,
      audioCopier,
      recorderPort,
      isOnline: true,
      pendingDraftsCount: 0,
      onVoiceDraftCaptured: firstVoiceCb,
      onTextDraftCaptured: vi.fn(),
      onOpenManualForm: vi.fn(),
      onAutoStopFeedback: () => {},
    });

    const firstMic = findByTestId(collectElements(firstTree), 'voice-capture-mic-btn');
    (firstMic?.props.onPress as () => void)();
    // Wait for async start() (requestPermissions + startRecording) to transition to recording
    await Promise.resolve();
    await Promise.resolve();
    expect(recorderPort.active).toBe(true);
    expect(recorderPort.startCalls).toBe(1);

    // Re-render with changed isOnline, pendingDraftsCount, and brand-new inline callbacks
    const secondTree = renderHome({
      userId: 'treasurer-1',
      repository: storage.drafts,
      fileStore,
      audioCopier,
      recorderPort,
      isOnline: false,
      pendingDraftsCount: 2,
      onVoiceDraftCaptured: secondVoiceCb,
      onTextDraftCaptured: vi.fn(),
      onOpenManualForm: vi.fn(),
      onAutoStopFeedback: () => {},
    });

    // Active recording MUST NOT be disposed or cancelled on re-render
    expect(recorderPort.active).toBe(true);
    expect(recorderPort.cancelCalls).toBe(0);
    expect(recorderPort.startCalls).toBe(1);

    // Stop recording and verify the latest callback receives the captured draft
    const secondMic = findByTestId(collectElements(secondTree), 'voice-capture-mic-btn');
    (secondMic?.props.onPress as () => void)();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(firstVoiceCb).not.toHaveBeenCalled();
    expect(secondVoiceCb).toHaveBeenCalledTimes(1);
    unmountAll();
  });
});
