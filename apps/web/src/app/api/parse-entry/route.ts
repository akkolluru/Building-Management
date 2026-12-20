import { ParseEntryRequestSchema } from '@repo/shared';
import { orchestrateParseEntry } from '@/lib/ai/parse-entry-orchestrator';
import { jsonNoStore, requireApiRole } from '@/lib/api-auth';

export const dynamic = 'force-dynamic';
export const maxDuration = 20;

export async function POST(request: Request) {
  const auth = await requireApiRole(request, ['treasurer', 'admin']);
  if (!auth.ok) {
    return auth.response;
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return jsonNoStore({ error: 'Invalid JSON request body.' }, { status: 400 });
  }

  const parsed = ParseEntryRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: 'Invalid parse-entry request payload.',
        details: parsed.error.flatten(),
      },
      { status: 400 },
    );
  }

  const result = await orchestrateParseEntry({
    supabase: auth.supabase,
    user: auth.user,
    payload: parsed.data,
  });

  const init: ResponseInit = result.headers
    ? { status: result.status, headers: result.headers }
    : { status: result.status };

  return jsonNoStore(result.body, init);
}
