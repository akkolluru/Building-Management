import { useState } from 'react';
import { SafeAreaView, ScrollView, StyleSheet, Text, View } from 'react-native';
import { COLORS, LINE_HEIGHTS, SENIOR_THEME, SPACING, TYPOGRAPHY, SeniorButton, SeniorCard } from '../ui/index.js';
import { useAuth } from './AuthProvider.js';
import { GoogleSignInError } from './google-signin.js';

export interface SignInScreenViewProps {
  isRevoked: boolean;
  revocationMessage?: string | null | undefined;
  onSignInWithGoogle: () => Promise<void>;
}

const DEFAULT_REVOCATION_BANNER =
  'Your access to this building was revoked. Local data on this device has been cleared. Contact your building administrator or sign in with an approved Google account.';

export function SignInScreenView({
  isRevoked,
  revocationMessage,
  onSignInWithGoogle,
}: SignInScreenViewProps) {
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleSignIn = async () => {
    setErrorMessage(null);
    setIsSigningIn(true);
    try {
      await onSignInWithGoogle();
    } catch (err: unknown) {
      if (err instanceof GoogleSignInError && err.code === 'CANCELLED') {
        return;
      }
      const message =
        err instanceof Error && err.message.length > 0
          ? err.message
          : 'Unable to sign in with Google right now. Please try again.';
      setErrorMessage(message);
    } finally {
      setIsSigningIn(false);
    }
  };

  const bannerText =
    revocationMessage !== null && revocationMessage !== undefined && revocationMessage.length > 0
      ? revocationMessage
      : isRevoked
        ? DEFAULT_REVOCATION_BANNER
        : null;

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView
        contentContainerStyle={styles.container}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.headerBlock}>
          <Text style={styles.appTitle}>Building Accounts</Text>
          <Text style={styles.appSubtitle}>
            Sign in with your Google account to view building finances and maintenance records.
          </Text>
        </View>

        {bannerText !== null ? (
          <SeniorCard
            tone="danger"
            title="Access Revoked"
            testID="signin-revocation-banner"
          >
            <Text style={styles.bannerText}>{bannerText}</Text>
          </SeniorCard>
        ) : null}

        {errorMessage !== null ? (
          <SeniorCard
            tone="warning"
            title="Sign-In Not Completed"
            testID="signin-error-banner"
          >
            <Text style={styles.warningText}>{errorMessage}</Text>
          </SeniorCard>
        ) : null}

        <SeniorCard title="Google Sign-In">
          <Text style={styles.bodyText}>
            Tap the button below and choose the Google account registered with your building.
          </Text>
          <SeniorButton
            label="Sign in with Google"
            variant="primary"
            fullWidth
            loading={isSigningIn}
            onPress={() => {
              void handleSignIn();
            }}
            testID="signin-google-button"
          />
        </SeniorCard>
      </ScrollView>
    </SafeAreaView>
  );
}

export function SignInScreen() {
  const { status, revocationMessage, signInWithGoogle } = useAuth();
  return (
    <SignInScreenView
      isRevoked={status === 'revoked'}
      revocationMessage={revocationMessage}
      onSignInWithGoogle={signInWithGoogle}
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
    justifyContent: 'center',
  },
  headerBlock: {
    gap: SPACING.sm,
  },
  appTitle: {
    fontSize: 28,
    lineHeight: 36,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  appSubtitle: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textSecondary,
  },
  bodyText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.textPrimary,
  },
  bannerText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.dangerText,
  },
  warningText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    color: COLORS.warningText,
  },
});

export const SIGN_IN_PRIMARY_CTA_MIN_HEIGHT_DP = SENIOR_THEME.primaryCtaHeightDp;
