import { type UserRow, UuidSchema } from '@repo/shared';
import { z } from 'zod';
import { jsonNoStore, requireApiRole } from '@/lib/api-auth';
import { adminRevokeGlobalSignOut } from '@/lib/supabase/service-role';

export const dynamic = 'force-dynamic';

const RevokeUserRequestSchema = z.object({
  target_user_id: UuidSchema,
  reason: z
    .string()
    .trim()
    .min(1, 'Reason is required.')
    .max(500, 'Reason must not exceed 500 characters.'),
});

interface PostgrestErrorLike {
  code?: string | undefined;
  message?: string | undefined;
}

function mapAdminManageUserRpcError(error: PostgrestErrorLike): {
  status: number;
  body: { error: string; code?: string };
} {
  const message = error.message ?? '';
  const code = error.code ?? '';

  if (message.includes('LAST_ADMIN_PROTECTED')) {
    return {
      status: 409,
      body: {
        error: 'Cannot revoke the last remaining Admin.',
        code: 'LAST_ADMIN_PROTECTED',
      },
    };
  }

  if (code === '42501') {
    return {
      status: 403,
      body: { error: 'Forbidden: only active Admins may revoke users.', code: '42501' },
    };
  }

  if (code === 'P0002') {
    return {
      status: 404,
      body: { error: 'Target user does not exist.', code: 'P0002' },
    };
  }

  if (code === '22023' || code === '23514' || code === '23503') {
    return {
      status: 400,
      body: { error: 'Invalid revoke-user parameters.', code },
    };
  }

  return {
    status: 500,
    body: { error: 'Failed to revoke user in database.' },
  };
}

export async function POST(request: Request) {
  const auth = await requireApiRole(request, ['admin']);
  if (!auth.ok) {
    return auth.response;
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return jsonNoStore({ error: 'Invalid JSON request body.' }, { status: 400 });
  }

  const parsedBody = RevokeUserRequestSchema.safeParse(rawBody);
  if (!parsedBody.success) {
    return jsonNoStore(
      {
        error: 'Validation failed for revoke-user request.',
        issues: parsedBody.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      },
      { status: 400 },
    );
  }

  const { target_user_id, reason } = parsedBody.data;

  const { data: revokedUser, error: rpcError } = await auth.supabase
    .rpc('admin_manage_user', {
      p_target_user_id: target_user_id,
      p_role: 'revoked',
      p_flat_id: null,
      p_reason: reason,
    })
    .returns<UserRow>();

  if (rpcError) {
    const mapped = mapAdminManageUserRpcError(rpcError);
    return jsonNoStore(mapped.body, { status: mapped.status });
  }

  if (!revokedUser) {
    return jsonNoStore(
      { error: 'Revocation did not return an updated user record.' },
      { status: 500 },
    );
  }

  try {
    await adminRevokeGlobalSignOut(target_user_id);
  } catch (err) {
    console.error('adminRevokeGlobalSignOut failed after DB revocation:', err);
    return jsonNoStore(
      {
        error:
          'User was marked revoked in database, but global session revocation failed. Please retry.',
      },
      { status: 500 },
    );
  }

  return jsonNoStore({ ok: true, user: revokedUser }, { status: 200 });
}
