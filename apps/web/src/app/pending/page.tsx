import type { Metadata } from 'next';
import { requireWebSession } from '@/lib/auth/session';
import { PendingClient } from './pending-client';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Approval Pending | Building Maintenance & Cash Ledger',
};

export default async function PendingPage() {
  const { profile } = await requireWebSession(['pending']);

  return (
    <PendingClient
      email={profile.email}
      initialRequestedName={profile.requested_name}
      initialRequestedFlatNumber={profile.requested_flat_number}
    />
  );
}
