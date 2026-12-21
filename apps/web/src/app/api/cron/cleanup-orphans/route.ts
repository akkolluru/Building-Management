import type { NextResponse } from 'next/server';
import { jsonNoStore, verifyCronSecret } from '@/lib/api-auth';
import { cleanupOrphanedStorageObjects } from '@/lib/supabase/service-role';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function GET(request: Request): Promise<NextResponse> {
  if (!verifyCronSecret(request)) {
    return jsonNoStore({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const summary = await cleanupOrphanedStorageObjects();
    return jsonNoStore({ ok: true, ...summary }, { status: 200 });
  } catch (err) {
    console.error(
      'GET /api/cron/cleanup-orphans failed:',
      err instanceof Error ? err.message : 'unexpected error',
    );
    return jsonNoStore({ ok: false, error: 'Storage orphan cleanup failed.' }, { status: 500 });
  }
}
