import type { Metadata } from 'next';
import { SignOutButton } from '@/components/sign-out-button';
import { requireWebSession } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Access Revoked | Building Maintenance & Cash Ledger',
};

export default async function RevokedPage() {
  const { profile } = await requireWebSession(['revoked']);

  return (
    <main className="auth-shell">
      <section className="card auth-card" aria-labelledby="revoked-heading">
        <header className="card-header">
          <div>
            <span className="role-badge role-badge--revoked">Revoked</span>
          </div>
          <h1 id="revoked-heading">Account Access Revoked</h1>
          <p className="lead">
            Your access to the Building Maintenance &amp; Cash Ledger portal has been revoked by an
            administrator.
          </p>
        </header>

        <p className="identity-banner">
          <span className="identity-label">Signed in as: </span>
          <strong className="break-anywhere">{profile.email}</strong>
        </p>

        <p className="field-hint">
          If you believe this is a mistake or need to sign in with another Google account, sign out
          below and contact your building administrator.
        </p>

        <SignOutButton
          label="Sign out & use a different account"
          pendingLabel="Signing out..."
          variant="primary"
          fullWidth
        />
      </section>
    </main>
  );
}
