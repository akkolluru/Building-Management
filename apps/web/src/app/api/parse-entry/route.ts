import { ParseEntryRequestSchema } from '@repo/shared';
import { orchestrateParseEntry } from '@/lib/ai/parse-entry-orchestrator';
import { jsonNoStore, readJsonWithByteLimit, requireApiRole } from '@/lib/api-auth';

export const dynamic = 'force-dynamic';
export const maxDuration = 20;

const MAX_PARSE_ENTRY_BODY_BYTES = 16 * 1024;

export async function POST(request: Request) {
  const auth = await requireApiRole(request, ['treasurer', 'admin']);
  if (!auth.ok) {
    return auth.response;
  }

  const bodyResult = await readJsonWithByteLimit(request, MAX_PARSE_ENTRY_BODY_BYTES);
  if (!bodyResult.ok) {
    return bodyResult.response;
  }

  const parsed = ParseEntryRequestSchema.safeParse(bodyResult.data);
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
