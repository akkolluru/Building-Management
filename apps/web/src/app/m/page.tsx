import type { Metadata } from 'next';
import { BalancesClient } from '@/app/m/balances-client';
import { requireWebSession } from '@/lib/auth/session';
import { parseLiveBalances } from '@/lib/member/balances';
import { createServerCookieClient } from '@/lib/supabase/clients';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Live Balances | Apartment Maintenance Ledger',
};

export default async function MemberBalancesPage() {
  await requireWebSession(['member', 'treasurer', 'admin']);

  const supabase = await createServerCookieClient();
  const { data, error } = await supabase.rpc('get_live_balances');

  if (error) {
    throw new Error(`Failed loading live balances: ${error.message}`);
  }

  const initialBalances = parseLiveBalances(data);
  const initialFetchedAtIso = new Date().toISOString();

  return (
    <BalancesClient initialBalances={initialBalances} initialFetchedAtIso={initialFetchedAtIso} />
  );
}
