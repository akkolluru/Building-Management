import { useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import {
  COLORS,
  LINE_HEIGHTS,
  MIN_TOUCH_TARGET_DP,
  RADII,
  SeniorButton,
  SeniorCard,
  SPACING,
  TYPOGRAPHY,
} from '../ui/index.js';
import { FLAG_MISTAKE_REASON_CHIPS } from './undo-window.js';

export const EMPTY_FLAG_NOTE_ERROR =
  'Please tap a quick reason or write what is wrong before flagging.' as const;

export function validateFlagNoteInput(flagNote: string): string | null {
  const trimmed = flagNote.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return trimmed;
}

export interface FlagMistakeModalViewProps {
  visible: boolean;
  flagNote: string;
  entrySummary?: string | undefined;
  submitting?: boolean | undefined;
  errorMessage?: string | null | undefined;
  onChangeFlagNote: (value: string) => void;
  onSelectQuickChip: (chip: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
  testID?: string | undefined;
}

/**
 * Stateless senior-friendly Flag Mistake modal view with quick-fill chips,
 * large TextInput for `flag_note`, and "Submit Flag" CTA.
 */
export function FlagMistakeModalView({
  visible,
  flagNote,
  entrySummary,
  submitting = false,
  errorMessage = null,
  onChangeFlagNote,
  onSelectQuickChip,
  onSubmit,
  onCancel,
  testID,
}: FlagMistakeModalViewProps) {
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
            title="Flag Mistake"
            subtitle="Mark this entry for Admin review. Entries stay in the ledger until an Admin fixes them."
          >
            {entrySummary !== undefined && entrySummary.trim().length > 0 ? (
              <View style={styles.summaryBox}>
                <Text style={styles.summaryText}>{entrySummary}</Text>
              </View>
            ) : null}

            <Text style={styles.sectionLabel}>Quick-fill reason (tap to fill):</Text>
            <View style={styles.chipWrap}>
              {FLAG_MISTAKE_REASON_CHIPS.map((chip) => {
                const isSelected = flagNote.trim() === chip;
                return (
                  <Pressable
                    key={chip}
                    accessibilityRole="button"
                    accessibilityLabel={`Use reason: ${chip}`}
                    accessibilityState={{ selected: isSelected, disabled: submitting }}
                    disabled={submitting}
                    onPress={() => onSelectQuickChip(chip)}
                    style={[styles.chip, isSelected && styles.chipSelected]}
                    testID={`flag-chip-${chip.toLowerCase().replace(/\s+/g, '-')}`}
                  >
                    <Text style={[styles.chipText, isSelected && styles.chipTextSelected]}>
                      {chip}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <View style={styles.fieldGroup}>
              <Text style={styles.sectionLabel}>What needs correction?</Text>
              <TextInput
                value={flagNote}
                onChangeText={onChangeFlagNote}
                editable={!submitting}
                multiline
                numberOfLines={3}
                maxLength={500}
                placeholder="e.g., Entered ₹500 instead of ₹5,000"
                placeholderTextColor={COLORS.borderStrong}
                style={styles.input}
                testID="flag-note-input"
              />
            </View>

            {errorMessage !== null && errorMessage.trim().length > 0 ? (
              <Text style={styles.errorText} testID="flag-modal-error">
                {errorMessage}
              </Text>
            ) : null}

            <View style={styles.footerActions}>
              <SeniorButton
                label="Submit Flag"
                variant="primary"
                fullWidth
                loading={submitting}
                onPress={onSubmit}
                testID="submit-flag-button"
              />
              <SeniorButton
                label="Cancel"
                variant="secondary"
                fullWidth
                disabled={submitting}
                onPress={onCancel}
                testID="cancel-flag-button"
              />
            </View>
          </SeniorCard>
        </ScrollView>
      </View>
    </Modal>
  );
}

export interface FlagMistakeModalProps {
  visible: boolean;
  entrySummary?: string | undefined;
  initialFlagNote?: string | undefined;
  onSubmitFlag: (flagNote: string) => Promise<void> | void;
  onCancel: () => void;
  testID?: string | undefined;
}

/**
 * Stateful senior-friendly Flag Mistake modal with quick-fill chips, note input,
 * client-side non-empty validation, and "Submit Flag" CTA.
 */
export function FlagMistakeModal({
  visible,
  entrySummary,
  initialFlagNote = '',
  onSubmitFlag,
  onCancel,
  testID,
}: FlagMistakeModalProps) {
  const [flagNote, setFlagNote] = useState(initialFlagNote);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleSubmit = async () => {
    if (submitting) {
      return;
    }

    const validated = validateFlagNoteInput(flagNote);
    if (validated === null) {
      setErrorMessage(EMPTY_FLAG_NOTE_ERROR);
      return;
    }

    setErrorMessage(null);
    setSubmitting(true);
    try {
      await onSubmitFlag(validated);
      setFlagNote('');
    } catch (err: unknown) {
      setErrorMessage(
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : 'Could not flag this entry. Please try again.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <FlagMistakeModalView
      visible={visible}
      flagNote={flagNote}
      entrySummary={entrySummary}
      submitting={submitting}
      errorMessage={errorMessage}
      onChangeFlagNote={(value) => {
        setFlagNote(value);
        if (errorMessage !== null) {
          setErrorMessage(null);
        }
      }}
      onSelectQuickChip={(chip) => {
        setFlagNote(chip);
        if (errorMessage !== null) {
          setErrorMessage(null);
        }
      }}
      onSubmit={() => {
        void handleSubmit();
      }}
      onCancel={() => {
        if (!submitting) {
          setErrorMessage(null);
          setFlagNote(initialFlagNote);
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
  sectionLabel: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: SPACING.sm,
  },
  chip: {
    minHeight: MIN_TOUCH_TARGET_DP,
    paddingHorizontal: SPACING.lg,
    paddingVertical: SPACING.sm,
    borderRadius: RADII.md,
    borderWidth: 2,
    borderColor: COLORS.secondaryBorder,
    backgroundColor: COLORS.secondaryBg,
    justifyContent: 'center',
    alignItems: 'center',
  },
  chipSelected: {
    backgroundColor: COLORS.primary,
    borderColor: COLORS.primary,
  },
  chipText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    fontWeight: '700',
    color: COLORS.secondaryText,
  },
  chipTextSelected: {
    color: COLORS.textOnPrimary,
  },
  fieldGroup: {
    gap: SPACING.xs,
  },
  input: {
    minHeight: MIN_TOUCH_TARGET_DP * 2,
    borderWidth: 1.5,
    borderColor: COLORS.borderStrong,
    borderRadius: RADII.md,
    backgroundColor: COLORS.surface,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.md,
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textPrimary,
    textAlignVertical: 'top',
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
