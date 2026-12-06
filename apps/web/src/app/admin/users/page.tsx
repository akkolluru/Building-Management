import { type FlatRow, UserRoleSchema, type UserRow } from '@repo/shared';
import type { Metadata } from 'next';
import { requireWebSession } from '@/lib/auth/session';
import { createServerCookieClient } from '@/lib/supabase/clients';
import { UsersGovernanceClient } from './users-governance-client';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Users & Access | Building Maintenance & Cash Ledger',
};

export type GovernanceFlatOption = Pick<
  FlatRow,
  'id' | 'flat_number' | 'resident_name' | 'is_vacant'
>;

export default async function AdminUsersPage() {
  const { profile } = await requireWebSession(['admin']);
  const supabase = await createServerCookieClient();

  const [usersResult, flatsResult] = await Promise.all([
    supabase
      .from('users')
      .select(
        'id, email, full_name, requested_name, requested_flat_number, role, flat_id, revoked_at, created_at',
      )
      .order('created_at', { ascending: false })
      .returns<UserRow[]>(),
    supabase
      .from('flats')
      .select('id, flat_number, resident_name, is_vacant')
      .order('sort_order', { ascending: true })
      .returns<GovernanceFlatOption[]>(),
  ]);

  if (usersResult.error) {
    throw new Error(`Failed loading users list: ${usersResult.error.message}`);
  }
  if (flatsResult.error) {
    throw new Error(`Failed loading flats list: ${flatsResult.error.message}`);
  }

  const normalizedUsers: UserRow[] = (usersResult.data ?? []).map((row) => {
    const parsedRole = UserRoleSchema.safeParse(row.role);
    const baseRole = parsedRole.success ? parsedRole.data : 'pending';
    return {
      ...row,
      role: row.revoked_at !== null ? 'revoked' : baseRole,
    };
  });

  return (
    <UsersGovernanceClient
      users={normalizedUsers}
      flats={flatsResult.data ?? []}
      currentAdminId={profile.id}
    />
  );
}
