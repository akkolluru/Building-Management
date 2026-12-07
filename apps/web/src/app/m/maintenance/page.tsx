import { getCurrentIstMonth } from '@repo/shared';
import type { Metadata } from 'next';
import { MaintenanceClient } from '@/app/m/maintenance/maintenance-client';
import { requireWebSession } from '@/lib/auth/session';
import {
  clampBillingMonth,
  getMaintenanceMonthBounds,
  parseFlatMaintenanceGrid,
} from '@/lib/member/maintenance';
import { createServerCookieClient } from '@/lib/supabase/clients';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: '20-Flat Maintenance | Apartment Maintenance Ledger',
};

export default async function MemberMaintenancePage() {
  const { profile } = await requireWebSession(['member', 'treasurer', 'admin']);

  const supabase = await createServerCookieClient();

  const { data: settings, error: settingsError } = await supabase
    .from('app_settings')
    .select('billing_start_month')
    .eq('id', 1)
    .single<{ billing_start_month: string }>();

  if (settingsError || !settings) {
    throw new Error(
      `Failed loading apartment billing settings: ${settingsError?.message ?? 'missing'}`,
    );
  }

  const currentIstMonth = getCurrentIstMonth();
  const { minMonth, maxMonth } = getMaintenanceMonthBounds(
    settings.billing_start_month,
    currentIstMonth,
  );
  const initialMonth = clampBillingMonth(currentIstMonth, minMonth, maxMonth);

  const { data: gridData, error: gridError } = await supabase.rpc('get_flat_maintenance_grid', {
    p_month: initialMonth,
  });

  if (gridError) {
    throw new Error(`Failed loading flat maintenance grid: ${gridError.message}`);
  }

  const initialGrid = parseFlatMaintenanceGrid(gridData);
  const initialFetchedAtIso = new Date().toISOString();

  return (
    <MaintenanceClient
      initialGrid={initialGrid}
      minMonth={minMonth}
      maxMonth={maxMonth}
      userFlatId={profile.flat_id}
      initialFetchedAtIso={initialFetchedAtIso}
    />
  );
}
