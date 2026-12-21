import type { PendingDraftRecord, PendingDraftStatus } from '../contracts/index.js';
import type { FileSystemPort } from '../storage/file-store.js';
import type { PendingDraftsRepository } from '../storage/repositories.js';

export const SYNCABLE_DRAFT_STATUSES: readonly PendingDraftStatus[] = [
  'captured_offline',
  'parse_failed',
] as const;

export const IN_FLIGHT_DRAFT_STATUSES: readonly PendingDraftStatus[] = [
  'uploading',
  'parsing',
  'submitting',
] as const;

/** Returns true if a draft can be picked up by on-demand sequential sync. */
export function isSyncableDraftStatus(status: PendingDraftStatus): boolean {
  return status === 'captured_offline' || status === 'parse_failed';
}

/** Returns true if a draft is actively uploading, parsing, or submitting. */
export function isInFlightDraftStatus(status: PendingDraftStatus): boolean {
  return status === 'uploading' || status === 'parsing' || status === 'submitting';
}

/**
 * Sorts drafts chronologically (`created_at_iso ASC`) for deterministic sequential sync.
 */
export function sortDraftsChronologically<
  TDraft extends Pick<PendingDraftRecord, 'id' | 'created_at_iso'>,
>(drafts: readonly TDraft[]): TDraft[] {
  return [...drafts].sort((a, b) => {
    const timeA = Date.parse(a.created_at_iso);
    const timeB = Date.parse(b.created_at_iso);
    if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
      return timeA - timeB;
    }
    if (a.created_at_iso !== b.created_at_iso) {
      return a.created_at_iso < b.created_at_iso ? -1 : 1;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export type SingleDraftSyncResult =
  | { status: 'parsed_ready' }
  | { status: 'failed'; errorMessage: string }
  | { status: 'RATE_LIMITED'; errorMessage?: string | undefined }
  | { status: 'OFFLINE'; errorMessage?: string | undefined };

export type SyncStopReason = 'completed' | 'offline' | 'rate_limited' | 'aborted';

export interface DraftSyncProgress {
  draftId: string;
  currentIndex: number;
  totalCount: number;
  phase: 'starting' | 'finished';
  result?: SingleDraftSyncResult | undefined;
}

export interface RunSequentialDraftSyncInput<
  TDraft extends Pick<PendingDraftRecord, 'id' | 'status' | 'created_at_iso'>,
> {
  drafts: readonly TDraft[];
  isOnline: boolean;
  syncSingleDraft: (
    draft: TDraft,
    currentIndex: number,
    totalCount: number,
  ) => Promise<SingleDraftSyncResult>;
  onDraftProgress?: ((progress: DraftSyncProgress) => void) | undefined;
  signal?: AbortSignal | undefined;
}

export interface SequentialDraftSyncSummary {
  totalEligible: number;
  syncedDraftIds: string[];
  failedDraftIds: string[];
  skippedDraftIds: string[];
  stoppedReason: SyncStopReason;
  errorMessage: string | null;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return 'Draft sync failed due to an unexpected error.';
}

/**
 * Runs on-demand sync for `captured_offline` and `parse_failed` drafts strictly sequentially
 * (`concurrency === 1`, NEVER `Promise.all`) in chronological (`created_at_iso ASC`) order.
 *
 * Syncing ONLY uploads/parses drafts into `parsed_ready`; it NEVER auto-posts transactions.
 */
export async function runSequentialDraftSync<
  TDraft extends Pick<PendingDraftRecord, 'id' | 'status' | 'created_at_iso'>,
>({
  drafts,
  isOnline,
  syncSingleDraft,
  onDraftProgress,
  signal,
}: RunSequentialDraftSyncInput<TDraft>): Promise<SequentialDraftSyncSummary> {
  const eligible = sortDraftsChronologically(
    drafts.filter((draft) => isSyncableDraftStatus(draft.status)),
  );

  if (eligible.length === 0) {
    return {
      totalEligible: 0,
      syncedDraftIds: [],
      failedDraftIds: [],
      skippedDraftIds: [],
      stoppedReason: 'completed',
      errorMessage: null,
    };
  }

  if (signal?.aborted) {
    return {
      totalEligible: eligible.length,
      syncedDraftIds: [],
      failedDraftIds: [],
      skippedDraftIds: eligible.map((d) => d.id),
      stoppedReason: 'aborted',
      errorMessage: 'Draft sync was cancelled.',
    };
  }

  if (!isOnline) {
    return {
      totalEligible: eligible.length,
      syncedDraftIds: [],
      failedDraftIds: [],
      skippedDraftIds: eligible.map((d) => d.id),
      stoppedReason: 'offline',
      errorMessage: 'Connect to the internet to sync pending drafts.',
    };
  }

  const syncedDraftIds: string[] = [];
  const failedDraftIds: string[] = [];
  const skippedDraftIds: string[] = [];
  let stoppedReason: SyncStopReason = 'completed';
  let errorMessage: string | null = null;

  for (let i = 0; i < eligible.length; i += 1) {
    const draft = eligible[i]!;
    if (signal?.aborted) {
      skippedDraftIds.push(...eligible.slice(i).map((d) => d.id));
      stoppedReason = 'aborted';
      errorMessage = 'Draft sync was cancelled.';
      break;
    }

    const currentIndex = i + 1;
    const totalCount = eligible.length;
    onDraftProgress?.({
      draftId: draft.id,
      currentIndex,
      totalCount,
      phase: 'starting',
    });

    let result: SingleDraftSyncResult;
    try {
      result = await syncSingleDraft(draft, currentIndex, totalCount);
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        skippedDraftIds.push(...eligible.slice(i).map((d) => d.id));
        stoppedReason = 'aborted';
        errorMessage = 'Draft sync was cancelled.';
        break;
      }
      result = { status: 'failed', errorMessage: toErrorMessage(error) };
    }

    onDraftProgress?.({
      draftId: draft.id,
      currentIndex,
      totalCount,
      phase: 'finished',
      result,
    });

    if (result.status === 'parsed_ready') {
      syncedDraftIds.push(draft.id);
    } else if (result.status === 'failed') {
      failedDraftIds.push(draft.id);
    } else if (result.status === 'RATE_LIMITED') {
      skippedDraftIds.push(...eligible.slice(i).map((d) => d.id));
      stoppedReason = 'rate_limited';
      errorMessage =
        result.errorMessage ?? 'AI parsing rate limit reached. Please wait a moment and try again.';
      break;
    } else if (result.status === 'OFFLINE') {
      skippedDraftIds.push(...eligible.slice(i).map((d) => d.id));
      stoppedReason = 'offline';
      errorMessage = result.errorMessage ?? 'Connection lost while syncing drafts.';
      break;
    } else {
      const exhaustiveCheck: never = result;
      throw new Error(`Unhandled sync result: ${String(exhaustiveCheck)}`);
    }

    if (signal?.aborted && i + 1 < eligible.length) {
      skippedDraftIds.push(...eligible.slice(i + 1).map((d) => d.id));
      stoppedReason = 'aborted';
      errorMessage = 'Draft sync was cancelled.';
      break;
    }
  }

  return {
    totalEligible: eligible.length,
    syncedDraftIds,
    failedDraftIds,
    skippedDraftIds,
    stoppedReason,
    errorMessage,
  };
}

export interface DiscardPendingDraftInput {
  userId: string;
  draftId: string;
  draftsRepo: Pick<PendingDraftsRepository, 'getDraftById' | 'listEntriesByDraft' | 'deleteDraft'>;
  fsPort: Pick<FileSystemPort, 'deleteIfExistsAsync'>;
}

export interface DiscardPendingDraftResult {
  deleted: boolean;
  deletedFileUris: string[];
}

/**
 * Discards a pending draft and cleans up its local audio/receipt files and SQLite rows.
 * Refuses to discard drafts actively in-flight (`uploading`, `parsing`, `submitting`).
 */
export async function discardPendingDraft({
  userId,
  draftId,
  draftsRepo,
  fsPort,
}: DiscardPendingDraftInput): Promise<DiscardPendingDraftResult> {
  const draft = await draftsRepo.getDraftById(userId, draftId);
  if (draft === null) {
    return { deleted: false, deletedFileUris: [] };
  }

  if (isInFlightDraftStatus(draft.status)) {
    throw new Error('Cannot discard a draft while sync or submission is in progress.');
  }

  const entries = await draftsRepo.listEntriesByDraft(userId, draftId);
  const hasProtectedEntry = entries.some(
    (entry) => entry.status === 'confirmed' || entry.status === 'submitting',
  );
  if (hasProtectedEntry) {
    throw new Error(
      'Cannot discard a draft that has confirmed or submitting entries. Skip remaining entries instead.',
    );
  }

  const fileUris = new Set<string>();
  if (draft.local_audio_uri && draft.local_audio_uri.trim().length > 0) {
    fileUris.add(draft.local_audio_uri);
  }
  for (const entry of entries) {
    if (entry.local_receipt_uri && entry.local_receipt_uri.trim().length > 0) {
      fileUris.add(entry.local_receipt_uri);
    }
  }

  const deletedFileUris: string[] = [];
  for (const uri of fileUris) {
    await fsPort.deleteIfExistsAsync(uri);
    deletedFileUris.push(uri);
  }

  const deleted = await draftsRepo.deleteDraft(userId, draftId);
  return { deleted, deletedFileUris };
}
