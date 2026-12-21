import { formatPaiseToInr } from '@repo/shared';
import { Modal, ScrollView, StyleSheet, Text, View } from 'react-native';
import {
  formatIstDateLabel,
  formatLedgerEntrySubtitle,
  formatPaymentMode,
  formatTransactionType,
  type LedgerItemDto,
  resolveDisplayName,
} from '../data/index.js';
import {
  COLORS,
  InrAmountText,
  type InrAmountTone,
  LINE_HEIGHTS,
  RADII,
  SeniorButton,
  SeniorCard,
  SPACING,
  StatusBadge,
  TYPOGRAPHY,
} from '../ui/index.js';

export interface LedgerDetailSheetProps {
  item: LedgerItemDto | null;
  displayNameLookup: Readonly<Record<string, string>>;
  onClose: () => void;
  onViewReceipt?: ((receiptStoragePath: string) => void | Promise<void>) | undefined;
  testID?: string | undefined;
}

function resolveDetailAmountProps(item: LedgerItemDto): {
  paise: number;
  tone: InrAmountTone;
  showPlusSign: boolean;
} {
  switch (item.type) {
    case 'credit':
      return { paise: Math.abs(item.amount_paise), tone: 'credit', showPlusSign: true };
    case 'debit':
      return { paise: -Math.abs(item.amount_paise), tone: 'debit', showPlusSign: false };
    case 'transfer':
      return { paise: Math.abs(item.amount_paise), tone: 'neutral', showPlusSign: false };
    default: {
      const exhaustiveCheck: never = item.type;
      return exhaustiveCheck;
    }
  }
}

export function formatAllocationLine(allocation: {
  flat_number: string;
  billing_month: string;
  amount_paise: number;
}): string {
  return `Flat ${allocation.flat_number} · ${allocation.billing_month} · ${formatPaiseToInr(allocation.amount_paise)}`;
}

export function LedgerDetailSheet({
  item,
  displayNameLookup,
  onClose,
  onViewReceipt,
  testID,
}: LedgerDetailSheetProps) {
  if (item === null) {
    return null;
  }

  const amountProps = resolveDetailAmountProps(item);
  const subtitle = formatLedgerEntrySubtitle(item);
  const paymentModeLabel = formatPaymentMode(item.payment_mode);
  const recordedByName = resolveDisplayName(item.created_by, displayNameLookup);
  const flaggedByName = item.flagged_by
    ? resolveDisplayName(item.flagged_by, displayNameLookup)
    : null;
  const hasReceipt =
    item.receipt_storage_path !== null && item.receipt_storage_path.trim().length > 0;

  return (
    <Modal
      visible
      animationType="slide"
      transparent={false}
      onRequestClose={onClose}
      {...(testID !== undefined ? { testID } : {})}
    >
      <View style={styles.sheetContainer}>
        <View style={styles.sheetHeader}>
          <Text accessibilityRole="header" style={styles.sheetTitle}>
            Entry Details
          </Text>
          <SeniorButton
            label="Close"
            variant="secondary"
            onPress={onClose}
            accessibilityLabel="Close entry details"
            testID="ledger-detail-close-top"
          />
        </View>

        <ScrollView style={styles.scroll} contentContainerStyle={styles.content}>
          <SeniorCard
            title={subtitle}
            subtitle={`${formatTransactionType(item.type)} · ${formatIstDateLabel(item.transaction_date)}`}
          >
            <InrAmountText
              paise={amountProps.paise}
              size="hero"
              tone={amountProps.tone}
              showPlusSign={amountProps.showPlusSign}
            />
            {paymentModeLabel !== null ? (
              <Text style={styles.metaText}>Payment Mode: {paymentModeLabel}</Text>
            ) : null}
            <Text style={styles.metaText}>Recorded by: {recordedByName}</Text>
          </SeniorCard>

          <SeniorCard title="Description">
            <Text style={styles.bodyText}>{item.description}</Text>
          </SeniorCard>

          {item.is_flagged ? (
            <SeniorCard title="Flagged Entry" tone="warning" testID="ledger-detail-flag-card">
              <StatusBadge status="Flagged" />
              {item.flag_note !== null && item.flag_note.trim().length > 0 ? (
                <Text style={styles.warningText}>{item.flag_note}</Text>
              ) : (
                <Text style={styles.warningText}>Marked for committee review.</Text>
              )}
              {flaggedByName !== null ? (
                <Text style={styles.metaText}>Flagged by: {flaggedByName}</Text>
              ) : null}
            </SeniorCard>
          ) : null}

          {item.allocations.length > 0 ? (
            <SeniorCard title="Maintenance Allocations" testID="ledger-detail-allocations-card">
              <View style={styles.allocationList}>
                {item.allocations.map((allocation) => (
                  <View key={allocation.id} style={styles.allocationRow}>
                    <Text style={styles.allocationText}>{formatAllocationLine(allocation)}</Text>
                  </View>
                ))}
              </View>
            </SeniorCard>
          ) : null}

          <SeniorCard title="Receipt" testID="ledger-detail-receipt-card">
            {hasReceipt ? (
              <View style={styles.receiptBlock}>
                <Text style={styles.bodyText}>
                  Receipt image is attached and loaded on demand when opened.
                </Text>
                {onViewReceipt !== undefined && item.receipt_storage_path !== null ? (
                  <SeniorButton
                    label="View Receipt"
                    variant="secondary"
                    fullWidth
                    onPress={() => {
                      if (item.receipt_storage_path !== null) {
                        void onViewReceipt(item.receipt_storage_path);
                      }
                    }}
                    testID="ledger-detail-view-receipt-button"
                  />
                ) : null}
              </View>
            ) : (
              <Text style={styles.metaText}>No receipt attached to this entry.</Text>
            )}
          </SeniorCard>

          <SeniorButton
            label="Back to Ledger"
            variant="primary"
            fullWidth
            onPress={onClose}
            testID="ledger-detail-close-bottom"
          />
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  sheetContainer: {
    flex: 1,
    backgroundColor: COLORS.background,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: SPACING.lg,
    paddingVertical: SPACING.md,
    backgroundColor: COLORS.surface,
    borderBottomWidth: 1.5,
    borderBottomColor: COLORS.border,
  },
  sheetTitle: {
    fontSize: TYPOGRAPHY.title,
    lineHeight: LINE_HEIGHTS.title,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  scroll: {
    flex: 1,
  },
  content: {
    padding: SPACING.lg,
    gap: SPACING.lg,
  },
  bodyText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textPrimary,
  },
  metaText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    color: COLORS.textSecondary,
    fontWeight: '600',
  },
  warningText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.warningText,
    fontWeight: '600',
  },
  allocationList: {
    gap: SPACING.sm,
  },
  allocationRow: {
    backgroundColor: COLORS.surfaceMuted,
    borderRadius: RADII.sm,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
  },
  allocationText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textPrimary,
    fontWeight: '600',
  },
  receiptBlock: {
    gap: SPACING.md,
  },
});
