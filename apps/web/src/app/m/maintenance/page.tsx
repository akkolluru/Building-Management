import type { Metadata } from 'next';
import Link from 'next/link';
import { requireWebSession } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: '20-Flat Maintenance | Apartment Maintenance Ledger',
};

export default async function MemberMaintenancePlaceholderPage() {
  await requireWebSession(['member', 'treasurer', 'admin']);

  return (
    <section className="card" aria-labelledby="member-maintenance-heading">
      <header className="card-header">
        <h1 id="member-maintenance-heading">20-Flat Maintenance</h1>
        <p className="lead">
          Monthly 20-flat maintenance payment statuses and arrears summary arrive in WEB-05.
        </p>
      </header>

      <div className="actions-row">
        <Link href="/m" className="btn btn-secondary">
          Back to Live Balances
        </Link>
      </div>
    </section>
  );
}
