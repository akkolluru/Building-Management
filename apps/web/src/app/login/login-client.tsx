'use client';

import { useState } from 'react';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

interface LoginClientProps {
  initialError: string | null;
}

export function LoginClient({ initialError }: LoginClientProps) {
  const [isRedirecting, setIsRedirecting] = useState(false);
  const [clientError, setClientError] = useState<string | null>(null);

  const displayedError = clientError ?? initialError;

  async function handleGoogleSignIn() {
    if (isRedirecting) {
      return;
    }

    setIsRedirecting(true);
    setClientError(null);

    try {
      const supabase = getBrowserSupabaseClient();
      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: `${window.location.origin}/auth/callback`,
          queryParams: {
            prompt: 'select_account',
          },
        },
      });

      if (error) {
        setClientError('Unable to start Google sign-in. Please try again.');
        setIsRedirecting(false);
      }
    } catch {
      setClientError('Unable to reach authentication service. Please try again.');
      setIsRedirecting(false);
    }
  }

  return (
    <main className="auth-shell">
      <section className="card auth-card" aria-labelledby="login-heading">
        <header className="card-header">
          <p className="eyebrow">Apartment Financial Portal</p>
          <h1 id="login-heading">Building Maintenance &amp; Cash Ledger</h1>
          <p className="lead">
            Sign in with your verified Google account to access flat maintenance records, cash &amp;
            bank balances, and treasurer updates.
          </p>
        </header>

        {displayedError ? (
          <div className="alert alert-error" role="alert">
            <strong>Sign-in error:</strong> {displayedError}
          </div>
        ) : null}

        <div className="form-stack">
          <button
            type="button"
            className="btn btn-primary btn-full"
            onClick={handleGoogleSignIn}
            disabled={isRedirecting}
          >
            <svg
              aria-hidden="true"
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
            >
              <path
                d="M21.8 12.23c0-.72-.06-1.41-.18-2.08H12v3.94h5.5a4.7 4.7 0 0 1-2.04 3.08v2.56h3.3c1.93-1.78 3.04-4.4 3.04-7.5Z"
                fill="#ffffff"
              />
              <path
                d="M12 22c2.76 0 5.07-.91 6.76-2.47l-3.3-2.56c-.91.61-2.08.97-3.46.97-2.66 0-4.91-1.8-5.72-4.21H2.87v2.64A10.2 10.2 0 0 0 12 22Z"
                fill="#e2e8f0"
              />
              <path
                d="M6.28 13.73a6.12 6.12 0 0 1 0-3.46V7.63H2.87a10.2 10.2 0 0 0 0 8.74l3.41-2.64Z"
                fill="#cbd5e1"
              />
              <path
                d="M12 6.06c1.5 0 2.85.52 3.91 1.53l2.93-2.93C17.06 3 14.76 2 12 2a10.2 10.2 0 0 0-9.13 5.63l3.41 2.64c.81-2.41 3.06-4.21 5.72-4.21Z"
                fill="#f8fafc"
              />
            </svg>
            <span>{isRedirecting ? 'Redirecting to Google...' : 'Continue with Google'}</span>
          </button>

          <p className="field-hint">
            Only verified Google accounts are supported. New accounts require administrator approval
            before apartment records become visible.
          </p>
        </div>
      </section>
    </main>
  );
}
