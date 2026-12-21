import { useState } from 'react';
import { Modal, ScrollView, StyleSheet, Text, View } from 'react-native';
import { COLORS, LINE_HEIGHTS, RADII, SeniorButton, SeniorCard, SPACING, TYPOGRAPHY } from '../ui/index.js';
import { DEFAULT_QUICK_UNDO_REASON, QUICK_UNDO_REASON_CHIPS } from './undo-window.js';

export interface UndoReasonModalViewProps {
  visible: boolean;
  undoLabel?: string | null | undefined;
  entrySummary?: string | undefined;
  submitting?: boolean | undefined;
  errorMessage?: string | null | undefined;
  onSelectReason: (reason: string) => void;
  onCancel: () => void;
  testID?: string | undefined;
}

/**
 * Stateless keyboard-free 1-tap Quick Undo reason modal view.
 * Senior users tap any large reason chip or tap "Undo Now" with zero typing required.
 */
export function UndoReasonModalView({
  visible,
  undoLabel,
  entrySummary,
  submitting = false,
  errorMessage = null,
  onSelectReason,
  onCancel,
  testID,
}: UndoReasonModalViewProps) {
  if (!visible) {
    return null;
  }

  return (
    <Modal
      visible
      animationType="slide"
      transparent
      onRequestClose={onCancel}
      {...(testID !== undefined ? { testID } : {})}
    >
      <View style={styles.backdrop}>
        <ScrollView
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          <SeniorCard
            title="Undo Mistake"
            subtitle={
              undoLabel ?? 'Tap a reason below to immediately remove this recent entry.'
            }
          >
            {entrySummary !== undefined && entrySummary.trim().length > 0 ? (
              <View style={styles.summaryBox}>
                <Text style={styles.summaryText}>{entrySummary}</Text>
              </View>
            ) : null}

            <Text style={styles.promptText}>Tap why you are undoing (1 tap, no typing):</Text>

            <View style={styles.chipList}>
              {QUICK_UNDO_REASON_CHIPS.map((chip) => (
                <SeniorButton
                  key={chip}
                  label={chip}
                  variant="secondary"
                  fullWidth
                  disabled={submitting}
                  onPress={() => onSelectReason(chip)}
                  testID={`undo-reason-chip-${chip.toLowerCase().replace(/\s+/g, '-')}`}
                />
              ))}
            </View>

            {errorMessage !== null && errorMessage.trim().length > 0 ? (
              <Text style={styles.errorText} testID="undo-modal-error">
                {errorMessage}
              </Text>
            ) : null}

            <View style={styles.footerActions}>
              <SeniorButton
                label="Undo Now"
                variant="danger"
                fullWidth
                loading={submitting}
                onPress={() => onSelectReason(DEFAULT_QUICK_UNDO_REASON)}
                testID="undo-now-button"
              />
              <SeniorButton
                label="Keep Entry"
                variant="ghost"
                fullWidth
                disabled={submitting}
                onPress={onCancel}
                testID="undo-cancel-button"
              />
            </View>
          </SeniorCard>
        </ScrollView>
      </View>
    </Modal>
  );
}

export interface UndoReasonModalProps {
  visible: boolean;
  undoLabel?: string | null | undefined;
  entrySummary?: string | undefined;
  onConfirmUndo: (reason: string) => Promise<void> | void;
  onCancel: () => void;
  testID?: string | undefined;
}

/**
 * Stateful 1-tap keyboard-free modal for executing Quick Undo with 4 large reason chips
 * or instant "Undo Now" fallback.
 */
export function UndoReasonModal({
  visible,
  undoLabel,
  entrySummary,
  onConfirmUndo,
  onCancel,
  testID,
}: UndoReasonModalProps) {
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleSelectReason = async (reason: string) => {
    if (submitting) {
      return;
    }
    setErrorMessage(null);
    setSubmitting(true);
    try {
      await onConfirmUndo(reason);
    } catch (err: unknown) {
      setErrorMessage(
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : 'Could not undo this entry. Please try again.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <UndoReasonModalView
      visible={visible}
      undoLabel={undoLabel}
      entrySummary={entrySummary}
      submitting={submitting}
      errorMessage={errorMessage}
      onSelectReason={(reason) => {
        void handleSelectReason(reason);
      }}
      onCancel={() => {
        if (!submitting) {
          setErrorMessage(null);
          onCancel();
        }
      }}
      testID={testID}
    />
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.55)',
    justifyContent: 'center',
    padding: SPACING.lg,
  },
  scrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
  },
  summaryBox: {
    backgroundColor: COLORS.surfaceMuted,
    borderRadius: RADII.sm,
    padding: SPACING.md,
  },
  summaryText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    fontWeight: '600',
    color: COLORS.textPrimary,
  },
  promptText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  chipList: {
    gap: SPACING.sm,
  },
  errorText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    fontWeight: '700',
    color: COLORS.dangerText,
  },
  footerActions: {
    gap: SPACING.sm,
    marginTop: SPACING.xs,
  },
});
