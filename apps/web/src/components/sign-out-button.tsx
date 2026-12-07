'use client';

import { useState } from 'react';
import { clearPwaCaches } from '@/lib/pwa/cache';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

interface SignOutButtonProps {
  label?: string;
  pendingLabel?: string;
  variant?: 'primary' | 'secondary';
  fullWidth?: boolean;
  redirectTo?: string;
}

export function SignOutButton({
  label = 'Sign out',
  pendingLabel = 'Signing out...',
  variant = 'secondary',
  fullWidth = false,
  redirectTo = '/login',
}: SignOutButtonProps) {
  const [isSigningOut, setIsSigningOut] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  async function handleSignOut() {
    if (isSigningOut) {
      return;
    }

    setIsSigningOut(true);
    setErrorMessage(null);

    try {
      const supabase = getBrowserSupabaseClient();
      const { error } = await supabase.auth.signOut();
      if (error) {
        await supabase.auth.signOut({ scope: 'local' });
      }
      await clearPwaCaches();
      window.location.assign(redirectTo);
    } catch {
      setErrorMessage('Unable to clear your session cleanly. Please try again.');
      setIsSigningOut(false);
    }
  }

  const buttonClasses = [
    'btn',
    variant === 'primary' ? 'btn-primary' : 'btn-secondary',
    fullWidth ? 'btn-full' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className="form-stack">
      <button
        type="button"
        className={buttonClasses}
        onClick={handleSignOut}
        disabled={isSigningOut}
      >
        {isSigningOut ? pendingLabel : label}
      </button>
      {errorMessage ? (
        <p className="field-error" role="alert">
          {errorMessage}
        </p>
      ) : null}
    </div>
  );
}
