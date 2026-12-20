import { getCurrentIstMonth } from '@repo/shared';
import type { Metadata } from 'next';
import { MaintenanceGridClient } from '@/app/admin/maintenance/maintenance-grid-client';
import {
  clampBillingMonth,
  getMaintenanceMonthBounds,
  type OverrideReasonRow,
  parseFlatMaintenanceGrid,
  parseOverrideReasonMap,
} from '@/lib/admin/maintenance';
import { requireWebSession } from '@/lib/auth/session';
import { createServerCookieClient } from '@/lib/supabase/clients';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Maintenance Grid | Admin Console',
};

interface MaintenanceSettingsProjection {
  billing_start_month: string;
  default_monthly_fee_paise: number;
  opening_balance_date: string;
  high_amount_warning_paise: number;
}

export default async function AdminMaintenancePage() {
  await requireWebSession(['admin']);

  const supabase = await createServerCookieClient();

  const { data: settings, error: settingsError } = await supabase
    .from('app_settings')
    .select(
      'billing_start_month, default_monthly_fee_paise, opening_balance_date, high_amount_warning_paise',
    )
    .eq('id', 1)
    .single<MaintenanceSettingsProjection>();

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

  const [gridResult, overridesResult] = await Promise.all([
    supabase.rpc('get_flat_maintenance_grid', { p_month: initialMonth }),
    supabase
      .from('maintenance_monthly_dues')
      .select('flat_id, override_reason')
      .eq('billing_month', initialMonth)
      .not('override_reason', 'is', null)
      .returns<OverrideReasonRow[]>(),
  ]);

  if (gridResult.error) {
    throw new Error(`Failed loading flat maintenance grid: ${gridResult.error.message}`);
  }

  if (overridesResult.error) {
    throw new Error(`Failed loading monthly due overrides: ${overridesResult.error.message}`);
  }

  const initialGrid = parseFlatMaintenanceGrid(gridResult.data);
  const initialOverrideReasons = parseOverrideReasonMap(overridesResult.data);

  return (
    <MaintenanceGridClient
      initialGrid={initialGrid}
      initialOverrideReasons={initialOverrideReasons}
      minMonth={minMonth}
      maxMonth={maxMonth}
      currentIstMonth={currentIstMonth}
      defaultMonthlyFeePaise={settings.default_monthly_fee_paise}
      openingBalanceDate={settings.opening_balance_date}
      highAmountWarningPaise={settings.high_amount_warning_paise}
    />
  );
}
