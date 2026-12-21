import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Modal,
  SafeAreaView,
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

export interface ReceiptViewerModalProps {
  readonly visible: boolean;
  readonly title?: string | undefined;
  /** Controlled URI if caller already resolved the receipt. */
  readonly imageUri?: string | null | undefined;
  /** Controlled loading flag (used when caller manages async state). */
  readonly loading?: boolean | undefined;
  /** Controlled error message (used when caller manages async state). */
  readonly errorMessage?: string | null | undefined;
  /** Lazy loader invoked ONLY when the modal opens (never in list queries). */
  readonly onLoadReceipt?: (() => Promise<string>) | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly onClose: () => void;
  readonly testID?: string | undefined;
}

export function ReceiptViewerModal({
  visible,
  title = 'Receipt Photo',
  imageUri,
  loading,
  errorMessage,
  onLoadReceipt,
  onRetry,
  onClose,
  testID,
}: ReceiptViewerModalProps) {
  const [internalUri, setInternalUri] = useState<string | null>(null);
  const [internalLoading, setInternalLoading] = useState(false);
  const [internalError, setInternalError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    if (!visible || !onLoadReceipt || imageUri !== undefined) {
      return;
    }

    let cancelled = false;
    setInternalLoading(true);
    setInternalError(null);

    onLoadReceipt()
      .then((resolvedUri) => {
        if (!cancelled) {
          setInternalUri(resolvedUri);
          setInternalLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setInternalError(
            err instanceof Error ? err.message : 'Unable to load receipt photo. Please try again.',
          );
          setInternalLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [visible, onLoadReceipt, imageUri, reloadNonce]);

  const handleRetry = useCallback(() => {
    if (onRetry !== undefined) {
      onRetry();
      return;
    }
    setReloadNonce((n) => n + 1);
  }, [onRetry]);

  const effectiveLoading = loading ?? internalLoading;
  const effectiveError = errorMessage !== undefined ? errorMessage : internalError;
  const effectiveUri = imageUri !== undefined ? imageUri : internalUri;

  return (
    <Modal
      visible={visible}
      animationType="fade"
      transparent={false}
      onRequestClose={onClose}
      {...(testID !== undefined ? { testID } : {})}
    >
      <SafeAreaView style={styles.root}>
        <View style={styles.header}>
          <Text style={styles.title} accessibilityRole="header">
            {title}
          </Text>
        </View>

        <View style={styles.body}>
          {effectiveLoading ? (
            <View style={styles.centeredState} testID="receipt-viewer-loading">
              <ActivityIndicator size="large" color={COLORS.primary} />
              <Text style={styles.statusText}>Loading receipt photo…</Text>
            </View>
          ) : effectiveError !== null && effectiveError.trim().length > 0 ? (
            <View
              accessibilityRole="alert"
              style={styles.errorCard}
              testID="receipt-viewer-error"
            >
              <Text style={styles.errorText}>{effectiveError}</Text>
              <SeniorButton
                label="Retry"
                variant="primary"
                fullWidth
                onPress={handleRetry}
                testID="receipt-viewer-retry-btn"
              />
            </View>
          ) : effectiveUri !== null && effectiveUri.trim().length > 0 ? (
            <Image
              source={{ uri: effectiveUri }}
              style={styles.fullImage}
              resizeMode="contain"
              accessibilityLabel="Full receipt photo"
              testID="receipt-viewer-image"
            />
          ) : (
            <View style={styles.centeredState}>
              <Text style={styles.statusText}>No receipt photo available.</Text>
            </View>
          )}
        </View>

        <View style={styles.footer}>
          <SeniorButton
            label="Close"
            variant="secondary"
            fullWidth
            onPress={onClose}
            testID="receipt-viewer-close-btn"
          />
        </View>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: COLORS.background,
  },
  header: {
    paddingHorizontal: SPACING.lg,
    paddingVertical: SPACING.md,
    borderBottomWidth: 1.5,
    borderBottomColor: COLORS.border,
    backgroundColor: COLORS.surface,
  },
  title: {
    fontSize: TYPOGRAPHY.title,
    lineHeight: LINE_HEIGHTS.title,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  body: {
    flex: 1,
    padding: SPACING.lg,
    justifyContent: 'center',
    alignItems: 'center',
  },
  centeredState: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: SPACING.md,
  },
  statusText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textSecondary,
    textAlign: 'center',
  },
  errorCard: {
    width: '100%',
    backgroundColor: COLORS.dangerSurface,
    borderColor: COLORS.dangerBorder,
    borderWidth: 1.5,
    borderRadius: RADII.lg,
    padding: SPACING.lg,
    gap: SPACING.lg,
  },
  errorText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    fontWeight: '600',
    color: COLORS.dangerText,
  },
  fullImage: {
    width: '100%',
    height: '100%',
    borderRadius: RADII.md,
    backgroundColor: COLORS.surfaceMuted,
  },
  footer: {
    padding: SPACING.lg,
    borderTopWidth: 1.5,
    borderTopColor: COLORS.border,
    backgroundColor: COLORS.surface,
  },
});
