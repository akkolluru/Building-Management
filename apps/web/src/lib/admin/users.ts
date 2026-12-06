import {
  ACCOUNTING_TIMEZONE,
  type ActiveUserRole,
  MAX_REQUESTED_NAME_LENGTH,
  type UserRow,
  UuidSchema,
} from '@repo/shared';

export const ACTIVE_USER_ROLES: readonly ActiveUserRole[] = ['member', 'treasurer', 'admin'];
export const MAX_GOVERNANCE_REASON_LENGTH = 500;

export interface PostgrestErrorLike {
  code?: string | undefined;
  message?: string | undefined;
}

export interface RpcCallResult<T = unknown> {
  data: T | null;
  error: PostgrestErrorLike | null;
}

export interface AdminUsersRpcClient {
  rpc(fn: string, args?: Record<string, unknown>): PromiseLike<RpcCallResult<unknown>>;
}

export interface AdminUsersAuthClient {
  auth: {
    getSession(): Promise<{
      data: {
        session: {
          access_token?: string | null | undefined;
        } | null;
      };
      error?: unknown;
    }>;
  };
}

export interface ManageUserInput {
  target_user_id: string;
  role: ActiveUserRole;
  flat_id: string | null;
  full_name?: string | null | undefined;
  reason: string;
}

export interface RevokeUserInput {
  target_user_id: string;
  reason: string;
}

export type GovernanceFailureCode =
  | 'INVALID_ROLE'
  | 'VALIDATION_ERROR'
  | 'LAST_ADMIN_PROTECTED'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'RPC_ERROR'
  | 'SERVER_ERROR'
  | 'NETWORK_ERROR';

export type GovernanceUserResult =
  | { ok: true; user: UserRow }
  | {
      ok: false;
      status: number;
      code: GovernanceFailureCode;
      error: string;
    };

const IST_DATE_TIME_FORMATTER = new Intl.DateTimeFormat('en-IN', {
  timeZone: ACCOUNTING_TIMEZONE,
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: true,
});

/**
 * Formats an ISO timestamp into Asia/Kolkata (IST) display text.
 */
export function formatIstTimestamp(isoTimestamp: string | null | undefined): string {
  if (!isoTimestamp) {
    return '—';
  }
  const parsed = new Date(isoTimestamp);
  if (Number.isNaN(parsed.getTime())) {
    return '—';
  }
  return `${IST_DATE_TIME_FORMATTER.format(parsed)} IST`;
}

/**
 * Validates and trims an Admin governance audit reason (`1..500` chars).
 */
export function validateGovernanceReason(
  reason: string,
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = reason.trim();
  if (!trimmed) {
    return { ok: false, error: 'A non-empty reason is required.' };
  }
  if (trimmed.length > MAX_GOVERNANCE_REASON_LENGTH) {
    return {
      ok: false,
      error: `Reason must not exceed ${MAX_GOVERNANCE_REASON_LENGTH} characters.`,
    };
  }
  return { ok: true, value: trimmed };
}

function isActiveUserRole(value: string): value is ActiveUserRole {
  return value === 'member' || value === 'treasurer' || value === 'admin';
}

function mapManageRpcError(error: PostgrestErrorLike): Exclude<GovernanceUserResult, { ok: true }> {
  const message = error.message ?? '';
  const code = error.code ?? '';

  if (message.includes('LAST_ADMIN_PROTECTED')) {
    return {
      ok: false,
      status: 409,
      code: 'LAST_ADMIN_PROTECTED',
      error: 'Cannot demote or revoke the last remaining Admin.',
    };
  }

  if (code === '42501') {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: 'Forbidden: only active Admins may manage users.',
    };
  }

  if (code === 'P0002') {
    return {
      ok: false,
      status: 404,
      code: 'NOT_FOUND',
      error: 'Target user does not exist.',
    };
  }

  if (code === '23503') {
    return {
      ok: false,
      status: 400,
      code: 'VALIDATION_ERROR',
      error: 'Selected flat does not exist.',
    };
  }

  if (code === '22023' || code === '23514') {
    return {
      ok: false,
      status: 400,
      code: 'VALIDATION_ERROR',
      error: message.trim() || 'Invalid user update parameters.',
    };
  }

  return {
    ok: false,
    status: 500,
    code: 'RPC_ERROR',
    error: 'Unable to save user changes right now. Please try again.',
  };
}

/**
 * Approves a pending user, edits an active user's role/flat/name, or re-activates a revoked user
 * via `admin_manage_user`. Rejects `'revoked'` and `'pending'` both at compile time and runtime so
 * user revocation can never bypass `/api/admin/revoke-user`.
 */
export async function manageUserViaRpc(
  supabase: AdminUsersRpcClient,
  input: ManageUserInput,
): Promise<GovernanceUserResult> {
  const parsedTargetId = UuidSchema.safeParse(input.target_user_id);
  if (!parsedTargetId.success) {
    return {
      ok: false,
      status: 400,
      code: 'VALIDATION_ERROR',
      error: 'Target user ID must be a valid UUID.',
    };
  }

  const runtimeRole: string = input.role;
  if (runtimeRole === 'revoked') {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ROLE',
      error: 'Revocation must go through /api/admin/revoke-user.',
    };
  }

  if (!isActiveUserRole(runtimeRole)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ROLE',
      error: 'Role must be member, treasurer, or admin.',
    };
  }

  let normalizedFlatId: string | null = null;
  if (input.flat_id !== null) {
    const parsedFlatId = UuidSchema.safeParse(input.flat_id);
    if (!parsedFlatId.success) {
      return {
        ok: false,
        status: 400,
        code: 'VALIDATION_ERROR',
        error: 'Flat ID must be a valid UUID or null.',
      };
    }
    normalizedFlatId = parsedFlatId.data;
  }

  const reasonResult = validateGovernanceReason(input.reason);
  if (!reasonResult.ok) {
    return {
      ok: false,
      status: 400,
      code: 'VALIDATION_ERROR',
      error: reasonResult.error,
    };
  }

  let normalizedFullName: string | null = null;
  if (input.full_name !== undefined && input.full_name !== null) {
    const trimmedName = input.full_name.trim();
    if (trimmedName.length > MAX_REQUESTED_NAME_LENGTH) {
      return {
        ok: false,
        status: 400,
        code: 'VALIDATION_ERROR',
        error: `Full name must not exceed ${MAX_REQUESTED_NAME_LENGTH} characters.`,
      };
    }
    normalizedFullName = trimmedName.length > 0 ? trimmedName : null;
  }

  try {
    const response = await supabase.rpc('admin_manage_user', {
      p_target_user_id: parsedTargetId.data,
      p_role: runtimeRole,
      p_flat_id: normalizedFlatId,
      p_full_name: normalizedFullName,
      p_reason: reasonResult.value,
    });

    if (response.error) {
      return mapManageRpcError(response.error);
    }

    if (!response.data || typeof response.data !== 'object') {
      return {
        ok: false,
        status: 500,
        code: 'RPC_ERROR',
        error: 'User update did not return an updated user record.',
      };
    }

    return { ok: true, user: response.data as UserRow };
  } catch {
    return {
      ok: false,
      status: 0,
      code: 'NETWORK_ERROR',
      error: 'Network error while updating user. Please try again.',
    };
  }
}

interface RevokeApiPayload {
  ok?: boolean | undefined;
  user?: UserRow | undefined;
  error?: string | undefined;
  code?: string | undefined;
}

/**
 * Atomically revokes a user via `POST /api/admin/revoke-user`, ensuring `admin_manage_user`
 * revocation and GoTrue global sign-out execute together on the server.
 */
export async function revokeUserViaApi(
  supabase: AdminUsersAuthClient,
  input: RevokeUserInput,
): Promise<GovernanceUserResult> {
  const parsedTargetId = UuidSchema.safeParse(input.target_user_id);
  if (!parsedTargetId.success) {
    return {
      ok: false,
      status: 400,
      code: 'VALIDATION_ERROR',
      error: 'Target user ID must be a valid UUID.',
    };
  }

  const reasonResult = validateGovernanceReason(input.reason);
  if (!reasonResult.ok) {
    return {
      ok: false,
      status: 400,
      code: 'VALIDATION_ERROR',
      error: reasonResult.error,
    };
  }

  let accessToken: string | undefined;
  try {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const candidate = session?.access_token?.trim();
    if (candidate) {
      accessToken = candidate;
    }
  } catch {
    accessToken = undefined;
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }

  let response: Response;
  try {
    response = await fetch('/api/admin/revoke-user', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers,
      body: JSON.stringify({
        target_user_id: parsedTargetId.data,
        reason: reasonResult.value,
      }),
    });
  } catch {
    return {
      ok: false,
      status: 0,
      code: 'NETWORK_ERROR',
      error: 'Network error while revoking user. Please try again.',
    };
  }

  let payload: RevokeApiPayload | null;
  try {
    payload = (await response.json()) as RevokeApiPayload;
  } catch {
    payload = null;
  }

  if (response.ok) {
    if (payload?.ok === true && payload.user) {
      return { ok: true, user: payload.user };
    }
    return {
      ok: false,
      status: response.status,
      code: 'SERVER_ERROR',
      error: 'Unexpected response from revocation endpoint.',
    };
  }

  if (response.status === 409 || payload?.code === 'LAST_ADMIN_PROTECTED') {
    return {
      ok: false,
      status: 409,
      code: 'LAST_ADMIN_PROTECTED',
      error: payload?.error ?? 'Cannot revoke the last remaining Admin.',
    };
  }

  if (response.status === 401) {
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHORIZED',
      error: payload?.error ?? 'Unauthorized: please sign in again.',
    };
  }

  if (response.status === 403) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: payload?.error ?? 'Forbidden: only active Admins may revoke users.',
    };
  }

  if (response.status === 404) {
    return {
      ok: false,
      status: 404,
      code: 'NOT_FOUND',
      error: payload?.error ?? 'Target user does not exist.',
    };
  }

  if (response.status === 400) {
    return {
      ok: false,
      status: 400,
      code: 'VALIDATION_ERROR',
      error: payload?.error ?? 'Invalid revocation request.',
    };
  }

  return {
    ok: false,
    status: response.status,
    code: 'SERVER_ERROR',
    error: payload?.error ?? 'Failed to revoke user. Please try again.',
  };
}
