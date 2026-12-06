import type { Metadata } from 'next';
import Link from 'next/link';
import { SignOutButton } from '@/components/sign-out-button';
import { requireWebSession } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Admin Console | Building Maintenance & Cash Ledger',
};

export default async function AdminHomePage() {
  const { profile } = await requireWebSession(['admin']);
  const displayName = profile.full_name.trim() || profile.email;

  return (
    <main className="portal-shell">
      <header className="portal-topbar">
        <div className="portal-topbar-meta">
          <p className="eyebrow">Administration</p>
          <p className="lead">
            Signed in as: <strong className="break-anywhere">{profile.email}</strong>
          </p>
        </div>

        <nav className="portal-nav" aria-label="Admin navigation">
          <span className="role-badge role-badge--active">{profile.role}</span>
          <Link href="/m" className="btn btn-secondary">
            Member Portal
          </Link>
          <SignOutButton label="Sign Out" variant="secondary" />
        </nav>
      </header>

      <section className="card" aria-labelledby="admin-heading">
        <header className="card-header">
          <h1 id="admin-heading">Administrator Console</h1>
          <p className="lead">
            Welcome, {displayName}. Your administrator access is verified against the live database.
          </p>
        </header>

        <div className="detail-grid">
          <div className="detail-tile">
            <span className="detail-tile-label">Administrator</span>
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
          <strong>Sprint 1 Shell:</strong> The full Admin sidebar layout and{' '}
          <code>/admin/users</code> approval &amp; role-management tools arrive in{' '}
          <code>WEB-06a + WEB-08</code>.
        </div>
      </section>
    </main>
  );
}
