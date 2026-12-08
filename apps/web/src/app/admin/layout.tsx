import type { ReactNode } from 'react';
import { AdminShell } from '@/components/admin-shell';
import { requireWebSession } from '@/lib/auth/session';
import { createServerCookieClient } from '@/lib/supabase/clients';

export const dynamic = 'force-dynamic';

export default async function AdminLayout({ children }: Readonly<{ children: ReactNode }>) {
  const { profile } = await requireWebSession(['admin']);

  const supabase = await createServerCookieClient();
  const [pendingRes, flaggedRes] = await Promise.all([
    supabase.from('users').select('id', { count: 'exact', head: true }).eq('role', 'pending'),
    supabase
      .from('transactions')
      .select('id', { count: 'exact', head: true })
      .is('deleted_at', null)
      .eq('is_flagged', true),
  ]);

  if (pendingRes.error) {
    throw new Error(`Failed loading live pending user count: ${pendingRes.error.message}`);
  }
  if (flaggedRes.error) {
    throw new Error(`Failed loading live flagged transaction count: ${flaggedRes.error.message}`);
  }

  return (
    <AdminShell
      profile={profile}
      pendingCount={pendingRes.count ?? 0}
      flaggedCount={flaggedRes.count ?? 0}
    >
      {children}
    </AdminShell>
  );
}
