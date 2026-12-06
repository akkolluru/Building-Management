import type { UserRole } from '@repo/shared';
import type { Metadata } from 'next';
import Link from 'next/link';
import { requireWebSession } from '@/lib/auth/session';
import { createServerCookieClient } from '@/lib/supabase/clients';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Admin Console | Building Maintenance & Cash Ledger',
};

interface UserCountRow {
  role: UserRole;
  revoked_at: string | null;
}

export default async function AdminHomePage() {
  const { profile } = await requireWebSession(['admin']);
  const displayName = profile.full_name.trim() || profile.email;

  const supabase = await createServerCookieClient();
  const { data: rows, error } = await supabase
    .from('users')
    .select('role, revoked_at')
    .returns<UserCountRow[]>();

  if (error) {
    throw new Error(`Failed loading admin overview counts: ${error.message}`);
  }

  let pendingCount = 0;
  let activeCount = 0;
  let revokedCount = 0;

  for (const row of rows ?? []) {
    if (row.revoked_at !== null || row.role === 'revoked') {
      revokedCount += 1;
    } else if (row.role === 'pending') {
      pendingCount += 1;
    } else if (row.role === 'member' || row.role === 'treasurer' || row.role === 'admin') {
      activeCount += 1;
    }
  }

  return (
    <div className="admin-page-stack">
      <section className="card" aria-labelledby="admin-heading">
        <header className="card-header">
          <p className="eyebrow">Overview</p>
          <h1 id="admin-heading">Administrator Console</h1>
          <p className="lead">
            Welcome, {displayName}. Review access requests, govern user roles and flat assignments,
            and oversee apartment administration.
          </p>
        </header>

        {pendingCount > 0 ? (
          <div className="alert alert-info" role="status">
            <strong>
              {pendingCount} pending access {pendingCount === 1 ? 'request' : 'requests'} awaiting
              review.
            </strong>
            <span>
              Verify flat details and approve or revoke accounts in the Users &amp; Access panel.
            </span>
          </div>
        ) : (
          <div className="alert alert-success" role="status">
            <strong>All caught up:</strong> There are currently 0 pending access requests.
          </div>
        )}

        <div className="detail-grid" aria-label="Account summary metrics">
          <div className="detail-tile">
            <span className="detail-tile-label">Pending Requests</span>
            <span className="detail-tile-value" data-testid="overview-pending-count">
              {pendingCount}
            </span>
          </div>
          <div className="detail-tile">
            <span className="detail-tile-label">Active Users</span>
            <span className="detail-tile-value" data-testid="overview-active-count">
              {activeCount}
            </span>
          </div>
          <div className="detail-tile">
            <span className="detail-tile-label">Revoked Users</span>
            <span className="detail-tile-value" data-testid="overview-revoked-count">
              {revokedCount}
            </span>
          </div>
        </div>

        <div className="actions-row">
          <Link href="/admin/users" className="btn btn-primary">
            {pendingCount > 0
              ? `Review Pending Requests (${pendingCount})`
              : 'Manage Users & Access'}
          </Link>
          <Link href="/m" className="btn btn-secondary">
            Member Portal
          </Link>
        </div>
      </section>

      <section className="card" aria-labelledby="roadmap-heading">
        <header className="card-header">
          <p className="eyebrow">Roadmap</p>
          <h2 id="roadmap-heading">Upcoming Administration Modules (Sprint 2–7)</h2>
          <p className="lead">
            Navigation entries in the sidebar reserve routes for upcoming sprint deliverables
            without broken links.
          </p>
        </header>

        <div className="detail-grid">
          <div className="detail-tile">
            <span className="detail-tile-label">Sprint 2</span>
            <span className="detail-tile-value">Settings, Flats &amp; Categories</span>
          </div>
          <div className="detail-tile">
            <span className="detail-tile-label">Sprint 3 &amp; 4</span>
            <span className="detail-tile-value">Maintenance Grid &amp; Cash/Bank Ledger</span>
          </div>
          <div className="detail-tile">
            <span className="detail-tile-label">Sprint 5 &amp; 7</span>
            <span className="detail-tile-value">Audit Log &amp; AI Parse Inspector</span>
          </div>
        </div>
      </section>
    </div>
  );
}
