import { MAX_REQUESTED_FLAT_LENGTH, MAX_REQUESTED_NAME_LENGTH } from '@repo/shared';
import { useState } from 'react';
import {
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { AccessRequestInput } from '../contracts/index.js';
import {
  COLORS,
  LINE_HEIGHTS,
  MIN_TOUCH_TARGET_DP,
  RADII,
  SPACING,
  TYPOGRAPHY,
  SeniorButton,
  SeniorCard,
} from '../ui/index.js';
import { useAuth } from './AuthProvider.js';
import { AccessRequestValidationError, validateAccessRequestInput } from './auth-controller.js';

export interface PendingApprovalScreenViewProps {
  email: string;
  onSubmitAccessRequest: (input: AccessRequestInput) => Promise<void>;
  onRefreshProfile: () => Promise<void>;
  onSignOut: () => Promise<void>;
}

export function PendingApprovalScreenView({
  email,
  onSubmitAccessRequest,
  onRefreshProfile,
  onSignOut,
}: PendingApprovalScreenViewProps) {
  const [requestedName, setRequestedName] = useState('');
  const [requestedFlatNumber, setRequestedFlatNumber] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);

  const handleSubmit = async () => {
    setFeedbackError(null);
    setFeedbackSuccess(null);

    try {
      validateAccessRequestInput({ requestedName, requestedFlatNumber });
    } catch (err: unknown) {
      if (err instanceof AccessRequestValidationError) {
        setFeedbackError(err.message);
        return;
      }
      setFeedbackError('Please check your name and flat number.');
      return;
    }

    setIsSubmitting(true);
    try {
      await onSubmitAccessRequest({ requestedName, requestedFlatNumber });
      setFeedbackSuccess(
        'Access request saved. Your building administrator will review your details.',
      );
    } catch (err: unknown) {
      setFeedbackError(
        err instanceof Error && err.message.length > 0
          ? err.message
          : 'Unable to submit your access request right now. Please try again.',
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRefresh = async () => {
    setFeedbackError(null);
    setIsRefreshing(true);
    try {
      await onRefreshProfile();
    } catch (err: unknown) {
      setFeedbackError(
        err instanceof Error && err.message.length > 0
          ? err.message
          : 'Unable to check approval status right now. Please try again.',
      );
    } finally {
      setIsRefreshing(false);
    }
  };

  const handleSignOut = async () => {
    setFeedbackError(null);
    setIsSigningOut(true);
    try {
      await onSignOut();
    } catch (err: unknown) {
      setFeedbackError(
        err instanceof Error && err.message.length > 0
          ? err.message
          : 'Unable to sign out right now. Please try again.',
      );
    } finally {
      setIsSigningOut(false);
    }
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView
        contentContainerStyle={styles.container}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.headerBlock}>
          <Text style={styles.title}>Approval Pending</Text>
          <Text style={styles.subtitle}>
            Your building administrator needs to approve your account before you can view building
            records.
          </Text>
        </View>

        <SeniorCard title="Account" testID="pending-account-card">
          <Text style={styles.signedInText} testID="pending-signed-in-email">
            Signed in as: {email}
          </Text>
          <SeniorButton
            label="Use a different Google account (Sign Out)"
            variant="secondary"
            fullWidth
            loading={isSigningOut}
            disabled={isSubmitting || isRefreshing}
            onPress={() => {
              void handleSignOut();
            }}
            testID="pending-signout-button"
          />
        </SeniorCard>

        <SeniorCard
          title="Help Your Admin Identify You (Optional)"
          subtitle="Enter your name and flat number as plain text."
        >
          <View style={styles.fieldGroup}>
            <Text style={styles.label}>
              Your Name (optional, max {MAX_REQUESTED_NAME_LENGTH} characters)
            </Text>
            <TextInput
              value={requestedName}
              onChangeText={setRequestedName}
              maxLength={MAX_REQUESTED_NAME_LENGTH}
              placeholder="e.g., Ramesh Sharma"
              placeholderTextColor={COLORS.borderStrong}
              autoCapitalize="words"
              style={styles.input}
              testID="pending-name-input"
            />
          </View>

          <View style={styles.fieldGroup}>
            <Text style={styles.label}>
              Flat Number (optional, max {MAX_REQUESTED_FLAT_LENGTH} characters)
            </Text>
            <TextInput
              value={requestedFlatNumber}
              onChangeText={setRequestedFlatNumber}
              maxLength={MAX_REQUESTED_FLAT_LENGTH}
              placeholder="e.g., 204"
              placeholderTextColor={COLORS.borderStrong}
              autoCapitalize="characters"
              style={styles.input}
              testID="pending-flat-input"
            />
          </View>

          {feedbackError !== null ? (
            <Text style={styles.errorText} testID="pending-error-message">
              {feedbackError}
            </Text>
          ) : null}

          {feedbackSuccess !== null ? (
            <Text style={styles.successText} testID="pending-success-message">
              {feedbackSuccess}
            </Text>
          ) : null}

          <SeniorButton
            label="Submit Access Request"
            variant="primary"
            fullWidth
            loading={isSubmitting}
            disabled={isRefreshing || isSigningOut}
            onPress={() => {
              void handleSubmit();
            }}
            testID="pending-submit-button"
          />
        </SeniorCard>

        <SeniorCard title="Already Approved?">
          <SeniorButton
            label="Check Approval Status"
            variant="secondary"
            fullWidth
            loading={isRefreshing}
            disabled={isSubmitting || isSigningOut}
            onPress={() => {
              void handleRefresh();
            }}
            testID="pending-refresh-button"
          />
        </SeniorCard>
      </ScrollView>
    </SafeAreaView>
  );
}

export function PendingApprovalScreen() {
  const { profile, submitAccessRequest, refreshProfile, signOut } = useAuth();
  return (
    <PendingApprovalScreenView
      email={profile?.email ?? 'Unknown account'}
      onSubmitAccessRequest={submitAccessRequest}
      onRefreshProfile={refreshProfile}
      onSignOut={signOut}
    />
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: COLORS.background,
  },
  container: {
    flexGrow: 1,
    padding: SPACING.xl,
    gap: SPACING.lg,
  },
  headerBlock: {
    gap: SPACING.sm,
  },
  title: {
    fontSize: 28,
    lineHeight: 36,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  subtitle: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textSecondary,
  },
  signedInText: {
    fontSize: TYPOGRAPHY.bodyLarge,
    lineHeight: LINE_HEIGHTS.bodyLarge,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  fieldGroup: {
    gap: SPACING.xs,
  },
  label: {
    fontSize: TYPOGRAPHY.label,
    lineHeight: LINE_HEIGHTS.label,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  input: {
    minHeight: MIN_TOUCH_TARGET_DP + 4,
    borderWidth: 1.5,
    borderColor: COLORS.borderStrong,
    borderRadius: RADII.md,
    backgroundColor: COLORS.surface,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textPrimary,
  },
  errorText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    fontWeight: '700',
    color: COLORS.dangerText,
  },
  successText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    fontWeight: '700',
    color: COLORS.creditText,
  },
});
