import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getCurrentUserSession, getRoleHomePath } from '@/lib/auth/session';
import { LoginClient } from './login-client';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Sign In | Building Maintenance & Cash Ledger',
};

type SearchParamValue = string | string[] | undefined;

const AUTH_ERROR_MESSAGES: Record<string, string> = {
  oauth_cancelled: 'Google sign-in was cancelled. Please select an account to continue.',
  access_denied: 'Google sign-in was cancelled. Please select an account to continue.',
  missing_code:
    'Sign-in could not be completed because the verification code was missing. Please try again.',
  exchange_failed:
    'Sign-in verification failed or expired. Please try continuing with Google again.',
  google_only: 'Only verified Google accounts are permitted to access this portal.',
  profile_missing:
    'Your account profile could not be initialized. Please try again or contact your building administrator.',
  auth_error: 'Unable to sign in right now. Please try again.',
};

function resolveErrorMessage(rawError: SearchParamValue): string | null {
  const errorCode = Array.isArray(rawError) ? rawError[0] : rawError;
  const trimmed = errorCode?.trim();
  if (!trimmed) {
    return null;
  }

  return AUTH_ERROR_MESSAGES[trimmed] ?? AUTH_ERROR_MESSAGES.auth_error ?? null;
}

export default async function LoginPage({
  searchParams,
}: Readonly<{
  searchParams: Promise<{ error?: SearchParamValue }>;
}>) {
  const session = await getCurrentUserSession();
  if (session.status === 'authenticated') {
    redirect(getRoleHomePath(session.profile.role));
  }

  const resolvedParams = await searchParams;
  const initialError = resolveErrorMessage(resolvedParams.error);

  return <LoginClient initialError={initialError} />;
}
