import type { ParseEntryRequestDto, ParseEntryResponseDto } from '@repo/shared';
import type {
  PendingDraftEntryStatus,
  PendingDraftRecord,
  PendingDraftStatus,
} from '../contracts/index.js';
import type {
  StoredPendingDraftEntry,
  UpdateDraftStatusOptions,
  UpsertPendingDraftEntryInput,
} from '../storage/repositories.js';
import { assertValidUserId } from '../storage/validation.js';
import {
  PARSE_ENTRY_TIMEOUT_MS,
  ParseEntryApiError,
  callParseEntryApi,
  type FetchPort,
  type ParseEntryApiErrorCode,
} from './parse-entry-client.js';
import {
  VoiceUploadError,
  defaultVoiceUuidGenerator,
  uploadVoiceDraftAudio,
  type SupabaseVoiceStoragePort,
  type VoiceUuidGenerator,
} from './voice-upload.js';

export const ESCAPE_HATCH_DELAY_MS = 8_000 as const;

export const PARSE_PROGRESS_STEPS = ['uploading', 'parsing', 'preparing'] as const;

export type ParseProgressStep = (typeof PARSE_PROGRESS_STEPS)[number];

export const PARSE_PROGRESS_LABELS: Readonly<Record<ParseProgressStep, string>> = {
  uploading: 'Uploading audio...',
  parsing: 'Understanding note...',
  preparing: 'Preparing preview...',
};

export function getParseProgressLabel(step: ParseProgressStep): string {
  return PARSE_PROGRESS_LABELS[step];
}

export interface ParseProgressUpdate {
  readonly step: ParseProgressStep;
  readonly label: string;
}

export interface ParseDraftsRepositoryPort {
  upsertDraft(draft: PendingDraftRecord): Promise<PendingDraftRecord>;
  updateDraftStatus?(
    userId: string,
    draftId: string,
    status: PendingDraftStatus,
    options?: UpdateDraftStatusOptions,
  ): Promise<boolean>;
}

export interface ParseDraftEntriesRepositoryPort {
  listEntriesByDraft(userId: string, draftId: string): Promise<StoredPendingDraftEntry[]>;
  upsertDraftEntries(
    userId: string,
    draftId: string,
    entries: readonly UpsertPendingDraftEntryInput[],
  ): Promise<StoredPendingDraftEntry[]>;
}

export type ParsePipelineErrorCode =
  | ParseEntryApiErrorCode
  | 'INVALID_INPUT'
  | 'FILE_TOO_LARGE'
  | 'UPLOAD_FAILED'
  | 'UNKNOWN_ERROR';

export interface RunParseDraftPipelineParams {
  readonly draft: PendingDraftRecord;
  readonly userId: string;
  readonly apiBaseUrl: string;
  readonly accessToken: string;
  readonly storagePort: SupabaseVoiceStoragePort;
  readonly draftsRepo: ParseDraftsRepositoryPort;
  readonly entriesRepo: ParseDraftEntriesRepositoryPort;
  readonly fetchPort?: FetchPort | undefined;
  readonly generateUuid?: VoiceUuidGenerator | undefined;
  readonly onProgress?: ((update: ParseProgressUpdate) => void) | undefined;
  readonly onEscapeHatchAvailable?: (() => void) | undefined;
  readonly isRetryAfterFailure?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly escapeHatchDelayMs?: number | undefined;
  readonly nowIso?: (() => string) | undefined;
}

export interface ParseDraftPipelineSuccess {
  readonly ok: true;
  readonly draft: PendingDraftRecord;
  readonly entries: StoredPendingDraftEntry[];
  readonly response: ParseEntryResponseDto;
  readonly retriedAfterStaleAudio: boolean;
}

export interface ParseDraftPipelineFailure {
  readonly ok: false;
  readonly draft: PendingDraftRecord;
  readonly errorCode: ParsePipelineErrorCode;
  readonly errorMessage: string;
  readonly retryAfterSeconds: number | null;
  readonly retriedAfterStaleAudio: boolean;
}

export type ParseDraftPipelineResult = ParseDraftPipelineSuccess | ParseDraftPipelineFailure;

function resolveEntryStatus(
  entryIndex: number,
  confirmedIndices: ReadonlySet<number>,
  skippedIndices: ReadonlySet<number>,
): PendingDraftEntryStatus {
  if (confirmedIndices.has(entryIndex)) {
    return 'confirmed';
  }
  if (skippedIndices.has(entryIndex)) {
    return 'skipped';
  }
  return 'pending';
}

function buildParseRequestPayload(draft: PendingDraftRecord): ParseEntryRequestDto {
  if (draft.input_mode === 'voice') {
    if (!draft.audio_storage_path) {
      throw new VoiceUploadError(
        'INVALID_INPUT',
        `Voice draft ${draft.id} is missing audio_storage_path before /api/parse-entry call.`,
      );
    }
    return {
      client_request_id: draft.client_request_id,
      input_mode: 'voice',
      audio_storage_path: draft.audio_storage_path,
      reference_date_ist: draft.reference_date_ist,
    };
  }

  const rawText = draft.raw_text_input?.trim() ?? '';
  if (rawText.length === 0) {
    throw new ParseEntryApiError(
      'VALIDATION_ERROR',
      `Text draft ${draft.id} has empty raw_text_input.`,
    );
  }

  return {
    client_request_id: draft.client_request_id,
    input_mode: 'text',
    raw_text_input: rawText,
    reference_date_ist: draft.reference_date_ist,
  };
}

function classifyPipelineError(err: unknown): {
  code: ParsePipelineErrorCode;
  message: string;
  retryAfterSeconds: number | null;
} {
  if (err instanceof ParseEntryApiError) {
    return {
      code: err.code,
      message: err.message,
      retryAfterSeconds: err.retryAfterSeconds,
    };
  }
  if (err instanceof VoiceUploadError) {
    return {
      code: err.code,
      message: err.message,
      retryAfterSeconds: null,
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    code: 'UNKNOWN_ERROR',
    message,
    retryAfterSeconds: null,
  };
}

/**
 * Orchestrates the full MOB-11 AI parse pipeline:
 * 1. Fresh `client_request_id` on retry after `parse_failed` while reusing `audio_storage_path`.
 * 2. Storage-first audio upload for voice drafts (decoupled `<upload_uuid>`, persisted immediately).
 * 3. Stepped progress updates (`uploading` -> `parsing` -> `preparing`) + 8s escape hatch timer.
 * 4. Single transparent self-heal re-upload on HTTP 422 `STORAGE_OBJECT_NOT_FOUND` (never loops).
 * 5. Idempotent SQLite sync of `pending_drafts` + `pending_draft_entries` preserving entry
 *    `client_request_id` and syncing `confirmed_entry_indices` / `skipped_entry_indices`.
 * 6. On any failure, marks `status: 'parse_failed'` with `error_message` while strictly
 *    preserving `local_audio_uri`.
 */
export async function runParseDraftPipeline(
  params: RunParseDraftPipelineParams,
): Promise<ParseDraftPipelineResult> {
  const safeUserId = assertValidUserId(params.userId);
  const generateUuid = params.generateUuid ?? defaultVoiceUuidGenerator;
  const nowIso = params.nowIso ?? (() => new Date().toISOString());
  const timeoutMs = params.timeoutMs ?? PARSE_ENTRY_TIMEOUT_MS;
  const escapeHatchDelayMs = params.escapeHatchDelayMs ?? ESCAPE_HATCH_DELAY_MS;

  let activeDraft: PendingDraftRecord = {
    ...params.draft,
    parse_warnings: [...params.draft.parse_warnings],
  };
  let retriedAfterStaleAudio = false;

  const emitProgress = (step: ParseProgressStep): void => {
    params.onProgress?.({
      step,
      label: getParseProgressLabel(step),
    });
  };

  let escapeHatchTimer: ReturnType<typeof setTimeout> | null = null;
  if (params.onEscapeHatchAvailable && escapeHatchDelayMs > 0) {
    escapeHatchTimer = setTimeout(() => {
      params.onEscapeHatchAvailable?.();
    }, escapeHatchDelayMs);
  }

  try {
    // Retry after `parse_failed`: mint a fresh client_request_id while reusing audio_storage_path
    if (params.isRetryAfterFailure === true || activeDraft.status === 'parse_failed') {
      activeDraft = await params.draftsRepo.upsertDraft({
        ...activeDraft,
        client_request_id: generateUuid(),
        error_message: null,
        updated_at_iso: nowIso(),
      });
    }

    // Step 1: Storage-first voice audio upload (skipped if already persisted or text draft)
    if (activeDraft.input_mode === 'voice') {
      const hasPersistedAudio =
        typeof activeDraft.audio_storage_path === 'string' &&
        activeDraft.audio_storage_path.trim().length > 0;

      if (!hasPersistedAudio) {
        activeDraft = await params.draftsRepo.upsertDraft({
          ...activeDraft,
          status: 'uploading',
          error_message: null,
          updated_at_iso: nowIso(),
        });
        emitProgress('uploading');

        const uploaded = await uploadVoiceDraftAudio({
          draft: activeDraft,
          userId: safeUserId,
          storagePort: params.storagePort,
          draftsRepo: params.draftsRepo,
          generateUuid,
          nowIso,
        });
        activeDraft = uploaded.updatedDraft;
      }
    }

    // Step 2: Transition to 'parsing' and call POST /api/parse-entry
    activeDraft = await params.draftsRepo.upsertDraft({
      ...activeDraft,
      status: 'parsing',
      error_message: null,
      updated_at_iso: nowIso(),
    });
    emitProgress('parsing');

    let response: ParseEntryResponseDto;
    try {
      response = await callParseEntryApi({
        apiBaseUrl: params.apiBaseUrl,
        accessToken: params.accessToken,
        payload: buildParseRequestPayload(activeDraft),
        timeoutMs,
        fetchPort: params.fetchPort,
      });
    } catch (firstErr: unknown) {
      const canSelfHeal =
        firstErr instanceof ParseEntryApiError &&
        firstErr.code === 'STORAGE_OBJECT_NOT_FOUND' &&
        activeDraft.input_mode === 'voice' &&
        typeof activeDraft.local_audio_uri === 'string' &&
        activeDraft.local_audio_uri.trim().length > 0;

      if (!canSelfHeal) {
        throw firstErr;
      }

      // Single transparent self-heal: clear stale audio_storage_path, re-upload once with fresh UUID
      retriedAfterStaleAudio = true;
      activeDraft = await params.draftsRepo.upsertDraft({
        ...activeDraft,
        audio_storage_path: null,
        status: 'uploading',
        error_message: null,
        updated_at_iso: nowIso(),
      });
      emitProgress('uploading');

      const reuploaded = await uploadVoiceDraftAudio({
        draft: activeDraft,
        userId: safeUserId,
        storagePort: params.storagePort,
        draftsRepo: params.draftsRepo,
        generateUuid,
        nowIso,
      });
      activeDraft = reuploaded.updatedDraft;

      activeDraft = await params.draftsRepo.upsertDraft({
        ...activeDraft,
        status: 'parsing',
        error_message: null,
        updated_at_iso: nowIso(),
      });
      emitProgress('parsing');

      // Second and FINAL attempt — never loop if this also fails
      response = await callParseEntryApi({
        apiBaseUrl: params.apiBaseUrl,
        accessToken: params.accessToken,
        payload: buildParseRequestPayload(activeDraft),
        timeoutMs,
        fetchPort: params.fetchPort,
      });
    }

    // Step 3: Preparing preview — idempotently sync pending_draft_entries and parent draft
    emitProgress('preparing');

    const syncTimestamp = nowIso();
    const existingEntries = await params.entriesRepo.listEntriesByDraft(safeUserId, activeDraft.id);
    const existingByIndex = new Map<number, StoredPendingDraftEntry>(
      existingEntries.map((entry) => [entry.entry_index, entry]),
    );
    const confirmedSet = new Set<number>(response.confirmed_entry_indices);
    const skippedSet = new Set<number>(response.skipped_entry_indices);

    const entryInputs: UpsertPendingDraftEntryInput[] = response.entries.map((parsedEntry) => {
      const existing = existingByIndex.get(parsedEntry.entry_index);
      const status = resolveEntryStatus(parsedEntry.entry_index, confirmedSet, skippedSet);

      if (existing) {
        return {
          ...existing,
          status,
          parsed_entry: parsedEntry,
          error_message: null,
          updated_at_iso: syncTimestamp,
        };
      }

      return {
        id: generateUuid(),
        draft_id: activeDraft.id,
        user_id: safeUserId,
        entry_index: parsedEntry.entry_index,
        client_request_id: generateUuid(),
        status,
        parsed_entry: parsedEntry,
        edited_payload: null,
        uploaded_receipt_path: null,
        local_receipt_uri: null,
        transaction_id: null,
        error_message: null,
        created_at_iso: syncTimestamp,
        updated_at_iso: syncTimestamp,
      };
    });

    const syncedEntries = await params.entriesRepo.upsertDraftEntries(
      safeUserId,
      activeDraft.id,
      entryInputs,
    );

    const readyDraft = await params.draftsRepo.upsertDraft({
      ...activeDraft,
      status: 'parsed_ready',
      ai_parse_log_id: response.ai_parse_log_id,
      transcript: response.transcript,
      parse_warnings: [...response.parse_warnings],
      error_message: null,
      updated_at_iso: syncTimestamp,
    });

    return {
      ok: true,
      draft: readyDraft,
      entries: syncedEntries,
      response,
      retriedAfterStaleAudio,
    };
  } catch (err: unknown) {
    const classified = classifyPipelineError(err);
    const failedDraft = await params.draftsRepo.upsertDraft({
      ...activeDraft,
      status: 'parse_failed',
      error_message: classified.message,
      // Explicitly preserve local_audio_uri on all failure paths (including 20s timeout)
      local_audio_uri: params.draft.local_audio_uri,
      updated_at_iso: nowIso(),
    });

    return {
      ok: false,
      draft: failedDraft,
      errorCode: classified.code,
      errorMessage: classified.message,
      retryAfterSeconds: classified.retryAfterSeconds,
      retriedAfterStaleAudio,
    };
  } finally {
    if (escapeHatchTimer !== null) {
      clearTimeout(escapeHatchTimer);
    }
  }
}
