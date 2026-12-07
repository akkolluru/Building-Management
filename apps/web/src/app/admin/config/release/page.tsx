import type { AppReleaseConfigRow } from '@repo/shared';
import type { Metadata } from 'next';
import { requireWebSession } from '@/lib/auth/session';
import { createServerCookieClient } from '@/lib/supabase/clients';
import { ReleaseConfigClient } from './release-config-client';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'App Release | Admin Console',
};

export default async function AdminReleaseConfigPage() {
  await requireWebSession(['admin']);

  const supabase = await createServerCookieClient();
  const { data: releaseConfig, error } = await supabase
    .from('app_release_config')
    .select('*')
    .eq('id', 1)
    .single<AppReleaseConfigRow>();

  if (error || !releaseConfig) {
    throw new Error(
      `Failed loading APK release configuration: ${error?.message ?? 'row not found'}`,
    );
  }

  return <ReleaseConfigClient initialConfig={releaseConfig} />;
}
