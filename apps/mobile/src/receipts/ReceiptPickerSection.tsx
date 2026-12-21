import {
  ActivityIndicator,
  Image,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  COLORS,
  LINE_HEIGHTS,
  RADII,
  SPACING,
  TYPOGRAPHY,
} from '../ui/theme.js';
import { SeniorButton } from '../ui/SeniorButton.js';
import { SeniorCard } from '../ui/SeniorCard.js';
import { RECEIPT_TARGET_MAX_BYTES } from './receipt-capture.js';

export interface ReceiptPickerSectionProps {
  readonly receiptUri: string | null;
  readonly receiptSizeBytes?: number | null | undefined;
  readonly isCompressing?: boolean | undefined;
  readonly errorMessage?: string | null | undefined;
  readonly disabled?: boolean | undefined;
  readonly title?: string | undefined;
  readonly onPickCamera: () => void;
  readonly onPickGallery: () => void;
  readonly onRemove: () => void;
  readonly onPreviewPress?: (() => void) | undefined;
  readonly testID?: string | undefined;
}

export function formatReceiptSizeKb(sizeBytes: number | null | undefined): string {
  if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return `Compressed under ${String(Math.round(RECEIPT_TARGET_MAX_BYTES / 1024))} KB`;
  }
  const kb = Math.max(1, Math.round(sizeBytes / 1024));
  const capKb = Math.round(RECEIPT_TARGET_MAX_BYTES / 1024);
  return `${String(kb)} KB (max ${String(capKb)} KB)`;
}

export function ReceiptPickerSection({
  receiptUri,
  receiptSizeBytes,
  isCompressing = false,
  errorMessage,
  disabled = false,
  title = 'Receipt Photo',
  onPickCamera,
  onPickGallery,
  onRemove,
  onPreviewPress,
  testID,
}: ReceiptPickerSectionProps) {
  const actionsDisabled = disabled || isCompressing;

  return (
    <SeniorCard
      title={title}
      subtitle="Optional • Automatically compressed under 500 KB"
      {...(testID !== undefined ? { testID } : {})}
    >
      {typeof errorMessage === 'string' && errorMessage.trim().length > 0 ? (
        <View
          accessibilityRole="alert"
          style={styles.errorBanner}
          testID="receipt-picker-error"
        >
          <Text style={styles.errorText}>{errorMessage}</Text>
        </View>
      ) : null}

      {isCompressing ? (
        <View style={styles.compressingRow} testID="receipt-picker-compressing">
          <ActivityIndicator size="small" color={COLORS.primary} />
          <Text style={styles.compressingText}>Compressing receipt photo…</Text>
        </View>
      ) : null}

      {receiptUri !== null && receiptUri.trim().length > 0 ? (
        <View style={styles.previewContainer} testID="receipt-picker-preview">
          {onPreviewPress !== undefined ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="View full receipt photo"
              onPress={onPreviewPress}
              style={styles.thumbnailFrame}
            >
              <Image
                source={{ uri: receiptUri }}
                style={styles.thumbnailImage}
                resizeMode="cover"
                accessibilityLabel="Receipt photo thumbnail"
              />
            </Pressable>
          ) : (
            <View style={styles.thumbnailFrame}>
              <Image
                source={{ uri: receiptUri }}
                style={styles.thumbnailImage}
                resizeMode="cover"
                accessibilityLabel="Receipt photo thumbnail"
              />
            </View>
          )}

          <Text style={styles.sizeIndicator} testID="receipt-picker-size">
            {formatReceiptSizeKb(receiptSizeBytes)}
          </Text>

          <SeniorButton
            label="Remove Receipt"
            variant="danger"
            fullWidth
            disabled={actionsDisabled}
            onPress={onRemove}
            testID="receipt-picker-remove-btn"
          />
        </View>
      ) : (
        <View style={styles.buttonGroup}>
          <SeniorButton
            label="Take Receipt Photo"
            variant="primary"
            fullWidth
            disabled={actionsDisabled}
            loading={isCompressing}
            onPress={onPickCamera}
            testID="receipt-picker-camera-btn"
          />
          <SeniorButton
            label="Choose from Gallery"
            variant="secondary"
            fullWidth
            disabled={actionsDisabled}
            onPress={onPickGallery}
            testID="receipt-picker-gallery-btn"
          />
        </View>
      )}
    </SeniorCard>
  );
}

const styles = StyleSheet.create({
  errorBanner: {
    backgroundColor: COLORS.dangerSurface,
    borderColor: COLORS.dangerBorder,
    borderWidth: 1.5,
    borderRadius: RADII.md,
    padding: SPACING.md,
  },
  errorText: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    fontWeight: '600',
    color: COLORS.dangerText,
  },
  compressingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.md,
    paddingVertical: SPACING.sm,
  },
  compressingText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textSecondary,
    fontWeight: '600',
  },
  previewContainer: {
    gap: SPACING.md,
  },
  thumbnailFrame: {
    width: '100%',
    height: 180,
    borderRadius: RADII.md,
    overflow: 'hidden',
    borderWidth: 1.5,
    borderColor: COLORS.borderStrong,
    backgroundColor: COLORS.surfaceMuted,
  },
  thumbnailImage: {
    width: '100%',
    height: '100%',
  },
  sizeIndicator: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    color: COLORS.textSecondary,
    fontWeight: '600',
  },
  buttonGroup: {
    gap: SPACING.md,
  },
});
