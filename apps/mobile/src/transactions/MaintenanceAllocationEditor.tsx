import { type FlatOpenDueDto, formatPaiseToInr } from '@repo/shared';
import { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { formatYearMonthLabel } from '../data/rpc-parsers.js';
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
import {
  computeMaintenanceAllocationPreview,
  type MaintenanceAllocationPreviewResult,
} from './guardrails.js';

export interface MaintenanceAllocationEditorProps {
  flatNumber: string;
  amountPaise: number | null;
  openDues: readonly FlatOpenDueDto[];
  currentIstMonth: string;
  selectedMonths: readonly string[];
  onSelectedMonthsChange: (months: string[]) => void;
  loading?: boolean | undefined;
  loadError?: string | null | undefined;
  onRetryLoad?: (() => void) | undefined;
  disabled?: boolean | undefined;
  testID?: string | undefined;
}

/** Toggles a billing month inside an explicit selectedMonths list while maintaining chronological order. */
export function toggleSelectedBillingMonth(
  currentMonths: readonly string[],
  targetMonth: string,
): string[] {
  const exists = currentMonths.includes(targetMonth);
  const next = exists
    ? currentMonths.filter((ym) => ym !== targetMonth)
    : [...currentMonths, targetMonth];
  return next.sort((a, b) => a.localeCompare(b));
}

export function MaintenanceAllocationEditor({
  flatNumber,
  amountPaise,
  openDues,
  currentIstMonth,
  selectedMonths,
  onSelectedMonthsChange,
  loading = false,
  loadError = null,
  onRetryLoad,
  disabled = false,
  testID,
}: MaintenanceAllocationEditorProps) {
  const [showMonthPicker, setShowMonthPicker] = useState(selectedMonths.length > 0);

  if (loading) {
    return (
      <SeniorCard
        title="Maintenance Months"
        {...(testID !== undefined ? { testID } : {})}
      >
        <View style={styles.loadingRow}>
          <ActivityIndicator size="small" color={COLORS.primary} />
          <Text style={styles.helperText}>Loading open dues for Flat {flatNumber}…</Text>
        </View>
      </SeniorCard>
    );
  }

  if (loadError !== null && loadError.trim().length > 0) {
    return (
      <SeniorCard
        title="Maintenance Months"
        tone="danger"
        {...(testID !== undefined ? { testID } : {})}
      >
        <Text style={styles.errorText}>{loadError}</Text>
        {onRetryLoad ? (
          <SeniorButton
            label="Retry Loading Dues"
            variant="secondary"
            onPress={onRetryLoad}
            disabled={disabled}
            testID="allocation-retry-button"
          />
        ) : null}
      </SeniorCard>
    );
  }

  const preview: MaintenanceAllocationPreviewResult | null =
    amountPaise !== null && amountPaise > 0
      ? computeMaintenanceAllocationPreview({
          flatNumber,
          amountPaise,
          openDues,
          currentIstMonth,
          selectedMonths,
        })
      : null;

  const selectableDues = openDues.filter((due) => !due.is_exempt && due.pending_paise > 0);

  return (
    <View style={styles.container} {...(testID !== undefined ? { testID } : {})}>
      <SeniorCard title="Maintenance Allocation">
        {amountPaise === null || amountPaise <= 0 ? (
          <Text style={styles.helperText}>
            Enter an amount above to preview how Flat {flatNumber}’s payment will be allocated.
          </Text>
        ) : preview && preview.ok ? (
          <View style={styles.summaryBlock}>
            <Text style={styles.summaryText} testID="allocation-summary-text">
              {preview.summaryText}
            </Text>
            <Text style={styles.modeCaption}>
              {selectedMonths.length > 0
                ? 'Custom month selection applied'
                : 'Auto FIFO (oldest unpaid month first)'}
            </Text>
          </View>
        ) : null}

        <View style={styles.toggleRow}>
          <SeniorButton
            label={showMonthPicker ? 'Hide Month Picker' : 'Change Months'}
            variant="secondary"
            onPress={() => setShowMonthPicker((prev) => !prev)}
            disabled={disabled}
            testID="allocation-change-months-toggle"
          />
          {selectedMonths.length > 0 ? (
            <SeniorButton
              label="Use Auto FIFO"
              variant="ghost"
              onPress={() => {
                onSelectedMonthsChange([]);
                setShowMonthPicker(false);
              }}
              disabled={disabled}
              testID="allocation-reset-fifo-button"
            />
          ) : null}
        </View>

        {showMonthPicker ? (
          <View style={styles.monthList} testID="allocation-month-picker">
            {selectableDues.length === 0 ? (
              <Text style={styles.helperText}>
                No unpaid or advance months available for Flat {flatNumber}.
              </Text>
            ) : (
              selectableDues.map((due) => {
                const isSelected = selectedMonths.includes(due.billing_month);
                return (
                  <Pressable
                    key={due.billing_month}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: isSelected, disabled }}
                    disabled={disabled}
                    onPress={() => {
                      onSelectedMonthsChange(
                        toggleSelectedBillingMonth(selectedMonths, due.billing_month),
                      );
                    }}
                    testID={`allocation-month-option-${due.billing_month}`}
                    style={[styles.monthOption, isSelected && styles.monthOptionSelected]}
                  >
                    <View style={styles.monthLabelCol}>
                      <Text
                        style={[
                          styles.monthOptionTitle,
                          isSelected && styles.monthOptionTitleSelected,
                        ]}
                      >
                        {formatYearMonthLabel(due.billing_month)}
                      </Text>
                      <Text style={styles.monthOptionMeta}>
                        {due.billing_month <= currentIstMonth ? 'Open due' : 'Advance month'}
                      </Text>
                    </View>
                    <Text
                      style={[
                        styles.monthOptionAmount,
                        isSelected && styles.monthOptionTitleSelected,
                      ]}
                    >
                      {formatPaiseToInr(due.pending_paise)}
                    </Text>
                  </Pressable>
                );
              })
            )}
          </View>
        ) : null}
      </SeniorCard>

      {preview && !preview.ok ? (
        <SeniorCard
          title="Cannot Allocate Payment"
          tone="danger"
          testID="allocation-blocking-error"
        >
          <Text style={styles.errorText}>{preview.errorMessage}</Text>
        </SeniorCard>
      ) : null}

      {preview && preview.ok && preview.skippedArrearsHints.length > 0 ? (
        <SeniorCard
          title="Earlier Unpaid Month Notice"
          tone="warning"
          testID="allocation-skipped-arrears-hint"
        >
          {preview.skippedArrearsHints.map((hint) => (
            <Text key={hint} style={styles.warningText}>
              {hint}
            </Text>
          ))}
        </SeniorCard>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: SPACING.md,
  },
  loadingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.md,
  },
  summaryBlock: {
    gap: SPACING.xs,
  },
  summaryText: {
    fontSize: TYPOGRAPHY.bodyLarge,
    lineHeight: LINE_HEIGHTS.bodyLarge,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  modeCaption: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    color: COLORS.textSecondary,
  },
  toggleRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: SPACING.sm,
  },
  monthList: {
    gap: SPACING.sm,
  },
  monthOption: {
    minHeight: MIN_TOUCH_TARGET_DP,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
    borderRadius: RADII.md,
    borderWidth: 2,
    borderColor: COLORS.border,
    backgroundColor: COLORS.surface,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: SPACING.md,
  },
  monthOptionSelected: {
    borderColor: COLORS.primary,
    backgroundColor: '#EFF6FF',
  },
  monthLabelCol: {
    gap: 2,
  },
  monthOptionTitle: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  monthOptionTitleSelected: {
    color: COLORS.primary,
  },
  monthOptionMeta: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    color: COLORS.textSecondary,
  },
  monthOptionAmount: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  helperText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textSecondary,
  },
  errorText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    fontWeight: '600',
    color: COLORS.dangerText,
  },
  warningText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    fontWeight: '600',
    color: COLORS.warningText,
  },
});
