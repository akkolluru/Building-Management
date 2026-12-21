import type { UserRole } from '@repo/shared';
import { useEffect, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { SeniorButton, SPACING, StatusBadge } from '../ui/index.js';
import { getUndoWindowState, type UndoWindowState } from './undo-window.js';

export interface TransactionUndoFlagControlsViewProps {
  windowState: UndoWindowState;
  isFlagged?: boolean | undefined;
  showFlaggedBadge?: boolean | undefined;
  fullWidth?: boolean | undefined;
  disabled?: boolean | undefined;
  onPressUndo: () => void;
  onPressFlag: () => void;
  testID?: string | undefined;
}

/**
 * Stateless presentation view for Transaction Undo / Flag Mistake action controls.
 */
export function TransactionUndoFlagControlsView({
  windowState,
  isFlagged = false,
  showFlaggedBadge = false,
  fullWidth = true,
  disabled = false,
  onPressUndo,
  onPressFlag,
  testID,
}: TransactionUndoFlagControlsViewProps) {
  if (windowState.mode === 'undo' && windowState.undoLabel !== null) {
    return (
      <View style={styles.container} {...(testID !== undefined ? { testID } : {})}>
        <SeniorButton
          label={windowState.undoLabel}
          variant="danger"
          fullWidth={fullWidth}
          disabled={disabled}
          onPress={onPressUndo}
          testID="transaction-undo-button"
        />
      </View>
    );
  }

  if (windowState.mode === 'flag') {
    return (
      <View style={styles.container} {...(testID !== undefined ? { testID } : {})}>
        <SeniorButton
          label="Flag Mistake"
          variant="secondary"
          fullWidth={fullWidth}
          disabled={disabled}
          onPress={onPressFlag}
          testID="transaction-flag-button"
        />
      </View>
    );
  }

  if (showFlaggedBadge && isFlagged) {
    return (
      <View style={styles.container} {...(testID !== undefined ? { testID } : {})}>
        <StatusBadge status="Flagged" testID="transaction-flagged-badge" />
      </View>
    );
  }

  return null;
}

export interface TransactionUndoFlagControlsProps {
  createdAtIso: string;
  createdByUserId: string;
  actorUserId: string;
  actorRole: UserRole;
  isDeleted?: boolean | undefined;
  isFlagged?: boolean | undefined;
  showFlaggedBadge?: boolean | undefined;
  clockSkewMs?: number | undefined;
  fullWidth?: boolean | undefined;
  disabled?: boolean | undefined;
  nowMs?: (() => number) | undefined;
  onPressUndo: () => void;
  onPressFlag: () => void;
  testID?: string | undefined;
}

/**
 * Persistent control rendered on Transaction Detail & recent Ledger rows.
 * Ticks every 1 second while `mode === 'undo'` and automatically transitions
 * to `"Flag Mistake"` when `remainingMs === 0`.
 */
export function TransactionUndoFlagControls({
  createdAtIso,
  createdByUserId,
  actorUserId,
  actorRole,
  isDeleted = false,
  isFlagged = false,
  showFlaggedBadge = false,
  clockSkewMs = 0,
  fullWidth = true,
  disabled = false,
  nowMs = Date.now,
  onPressUndo,
  onPressFlag,
  testID,
}: TransactionUndoFlagControlsProps) {
  const nowMsRef = useRef(nowMs);
  nowMsRef.current = nowMs;

  const [currentNowMs, setCurrentNowMs] = useState<number>(() => nowMs());

  const windowState = getUndoWindowState({
    createdAtIso,
    nowMs: currentNowMs,
    clockSkewMs,
    actorUserId,
    createdByUserId,
    actorRole,
    isDeleted,
    isFlagged,
  });

  useEffect(() => {
    if (windowState.mode !== 'undo') {
      return;
    }

    const tickDelayMs =
      windowState.remainingMs < 1000 ? Math.max(1, windowState.remainingMs) : 1000;
    const intervalId = setInterval(() => {
      setCurrentNowMs(nowMsRef.current());
    }, tickDelayMs);

    const expiryTimerId = setTimeout(() => {
      setCurrentNowMs(nowMsRef.current());
    }, windowState.remainingMs);

    return () => {
      clearInterval(intervalId);
      clearTimeout(expiryTimerId);
    };
  }, [windowState.mode, windowState.remainingMs]);

  return (
    <TransactionUndoFlagControlsView
      windowState={windowState}
      isFlagged={isFlagged}
      showFlaggedBadge={showFlaggedBadge}
      fullWidth={fullWidth}
      disabled={disabled}
      onPressUndo={onPressUndo}
      onPressFlag={onPressFlag}
      testID={testID}
    />
  );
}

const styles = StyleSheet.create({
  container: {
    gap: SPACING.xs,
  },
});
