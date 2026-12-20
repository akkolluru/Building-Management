import type { Metadata } from 'next';
import { AuditLogClient } from '@/app/admin/audit/audit-log-client';
import {
  AUDIT_PAGE_SIZE,
  type AuditActorOption,
  type AuditLogsQueryClient,
  fetchAuditLogsPage,
  parseAuditSearchParams,
} from '@/lib/admin/audit';
import { requireWebSession } from '@/lib/auth/session';
import { createServerCookieClient } from '@/lib/supabase/clients';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Immutable Audit Log | Admin Console',
};

interface AdminAuditPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

interface FlatLookupRow {
  id: string;
  flat_number: string;
}

export default async function AdminAuditPage({ searchParams }: AdminAuditPageProps) {
  await requireWebSession(['admin']);

  const resolvedParams = await searchParams;
  const { filters, page } = parseAuditSearchParams(resolvedParams);

  const supabase = await createServerCookieClient();

  const [initialPage, actorsRes, flatsRes] = await Promise.all([
    fetchAuditLogsPage(supabase as unknown as AuditLogsQueryClient, filters, page, AUDIT_PAGE_SIZE),
    supabase
      .from('users')
      .select('id, full_name, email, role')
      .order('full_name', { ascending: true })
      .order('email', { ascending: true })
      .returns<AuditActorOption[]>(),
    supabase
      .from('flats')
      .select('id, flat_number')
      .order('sort_order', { ascending: true })
      .returns<FlatLookupRow[]>(),
  ]);

  if (actorsRes.error) {
    throw new Error(`Failed loading audit actors: ${actorsRes.error.message}`);
  }
  if (flatsRes.error) {
    throw new Error(`Failed loading flats lookup: ${flatsRes.error.message}`);
  }

  const flatNumberLookup: Record<string, string> = {};
  for (const flat of flatsRes.data ?? []) {
    flatNumberLookup[flat.id] = flat.flat_number;
  }

  return (
    <AuditLogClient
      initialPage={initialPage}
      initialFilters={filters}
      actors={actorsRes.data ?? []}
      flatNumberLookup={flatNumberLookup}
    />
  );
}
