import { type FlatRow, getCurrentIstMonth } from '@repo/shared';
import type { Metadata } from 'next';
import { requireWebSession } from '@/lib/auth/session';
import { createServerCookieClient } from '@/lib/supabase/clients';
import { FlatsConfigClient } from './flats-config-client';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Flats Roster | Admin Console',
};

export default async function AdminFlatsConfigPage() {
  await requireWebSession(['admin']);

  const supabase = await createServerCookieClient();
  const [flatsResult, settingsResult] = await Promise.all([
    supabase
      .from('flats')
      .select('*')
      .order('sort_order', { ascending: true })
      .order('flat_number', { ascending: true })
      .returns<FlatRow[]>(),
    supabase
      .from('app_settings')
      .select('default_monthly_fee_paise')
      .eq('id', 1)
      .single<{ default_monthly_fee_paise: number }>(),
  ]);

  if (flatsResult.error) {
    throw new Error(`Failed loading flats roster: ${flatsResult.error.message}`);
  }
  if (settingsResult.error || !settingsResult.data) {
    throw new Error(
      `Failed loading building default fee: ${settingsResult.error?.message ?? 'row not found'}`,
    );
  }

  const currentIstMonth = getCurrentIstMonth();

  return (
    <FlatsConfigClient
      initialFlats={flatsResult.data ?? []}
      defaultMonthlyFeePaise={settingsResult.data.default_monthly_fee_paise}
      currentIstMonth={currentIstMonth}
    />
  );
}
