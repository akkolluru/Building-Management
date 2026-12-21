import { MAX_VOICE_BYTES, VoiceStoragePathSchema } from '@repo/shared';
import type { PendingDraftRecord } from '../contracts/index.js';
import { assertNonEmptyString, assertValidUserId } from '../storage/validation.js';

export const VOICE_NOTES_BUCKET = 'voice-notes' as const;
export const VOICE_AUDIO_CONTENT_TYPE = 'audio/mp4' as const;

export type VoiceUploadErrorCode = 'INVALID_INPUT' | 'FILE_TOO_LARGE' | 'UPLOAD_FAILED';

export class VoiceUploadError extends Error {
  readonly code: VoiceUploadErrorCode;

  constructor(code: VoiceUploadErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'VoiceUploadError';
    this.code = code;
  }
}

export interface SupabaseVoiceStoragePort {
  uploadAudioFile(
    bucketPath: string,
    localAudioUri: string,
    contentType: typeof VOICE_AUDIO_CONTENT_TYPE,
  ): Promise<{ readonly path: string }>;
}

export interface VoiceDraftsRepositoryPort {
  upsertDraft(draft: PendingDraftRecord): Promise<PendingDraftRecord>;
}

export type VoiceUuidGenerator = () => string;

export function defaultVoiceUuidGenerator(): string {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || typeof cryptoObj.randomUUID !== 'function') {
    throw new VoiceUploadError(
      'UPLOAD_FAILED',
      'crypto.randomUUID() is unavailable in this runtime',
    );
  }
  return cryptoObj.randomUUID();
}

/**
 * Constructs `<userId>/<uploadUuid>.m4a` and validates it strictly against `VoiceStoragePathSchema`.
 */
export function buildVoiceStoragePath(userId: string, uploadUuid: string): string {
  const safeUserId = assertValidUserId(userId);
  const candidate = `${safeUserId}/${uploadUuid}.m4a`;
  const parsed = VoiceStoragePathSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new VoiceUploadError(
      'INVALID_INPUT',
      parsed.error.issues[0]?.message ??
        `Invalid voice storage path generated from userId="${safeUserId}" and uploadUuid="${String(uploadUuid)}"`,
    );
  }
  return parsed.data;
}

export interface UploadVoiceDraftAudioParams {
  readonly draft: PendingDraftRecord;
  readonly userId: string;
  readonly storagePort: SupabaseVoiceStoragePort;
  readonly draftsRepo: VoiceDraftsRepositoryPort;
  readonly generateUuid?: VoiceUuidGenerator | undefined;
  readonly nowIso?: (() => string) | undefined;
}

export interface UploadVoiceDraftAudioResult {
  readonly audioStoragePath: string;
  readonly uploadUuid: string | null;
  readonly reusedExisting: boolean;
  readonly updatedDraft: PendingDraftRecord;
}

/**
 * Storage-first audio upload for a voice draft:
 * - If `draft.audio_storage_path` is already persisted, reuses it without re-uploading.
 * - Otherwise generates a fresh random UUIDv4 (`<upload_uuid>`, decoupled from
 *   `draft.client_request_id`), uploads to private bucket `voice-notes` with `upsert: false`,
 *   and immediately persists `audio_storage_path` in SQLite `pending_drafts`.
 */
export async function uploadVoiceDraftAudio(
  params: UploadVoiceDraftAudioParams,
): Promise<UploadVoiceDraftAudioResult> {
  const safeUserId = assertValidUserId(params.userId);
  if (params.draft.user_id !== safeUserId) {
    throw new VoiceUploadError(
      'INVALID_INPUT',
      `Draft ${params.draft.id} user_id (${params.draft.user_id}) does not match userId (${safeUserId})`,
    );
  }

  const existingPath = params.draft.audio_storage_path?.trim() ?? '';
  if (existingPath.length > 0) {
    const validated = VoiceStoragePathSchema.safeParse(existingPath);
    if (!validated.success) {
      throw new VoiceUploadError(
        'INVALID_INPUT',
        `Persisted audio_storage_path is invalid: ${validated.error.issues[0]?.message ?? existingPath}`,
      );
    }
    return {
      audioStoragePath: validated.data,
      uploadUuid: null,
      reusedExisting: true,
      updatedDraft: params.draft,
    };
  }

  if (
    typeof params.draft.local_audio_uri !== 'string' ||
    params.draft.local_audio_uri.trim().length === 0
  ) {
    throw new VoiceUploadError(
      'INVALID_INPUT',
      `Voice draft ${params.draft.id} has no local_audio_uri available to upload`,
    );
  }

  const safeLocalUri = assertNonEmptyString(params.draft.local_audio_uri, 'draft.local_audio_uri');
  const generateUuid = params.generateUuid ?? defaultVoiceUuidGenerator;
  const uploadUuid = generateUuid();
  const bucketPath = buildVoiceStoragePath(safeUserId, uploadUuid);

  const uploaded = await params.storagePort.uploadAudioFile(
    bucketPath,
    safeLocalUri,
    VOICE_AUDIO_CONTENT_TYPE,
  );

  const persistedPath = uploaded.path.trim().length > 0 ? uploaded.path.trim() : bucketPath;
  const validatedPersisted = VoiceStoragePathSchema.safeParse(persistedPath);
  if (!validatedPersisted.success) {
    throw new VoiceUploadError(
      'UPLOAD_FAILED',
      `Storage returned invalid voice path "${persistedPath}"`,
    );
  }

  const timestamp = (params.nowIso ?? (() => new Date().toISOString()))();
  const updatedDraft: PendingDraftRecord = {
    ...params.draft,
    audio_storage_path: validatedPersisted.data,
    updated_at_iso: timestamp,
  };

  const savedDraft = await params.draftsRepo.upsertDraft(updatedDraft);

  return {
    audioStoragePath: validatedPersisted.data,
    uploadUuid,
    reusedExisting: false,
    updatedDraft: savedDraft,
  };
}

export interface SupabaseVoiceBucketLike {
  upload(
    path: string,
    fileBody: ArrayBuffer,
    fileOptions?: { upsert?: boolean; contentType?: string },
  ): Promise<{ data: { path: string } | null; error: { message: string } | null }>;
}

export interface SupabaseVoiceClientLike {
  storage: {
    from(bucketId: string): SupabaseVoiceBucketLike;
  };
}

/**
 * Production adapter wrapping a Supabase client's `storage.from('voice-notes')`.
 * Reads the local `.m4a` file via `expo-file-system` `File.arrayBuffer()` (ZERO JS base64)
 * and enforces `upsert: false` + `contentType: 'audio/mp4'` + `MAX_VOICE_BYTES`.
 */
export function createSupabaseVoiceStoragePort(
  supabaseClient: SupabaseVoiceClientLike,
): SupabaseVoiceStoragePort {
  return {
    async uploadAudioFile(bucketPath, localAudioUri, contentType) {
      const validatedPath = VoiceStoragePathSchema.safeParse(bucketPath);
      if (!validatedPath.success) {
        throw new VoiceUploadError(
          'INVALID_INPUT',
          validatedPath.error.issues[0]?.message ?? `Invalid voice bucket path "${bucketPath}"`,
        );
      }

      const safeUri = assertNonEmptyString(localAudioUri, 'localAudioUri');
      const FileSystem = await import('expo-file-system');
      const localFile = new FileSystem.File(safeUri);
      const buffer = await localFile.arrayBuffer();

      if (buffer.byteLength <= 0) {
        throw new VoiceUploadError('INVALID_INPUT', 'Voice recording file is empty.');
      }
      if (buffer.byteLength > MAX_VOICE_BYTES) {
        throw new VoiceUploadError(
          'FILE_TOO_LARGE',
          `Voice recording exceeds maximum allowed size of ${MAX_VOICE_BYTES} bytes.`,
        );
      }

      const { data, error } = await supabaseClient.storage
        .from(VOICE_NOTES_BUCKET)
        .upload(validatedPath.data, buffer, {
          upsert: false,
          contentType,
        });

      if (error || !data) {
        throw new VoiceUploadError(
          'UPLOAD_FAILED',
          error?.message ?? `Failed to upload voice note to ${validatedPath.data}`,
          { cause: error },
        );
      }

      return { path: data.path };
    },
  };
}
