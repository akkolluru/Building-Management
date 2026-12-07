import type { Metadata } from 'next';
import Link from 'next/link';
import { requireWebSession } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Ledger | Apartment Maintenance Ledger',
};

export default async function MemberLedgerPlaceholderPage() {
  await requireWebSession(['member', 'treasurer', 'admin']);

  return (
    <section className="card" aria-labelledby="member-ledger-heading">
      <header className="card-header">
        <h1 id="member-ledger-heading">Transaction Ledger</h1>
        <p className="lead">
          Read-only apartment credits, expenses, transfers, and receipt photos arrive in WEB-04.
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
