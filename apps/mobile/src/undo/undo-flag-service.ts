import { z } from 'zod';
import { DEFAULT_QUICK_UNDO_REASON } from './undo-window.js';

export interface SupabaseUndoFlagErrorPayload {
  message: string;
  code?: string | undefined;
}

export interface SupabaseUndoFlagResponse<T = unknown> {
  data: T | null;
  error: SupabaseUndoFlagErrorPayload | null;
}

export interface SupabaseUndoFlagClient {
  rpc(fn: string, args?: Record<string, unknown>): PromiseLike<SupabaseUndoFlagResponse>;
}

export const QuickUndoResultSchema = z.object({
  id: z.string().min(1),
  version: z.number().int().min(1),
  deleted_at: z.string().min(1),
  delete_reason: z.string().min(1),
});

export type QuickUndoResult = z.infer<typeof QuickUndoResultSchema>;

export const FlagTransactionResultSchema = z.object({
  id: z.string().min(1),
  version: z.number().int().min(1),
  is_flagged: z.literal(true),
  flag_note: z.string().min(1),
  flagged_by: z.string().min(1),
  flagged_at: z.string().min(1),
});

export type FlagTransactionResult = z.infer<typeof FlagTransactionResultSchema>;

export type UndoFlagErrorCode =
  | 'VALIDATION_ERROR'
  | 'VERSION_MISMATCH'
  | 'WINDOW_EXPIRED'
  | 'FORBIDDEN'
  | 'RPC_ERROR';

export class UndoFlagServiceError extends Error {
  readonly code: UndoFlagErrorCode;
  readonly serverMessage: string | null;

  constructor(code: UndoFlagErrorCode, message: string, serverMessage?: string | null) {
    super(message);
    this.name = 'UndoFlagServiceError';
    this.code = code;
    this.serverMessage = serverMessage ?? null;
  }
}

export interface ExecuteQuickUndoParams {
  client: SupabaseUndoFlagClient;
  transactionId: string;
  expectedVersion: number;
  reason?: string | null | undefined;
}

export interface ExecuteFlagTransactionParams {
  client: SupabaseUndoFlagClient;
  transactionId: string;
  expectedVersion: number;
  flagNote: string;
}

function validateTransactionAndVersion(transactionId: string, expectedVersion: number): string {
  const trimmedId = transactionId.trim();
  if (trimmedId.length === 0) {
    throw new UndoFlagServiceError('VALIDATION_ERROR', 'Transaction ID is required.');
  }
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new UndoFlagServiceError(
      'VALIDATION_ERROR',
      'Expected transaction version must be a positive integer.',
    );
  }
  return trimmedId;
}

function mapRpcError(error: SupabaseUndoFlagErrorPayload): UndoFlagServiceError {
  const rawMessage = error.message.trim();
  const lower = rawMessage.toLowerCase();
  const sqlState = error.code?.trim();

  if (sqlState === '40001' || lower.includes('version mismatch')) {
    return new UndoFlagServiceError(
      'VERSION_MISMATCH',
      'This entry was updated by someone else. Please refresh and try again.',
      rawMessage,
    );
  }

  if (
    lower.includes('quick undo window') ||
    lower.includes('2 minutes') ||
    lower.includes('has expired')
  ) {
    return new UndoFlagServiceError(
      'WINDOW_EXPIRED',
      'The 2-minute quick undo window has expired. Please use Flag Mistake instead.',
      rawMessage,
    );
  }

  if (sqlState === '42501' || lower.includes('forbidden')) {
    return new UndoFlagServiceError(
      'FORBIDDEN',
      rawMessage.length > 0 ? rawMessage : 'You do not have permission to modify this entry.',
      rawMessage,
    );
  }

  if (
    sqlState === '22023' ||
    lower.includes('already flagged') ||
    lower.includes('already soft-deleted') ||
    lower.includes('non-empty flag note')
  ) {
    return new UndoFlagServiceError(
      'VALIDATION_ERROR',
      rawMessage.length > 0 ? rawMessage : 'This entry cannot be updated in its current state.',
      rawMessage,
    );
  }

  return new UndoFlagServiceError(
    'RPC_ERROR',
    rawMessage.length > 0 ? rawMessage : 'Unable to complete request. Please try again.',
    rawMessage,
  );
}

/**
 * Executes the server-side audited `treasurer_undo_recent_transaction` RPC
 * within the 2-minute window for the transaction creator.
 */
export async function executeQuickUndo({
  client,
  transactionId,
  expectedVersion,
  reason,
}: ExecuteQuickUndoParams): Promise<QuickUndoResult> {
  const trimmedId = validateTransactionAndVersion(transactionId, expectedVersion);
  const trimmedReason = reason?.trim() ?? '';
  const resolvedReason = trimmedReason.length > 0 ? trimmedReason : DEFAULT_QUICK_UNDO_REASON;

  const { data, error } = await client.rpc('treasurer_undo_recent_transaction', {
    p_transaction_id: trimmedId,
    p_reason: resolvedReason,
    p_expected_version: expectedVersion,
  });

  if (error !== null) {
    throw mapRpcError(error);
  }

  const parsed = QuickUndoResultSchema.safeParse(data);
  if (!parsed.success) {
    throw new UndoFlagServiceError(
      'RPC_ERROR',
      `Invalid response from treasurer_undo_recent_transaction: ${parsed.error.message}`,
    );
  }

  return parsed.data;
}

/**
 * Executes the server-side audited `flag_transaction` RPC.
 * Rejects blank flag notes client-side before making a network call.
 */
export async function executeFlagTransaction({
  client,
  transactionId,
  expectedVersion,
  flagNote,
}: ExecuteFlagTransactionParams): Promise<FlagTransactionResult> {
  const trimmedId = validateTransactionAndVersion(transactionId, expectedVersion);
  const trimmedNote = flagNote.trim();

  if (trimmedNote.length === 0) {
    throw new UndoFlagServiceError(
      'VALIDATION_ERROR',
      'Please enter or choose a reason before flagging this mistake.',
    );
  }

  const { data, error } = await client.rpc('flag_transaction', {
    p_transaction_id: trimmedId,
    p_flag_note: trimmedNote,
    p_expected_version: expectedVersion,
  });

  if (error !== null) {
    throw mapRpcError(error);
  }

  const parsed = FlagTransactionResultSchema.safeParse(data);
  if (!parsed.success) {
    throw new UndoFlagServiceError(
      'RPC_ERROR',
      `Invalid response from flag_transaction: ${parsed.error.message}`,
    );
  }

  return parsed.data;
}
