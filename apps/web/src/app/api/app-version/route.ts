import { AppVersionResponseSchema } from '@repo/shared';
import { NextResponse } from 'next/server';
import { jsonNoStore } from '@/lib/api-auth';
import { createAnonClient } from '@/lib/supabase/clients';

export const dynamic = 'force-dynamic';

const APP_RELEASE_CONFIG_COLUMNS =
  'latest_apk_version_code, latest_apk_version_name, latest_apk_url, latest_apk_sha256, release_notes';

export async function GET(): Promise<NextResponse> {
  let rawRow: unknown;

  try {
    const supabase = createAnonClient();
    const { data, error } = await supabase
      .from('app_release_config')
      .select(APP_RELEASE_CONFIG_COLUMNS)
      .eq('id', 1)
      .maybeSingle();

    if (error) {
      console.error('GET /api/app-version database query failed:', error.code ?? 'UNKNOWN');
      return jsonNoStore({ error: 'Unable to load app release metadata.' }, { status: 500 });
    }

    if (!data) {
      console.error('GET /api/app-version singleton row missing in app_release_config.');
      return jsonNoStore({ error: 'Unable to load app release metadata.' }, { status: 500 });
    }

    rawRow = data;
  } catch {
    console.error('GET /api/app-version encountered an unexpected error.');
    return jsonNoStore({ error: 'Unable to load app release metadata.' }, { status: 500 });
  }

  const parsed = AppVersionResponseSchema.safeParse(rawRow);
  if (!parsed.success) {
    console.error('GET /api/app-version payload failed schema validation.');
    return jsonNoStore({ error: 'Invalid app release metadata.' }, { status: 500 });
  }

  return NextResponse.json(parsed.data, {
    status: 200,
    headers: {
      'Cache-Control': 'public, max-age=300',
    },
  });
}
