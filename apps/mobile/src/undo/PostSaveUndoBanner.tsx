import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import {
  COLORS,
  LINE_HEIGHTS,
  SeniorButton,
  SeniorCard,
  SPACING,
  TYPOGRAPHY,
} from '../ui/index.js';
import {
  formatUndoCountdownLabel,
  POST_SAVE_BANNER_DURATION_MS,
  QUICK_UNDO_WINDOW_MS,
} from './undo-window.js';

export interface PostSaveBannerStateParams {
  visible: boolean;
  createdAtIso: string;
  bannerShownAtMs: number;
  nowMs: number;
  clockSkewMs?: number | undefined;
  durationMs?: number | undefined;
}

export interface PostSaveBannerState {
  shouldShow: boolean;
  remainingUndoMs: number;
  remainingBannerMs: number;
  undoLabel: string | null;
}

/**
 * Computes visibility and countdown state for the 10-second post-save undo banner
 * while keeping countdown aligned to the skew-adjusted 120-second server window.
 */
export function resolvePostSaveBannerState({
  visible,
  createdAtIso,
  bannerShownAtMs,
  nowMs,
  clockSkewMs = 0,
  durationMs = POST_SAVE_BANNER_DURATION_MS,
}: PostSaveBannerStateParams): PostSaveBannerState {
  if (!visible) {
    return {
      shouldShow: false,
      remainingUndoMs: 0,
      remainingBannerMs: 0,
      undoLabel: null,
    };
  }

  const createdAtMs = Date.parse(createdAtIso);
  const safeSkew = Number.isFinite(clockSkewMs) ? clockSkewMs : 0;
  const adjustedNowMs = Number.isFinite(nowMs) ? nowMs + safeSkew : Number.NaN;
  const remainingUndoMs =
    Number.isFinite(createdAtMs) && Number.isFinite(adjustedNowMs)
      ? Math.max(0, createdAtMs + QUICK_UNDO_WINDOW_MS - adjustedNowMs)
      : 0;

  const elapsedBannerMs =
    Number.isFinite(nowMs) && Number.isFinite(bannerShownAtMs)
      ? Math.max(0, nowMs - bannerShownAtMs)
      : durationMs;
  const remainingBannerMs = Math.max(0, durationMs - elapsedBannerMs);

  const undoLabel = formatUndoCountdownLabel(remainingUndoMs);
  const shouldShow = remainingBannerMs > 0 && remainingUndoMs > 0 && undoLabel !== null;

  return {
    shouldShow,
    remainingUndoMs,
    remainingBannerMs,
    undoLabel,
  };
}

export interface PostSaveUndoBannerViewProps {
  visible: boolean;
  undoLabel: string | null;
  summaryText?: string | undefined;
  onPressUndo: () => void;
  onDismiss: () => void;
  testID?: string | undefined;
}

/**
 * Stateless presentation component for the 10-second post-save Quick Undo banner.
 */
export function PostSaveUndoBannerView({
  visible,
  undoLabel,
  summaryText,
  onPressUndo,
  onDismiss,
  testID,
}: PostSaveUndoBannerViewProps) {
  if (!visible || undoLabel === null) {
    return null;
  }

  return (
    <SeniorCard
      title="Saved!"
      subtitle={summaryText}
      tone="warning"
      {...(testID !== undefined ? { testID } : {})}
    >
      <Text style={styles.helperText}>
        Made a mistake? Tap below to undo, or undo from the Ledger for 2 minutes.
      </Text>
      <View style={styles.actions}>
        <SeniorButton
          label={undoLabel}
          variant="danger"
          fullWidth
          onPress={onPressUndo}
          testID="post-save-undo-button"
        />
        <SeniorButton
          label="Dismiss"
          variant="ghost"
          fullWidth
          onPress={onDismiss}
          testID="post-save-dismiss-button"
        />
      </View>
    </SeniorCard>
  );
}

export interface PostSaveUndoBannerProps {
  visible: boolean;
  createdAtIso: string;
  clockSkewMs?: number | undefined;
  summaryText?: string | undefined;
  durationMs?: number | undefined;
  nowMs?: (() => number) | undefined;
  onPressUndo: () => void;
  onDismiss: () => void;
  testID?: string | undefined;
}

/**
 * 10-second post-save banner showing `"Saved!"`, live skew-adjusted countdown,
 * 1-tap Undo trigger, and Dismiss button. Auto-hides after 10 seconds while Undo
 * remains persistently available on the Ledger row and Detail sheet for 120 seconds.
 */
export function PostSaveUndoBanner({
  visible,
  createdAtIso,
  clockSkewMs = 0,
  summaryText,
  durationMs = POST_SAVE_BANNER_DURATION_MS,
  nowMs = Date.now,
  onPressUndo,
  onDismiss,
  testID,
}: PostSaveUndoBannerProps) {
  const nowMsRef = useRef(nowMs);
  nowMsRef.current = nowMs;
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  const [bannerShownAtMs, setBannerShownAtMs] = useState<number>(() => nowMs());
  const [currentNowMs, setCurrentNowMs] = useState<number>(() => nowMs());
  const dismissedRef = useRef(false);

  useEffect(() => {
    if (visible) {
      const start = nowMsRef.current();
      setBannerShownAtMs(start);
      setCurrentNowMs(start);
      dismissedRef.current = false;
    }
  }, [visible, createdAtIso]);

  const state = resolvePostSaveBannerState({
    visible,
    createdAtIso,
    bannerShownAtMs,
    nowMs: currentNowMs,
    clockSkewMs,
    durationMs,
  });

  useEffect(() => {
    if (!visible) {
      return;
    }

    if (!state.shouldShow) {
      if (!dismissedRef.current) {
        dismissedRef.current = true;
        onDismissRef.current();
      }
      return;
    }

    const tickId = setInterval(() => {
      setCurrentNowMs(nowMsRef.current());
    }, 1000);

    const expireId = setTimeout(() => {
      setCurrentNowMs(nowMsRef.current());
    }, state.remainingBannerMs);

    return () => {
      clearInterval(tickId);
      clearTimeout(expireId);
    };
  }, [visible, state.shouldShow, state.remainingBannerMs]);

  return (
    <PostSaveUndoBannerView
      visible={state.shouldShow}
      undoLabel={state.undoLabel}
      summaryText={summaryText}
      onPressUndo={onPressUndo}
      onDismiss={() => {
        if (!dismissedRef.current) {
          dismissedRef.current = true;
          onDismissRef.current();
        }
      }}
      testID={testID}
    />
  );
}

const styles = StyleSheet.create({
  helperText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    color: COLORS.textSecondary,
  },
  actions: {
    gap: SPACING.sm,
  },
});
