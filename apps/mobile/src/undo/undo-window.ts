import type { UserRole } from '@repo/shared';

export const QUICK_UNDO_WINDOW_MS = 120_000 as const;
export const POST_SAVE_BANNER_DURATION_MS = 10_000 as const;

export const QUICK_UNDO_REASON_CHIPS = [
  'Wrong amount',
  'Wrong flat',
  'Wrong mode',
  'Accidental tap',
] as const;

export type QuickUndoReasonChip = (typeof QUICK_UNDO_REASON_CHIPS)[number];

export const DEFAULT_QUICK_UNDO_REASON = 'Treasurer quick undo within 2-minute window' as const;

export const FLAG_MISTAKE_REASON_CHIPS = [
  'Wrong amount',
  'Wrong flat',
  'Wrong mode',
  'Duplicate entry',
  'Needs admin edit',
] as const;

export type FlagMistakeReasonChip = (typeof FLAG_MISTAKE_REASON_CHIPS)[number];

export type UndoWindowMode = 'undo' | 'flag' | 'none';

export interface UndoWindowParams {
  createdAtIso: string;
  nowMs: number;
  clockSkewMs?: number | undefined;
  actorUserId: string;
  createdByUserId: string;
  actorRole: UserRole;
  isDeleted?: boolean | undefined;
  isFlagged?: boolean | undefined;
}

export interface UndoWindowState {
  mode: UndoWindowMode;
  canUndo: boolean;
  canFlag: boolean;
  remainingMs: number;
  remainingSeconds: number;
  undoLabel: string | null;
}

/**
 * Computes the server-to-local clock offset (`serverMs - localReceivedAtMs`)
 * so that `adjustedNowMs = Date.now() + clockSkewMs` aligns with server `created_at`
 * even when the mobile device clock is skewed ahead or behind.
 */
export function computeClockSkewMs(serverTimestampIso: string, localReceivedAtMs: number): number {
  const serverMs = Date.parse(serverTimestampIso);
  if (!Number.isFinite(serverMs) || !Number.isFinite(localReceivedAtMs)) {
    return 0;
  }
  return serverMs - localReceivedAtMs;
}

/**
 * Formats a remaining undo duration into a senior-friendly button label:
 * - `>= 60s`: `"Undo Mistake (1m 25s left)"`
 * - `< 60s`: `"Undo Mistake (45s left)"`
 * - `<= 0ms`: `null`
 */
export function formatUndoCountdownLabel(remainingMs: number): string | null {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return null;
  }

  const remainingSeconds = Math.ceil(remainingMs / 1000);
  if (remainingSeconds >= 60) {
    const minutes = Math.floor(remainingSeconds / 60);
    const seconds = remainingSeconds % 60;
    return `Undo Mistake (${minutes}m ${seconds}s left)`;
  }

  return `Undo Mistake (${remainingSeconds}s left)`;
}

function isPrivilegedRole(role: UserRole): boolean {
  return role === 'treasurer' || role === 'admin';
}

/**
 * Computes the exact Undo / Flag Mistake control state for a ledger transaction,
 * enforcing role, creator ownership, deletion/flag state, and the skew-adjusted 2-minute window.
 */
export function getUndoWindowState(params: UndoWindowParams): UndoWindowState {
  const createdAtMs = Date.parse(params.createdAtIso);
  const skewMs =
    params.clockSkewMs !== undefined && Number.isFinite(params.clockSkewMs)
      ? params.clockSkewMs
      : 0;
  const adjustedNowMs = Number.isFinite(params.nowMs) ? params.nowMs + skewMs : Number.NaN;

  const remainingMs =
    Number.isFinite(createdAtMs) && Number.isFinite(adjustedNowMs)
      ? Math.max(0, createdAtMs + QUICK_UNDO_WINDOW_MS - adjustedNowMs)
      : 0;
  const remainingSeconds = remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;

  const privileged = isPrivilegedRole(params.actorRole);
  const deleted = params.isDeleted === true;
  const flagged = params.isFlagged === true;
  const isOwner =
    params.actorUserId.trim().length > 0 && params.actorUserId === params.createdByUserId;

  const canUndo = privileged && isOwner && !deleted && remainingMs > 0;
  const canFlag = privileged && !deleted && !flagged && !canUndo;

  const mode: UndoWindowMode = canUndo ? 'undo' : canFlag ? 'flag' : 'none';
  const undoLabel = canUndo ? formatUndoCountdownLabel(remainingMs) : null;

  return {
    mode,
    canUndo,
    canFlag,
    remainingMs,
    remainingSeconds,
    undoLabel,
  };
}
