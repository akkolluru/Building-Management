import type { ReactNode } from 'react';
import { AdminShell } from '@/components/admin-shell';
import { requireWebSession } from '@/lib/auth/session';
import { createServerCookieClient } from '@/lib/supabase/clients';

export const dynamic = 'force-dynamic';

export default async function AdminLayout({ children }: Readonly<{ children: ReactNode }>) {
  const { profile } = await requireWebSession(['admin']);

  const supabase = await createServerCookieClient();
  const { count, error } = await supabase
    .from('users')
    .select('id', { count: 'exact', head: true })
    .eq('role', 'pending');

  if (error) {
    throw new Error(`Failed loading live pending user count: ${error.message}`);
  }

  return (
    <AdminShell profile={profile} pendingCount={count ?? 0}>
      {children}
    </AdminShell>
  );
}
