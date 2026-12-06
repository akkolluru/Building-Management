import type { Metadata } from 'next';
import Link from 'next/link';
import { SignOutButton } from '@/components/sign-out-button';
import { requireWebSession } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Member Portal | Building Maintenance & Cash Ledger',
};

export default async function MemberPortalPage() {
  const { profile } = await requireWebSession(['member', 'treasurer', 'admin']);
  const displayName = profile.full_name.trim() || profile.email;

  return (
    <main className="portal-shell">
      <header className="portal-topbar">
        <div className="portal-topbar-meta">
          <p className="eyebrow">Resident &amp; Treasurer Portal</p>
          <p className="lead">
            Signed in as: <strong className="break-anywhere">{profile.email}</strong>
          </p>
        </div>

        <nav className="portal-nav" aria-label="Portal navigation">
          <span className="role-badge role-badge--active">{profile.role}</span>
          {profile.role === 'admin' ? (
            <Link href="/admin" className="btn btn-secondary">
              Admin Console
            </Link>
          ) : null}
          <SignOutButton label="Sign Out" variant="secondary" />
        </nav>
      </header>

      <section className="card" aria-labelledby="member-heading">
        <header className="card-header">
          <h1 id="member-heading">Welcome, {displayName}</h1>
          <p className="lead">
            Your building portal session is verified and active with live database role{' '}
            <strong>{profile.role}</strong>.
          </p>
        </header>

        <div className="detail-grid">
          <div className="detail-tile">
            <span className="detail-tile-label">Account Name</span>
            <span className="detail-tile-value">{displayName}</span>
          </div>
          <div className="detail-tile">
            <span className="detail-tile-label">Email</span>
            <span className="detail-tile-value break-anywhere">{profile.email}</span>
          </div>
          <div className="detail-tile">
            <span className="detail-tile-label">Role</span>
            <span className="detail-tile-value">{profile.role}</span>
          </div>
        </div>

        <div className="alert alert-info" role="status">
          <strong>Sprint 2 Roadmap:</strong> Live cash &amp; bank balances, the building transaction
          ledger, and the 20-flat monthly maintenance grid arrive in Sprint 2.
        </div>
      </section>
    </main>
  );
}
