import type { Metadata } from 'next';
import { AdminLedgerClient } from '@/app/admin/ledger/admin-ledger-client';
import { FLAGGED_QUEUE_SELECT, parseFlaggedTransactions } from '@/lib/admin/ledger';
import type { AdminLedgerSettings } from '@/lib/admin/manual-entry';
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
  title: 'Admin Ledger & Flagged Queue | Admin Console',
};

const LEDGER_PAGE_SIZE = 25;

export default async function AdminLedgerPage() {
  const { user } = await requireWebSession(['admin']);

  const supabase = await createServerCookieClient();

  const [ledgerRes, flaggedRes, displayNamesRes, categoriesRes, flatsRes, settingsRes] =
    await Promise.all([
      supabase.rpc('get_ledger_page', {
        p_filters: {},
        p_cursor: null,
        p_limit: LEDGER_PAGE_SIZE,
      }),
      supabase
        .from('transactions')
        .select(FLAGGED_QUEUE_SELECT)
        .is('deleted_at', null)
        .eq('is_flagged', true)
        .order('flagged_at', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false })
        .order('id', { ascending: false }),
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
      supabase
        .from('app_settings')
        .select('opening_balance_date, billing_start_month, high_amount_warning_paise')
        .eq('id', 1)
        .single<AdminLedgerSettings>(),
    ]);

  if (ledgerRes.error) {
    throw new Error(`Failed loading admin ledger page: ${ledgerRes.error.message}`);
  }
  if (flaggedRes.error) {
    throw new Error(`Failed loading flagged queue: ${flaggedRes.error.message}`);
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
  if (settingsRes.error || !settingsRes.data) {
    throw new Error(
      `Failed loading app settings: ${settingsRes.error?.message ?? 'missing singleton row'}`,
    );
  }

  const initialPage = parseLedgerPage(ledgerRes.data);
  const initialFlaggedItems = parseFlaggedTransactions(flaggedRes.data);
  const displayNames = parseActiveUserDisplayNames(displayNamesRes.data);
  const displayNameLookup = buildDisplayNameLookup(displayNames);

  return (
    <AdminLedgerClient
      initialPage={initialPage}
      initialFlaggedItems={initialFlaggedItems}
      displayNameLookup={displayNameLookup}
      categories={categoriesRes.data ?? []}
      flats={flatsRes.data ?? []}
      settings={settingsRes.data}
      currentUserId={user.id}
    />
  );
}
