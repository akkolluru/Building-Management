import type { Metadata } from 'next';
import { LedgerClient } from '@/app/m/ledger/ledger-client';
import { requireWebSession } from '@/lib/auth/session';
import {
  buildDisplayNameLookup,
  type LedgerCategoryOption,
  type LedgerFlatOption,
  parseActiveUserDisplayNames,
  parseLedgerPage,
} from '@/lib/member/ledger';
import { createServerCookieClient } from '@/lib/supabase/clients';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Transaction Ledger | Apartment Maintenance Ledger',
};

const LEDGER_PAGE_SIZE = 25;

export default async function MemberLedgerPage() {
  await requireWebSession(['member', 'treasurer', 'admin']);

  const supabase = await createServerCookieClient();

  const [ledgerRes, displayNamesRes, categoriesRes, flatsRes] = await Promise.all([
    supabase.rpc('get_ledger_page', {
      p_filters: {},
      p_cursor: null,
      p_limit: LEDGER_PAGE_SIZE,
    }),
    supabase.rpc('get_active_user_display_names'),
    supabase
      .from('categories')
      .select('id, slug, name, kind, is_active')
      .order('sort_order', { ascending: true })
      .order('name', { ascending: true })
      .returns<LedgerCategoryOption[]>(),
    supabase
      .from('flats')
      .select('id, flat_number, resident_name')
      .order('sort_order', { ascending: true })
      .order('flat_number', { ascending: true })
      .returns<LedgerFlatOption[]>(),
  ]);

  if (ledgerRes.error) {
    throw new Error(`Failed loading ledger page: ${ledgerRes.error.message}`);
  }
  if (displayNamesRes.error) {
    throw new Error(`Failed loading active user display names: ${displayNamesRes.error.message}`);
  }
  if (categoriesRes.error) {
    throw new Error(`Failed loading categories: ${categoriesRes.error.message}`);
  }
  if (flatsRes.error) {
    throw new Error(`Failed loading flats: ${flatsRes.error.message}`);
  }

  const initialPage = parseLedgerPage(ledgerRes.data);
  const displayNames = parseActiveUserDisplayNames(displayNamesRes.data);
  const displayNameLookup = buildDisplayNameLookup(displayNames);
  const initialFetchedAtIso = new Date().toISOString();

  return (
    <LedgerClient
      initialPage={initialPage}
      displayNameLookup={displayNameLookup}
      categories={categoriesRes.data ?? []}
      flats={flatsRes.data ?? []}
      initialFetchedAtIso={initialFetchedAtIso}
    />
  );
}
