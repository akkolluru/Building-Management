import type { NextResponse } from 'next/server';
import { jsonNoStore, verifyCronSecret } from '@/lib/api-auth';
import { probeDatabaseHealth } from '@/lib/supabase/service-role';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<NextResponse> {
  if (!verifyCronSecret(request)) {
    return jsonNoStore({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    await probeDatabaseHealth();
  } catch (err) {
    console.error(
      'GET /api/health database probe failed:',
      err instanceof Error ? err.message : 'unexpected error',
    );
    return jsonNoStore({ ok: false, error: 'Database health check failed.' }, { status: 500 });
  }

  return jsonNoStore({ ok: true }, { status: 200 });
}
