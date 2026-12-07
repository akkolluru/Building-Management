import { type AppSettingsRow, getCurrentIstMonth, getTodayIst } from '@repo/shared';
import type { Metadata } from 'next';
import { requireWebSession } from '@/lib/auth/session';
import { createServerCookieClient } from '@/lib/supabase/clients';
import { SettingsFormClient } from './settings-form-client';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Financial Settings | Admin Console',
};

export default async function AdminSettingsPage() {
  await requireWebSession(['admin']);

  const supabase = await createServerCookieClient();
  const { data: settings, error } = await supabase
    .from('app_settings')
    .select('*')
    .eq('id', 1)
    .single<AppSettingsRow>();

  if (error || !settings) {
    throw new Error(`Failed loading apartment settings: ${error?.message ?? 'row not found'}`);
  }

  const todayIst = getTodayIst();
  const currentIstMonth = getCurrentIstMonth();

  return (
    <SettingsFormClient
      initialSettings={settings}
      todayIst={todayIst}
      currentIstMonth={currentIstMonth}
    />
  );
}
