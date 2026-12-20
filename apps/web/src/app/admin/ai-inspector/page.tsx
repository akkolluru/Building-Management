import type { Metadata } from 'next';
import { AiInspectorClient } from '@/app/admin/ai-inspector/ai-inspector-client';
import {
  AI_INSPECTOR_PAGE_SIZE,
  type AiParseLogsQueryClient,
  fetchAiParseLogsPage,
  parseAiInspectorSearchParams,
} from '@/lib/admin/ai-inspector';
import { requireWebSession } from '@/lib/auth/session';
import { parseActiveUserDisplayNames } from '@/lib/member/ledger';
import { createServerCookieClient } from '@/lib/supabase/clients';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'AI Parser Inspector | Admin Console',
};

interface AdminAiInspectorPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function AdminAiInspectorPage({ searchParams }: AdminAiInspectorPageProps) {
  await requireWebSession(['admin']);

  const resolvedParams = await searchParams;
  const filters = parseAiInspectorSearchParams(resolvedParams);

  const supabase = await createServerCookieClient();

  const [initialPage, displayNamesRes] = await Promise.all([
    fetchAiParseLogsPage(
      supabase as unknown as AiParseLogsQueryClient,
      filters,
      AI_INSPECTOR_PAGE_SIZE,
    ),
    supabase.rpc('get_active_user_display_names'),
  ]);

  if (displayNamesRes.error) {
    throw new Error(`Failed loading active user display names: ${displayNamesRes.error.message}`);
  }

  const displayNames = parseActiveUserDisplayNames(displayNamesRes.data ?? []);
  const displayNameLookup: Record<string, string> = {};
  for (const user of displayNames) {
    displayNameLookup[user.id] = user.full_name;
  }

  return (
    <AiInspectorClient
      initialPage={initialPage}
      initialFilters={filters}
      displayNameLookup={displayNameLookup}
    />
  );
}
