import { MAX_TEXT_INPUT_CHARS, assertValidIsoDate, getTodayIst } from '@repo/shared';
import type { PendingDraftRecord } from '../contracts/index.js';
import type { DocumentFileStore, InMemoryFileSystemPort } from '../storage/file-store.js';
import type { PendingDraftsRepository } from '../storage/repositories.js';
import { assertNonEmptyString, assertValidUserId } from '../storage/validation.js';
import {
  MAX_CLIENT_AUDIO_BYTES,
  assertSupportedAudioUri,
} from './audio-recorder.js';

const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type UuidGenerator = () => string;

export type VoiceCaptureErrorCode =
  | 'INVALID_INPUT'
  | 'AUDIO_TOO_LARGE'
  | 'AUDIO_COPY_FAILED'
  | 'EMPTY_TEXT_INPUT'
  | 'TEXT_TOO_LONG'
  | 'PERSISTENCE_FAILED';

export class VoiceCaptureError extends Error {
  readonly code: VoiceCaptureErrorCode;

  constructor(code: VoiceCaptureErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'VoiceCaptureError';
    this.code = code;
  }
}

export interface CopiedAudioFile {
  readonly uri: string;
  readonly sizeBytes: number;
}

export interface AudioFileCopierPort {
  copyToDurablePath(sourceUri: string, destinationUri: string): Promise<CopiedAudioFile>;
  deleteIfExists(uri: string): Promise<void>;
  exists(uri: string): Promise<boolean>;
}

function defaultUuidGenerator(): string {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || typeof cryptoObj.randomUUID !== 'function') {
    throw new VoiceCaptureError(
      'INVALID_INPUT',
      'crypto.randomUUID() is unavailable in this runtime',
    );
  }
  return cryptoObj.randomUUID();
}

function generateValidatedUuid(generator: UuidGenerator, label: string): string {
  const value = generator();
  if (typeof value !== 'string' || !UUID_V4_PATTERN.test(value)) {
    throw new VoiceCaptureError(
      'INVALID_INPUT',
      `${label} must be a valid UUIDv4 (received "${String(value)}")`,
    );
  }
  return value;
}

function assertValidAudioSize(sizeBytes: number): number {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    throw new VoiceCaptureError(
      'AUDIO_COPY_FAILED',
      `Audio file size must be a positive byte count (received ${String(sizeBytes)})`,
    );
  }
  if (sizeBytes > MAX_CLIENT_AUDIO_BYTES) {
    const actualKb = Math.ceil(sizeBytes / 1024);
    const limitMb = Math.round(MAX_CLIENT_AUDIO_BYTES / 1_048_576);
    throw new VoiceCaptureError(
      'AUDIO_TOO_LARGE',
      `Voice recording (${String(actualKb)} KB) exceeds the ${String(limitMb)} MB limit.`,
    );
  }
  return sizeBytes;
}

function getParentDirectoryUri(fileUri: string): string | null {
  const lastSlash = fileUri.lastIndexOf('/');
  if (lastSlash <= 0) {
    return null;
  }
  return fileUri.slice(0, lastSlash + 1);
}

/**
 * Production `AudioFileCopierPort` using lazy `import('expo-file-system')`.
 * Moves/copies finalized `.m4a` recordings into `DocumentFileStore` under `Paths.document`.
 */
export class ExpoAudioFileCopierPort implements AudioFileCopierPort {
  async copyToDurablePath(sourceUri: string, destinationUri: string): Promise<CopiedAudioFile> {
    const validSource = assertSupportedAudioUri(sourceUri);
    const validDest = assertSupportedAudioUri(destinationUri);
    const FileSystem = await import('expo-file-system');

    const sourceFile = new FileSystem.File(validSource);
    if (!sourceFile.exists) {
      throw new VoiceCaptureError(
        'AUDIO_COPY_FAILED',
        `Recorded audio file does not exist at "${validSource}"`,
      );
    }

    assertValidAudioSize(sourceFile.size);

    const parentUri = getParentDirectoryUri(validDest);
    if (parentUri !== null) {
      const parentDir = new FileSystem.Directory(parentUri);
      parentDir.create({ intermediates: true, idempotent: true });
    }

    const destFile = new FileSystem.File(validDest);
    if (validSource !== validDest) {
      await sourceFile.copy(destFile, { overwrite: true });
    }

    if (!destFile.exists) {
      throw new VoiceCaptureError(
        'AUDIO_COPY_FAILED',
        `Copied audio file missing at durable path "${validDest}"`,
      );
    }

    const copiedSize = assertValidAudioSize(destFile.size);

    if (validSource !== validDest) {
      try {
        if (sourceFile.exists) {
          sourceFile.delete();
        }
      } catch {
        // Best-effort cleanup of temp source after durable copy succeeds.
      }
    }

    return {
      uri: destFile.uri,
      sizeBytes: copiedSize,
    };
  }

  async deleteIfExists(uri: string): Promise<void> {
    const validUri = assertNonEmptyString(uri, 'uri');
    const FileSystem = await import('expo-file-system');
    const file = new FileSystem.File(validUri);
    if (file.exists) {
      file.delete();
    }
  }

  async exists(uri: string): Promise<boolean> {
    const validUri = assertNonEmptyString(uri, 'uri');
    const FileSystem = await import('expo-file-system');
    const file = new FileSystem.File(validUri);
    return file.exists;
  }
}

/**
 * Deterministic in-memory `AudioFileCopierPort` for Vitest tests.
 * Syncs copied files into `InMemoryFileSystemPort` when supplied so `DocumentFileStore`
 * and `FileSystemPort` checks observe durable files directly.
 */
export class InMemoryAudioFileCopierPort implements AudioFileCopierPort {
  private readonly fs: InMemoryFileSystemPort | null;
  private readonly fileSizes = new Map<string, number>();

  constructor(fs: InMemoryFileSystemPort | null = null) {
    this.fs = fs;
  }

  registerSourceFile(uri: string, sizeBytes: number, content = 'M4A_MOOV_VALID'): void {
    this.fileSizes.set(uri, sizeBytes);
    this.fs?.writeFileForTest(uri, content);
  }

  async copyToDurablePath(sourceUri: string, destinationUri: string): Promise<CopiedAudioFile> {
    const validSource = assertSupportedAudioUri(sourceUri);
    const validDest = assertSupportedAudioUri(destinationUri);

    const sourceSize = this.fileSizes.get(validSource);
    if (sourceSize === undefined) {
      throw new VoiceCaptureError(
        'AUDIO_COPY_FAILED',
        `In-memory audio source missing at "${validSource}"`,
      );
    }

    assertValidAudioSize(sourceSize);

    const parentUri = getParentDirectoryUri(validDest);
    if (parentUri !== null && this.fs !== null) {
      await this.fs.ensureDirectoryAsync(parentUri);
    }

    this.fileSizes.set(validDest, sourceSize);
    this.fs?.writeFileForTest(validDest, `M4A_DURABLE:${String(sourceSize)}`);

    if (validSource !== validDest) {
      this.fileSizes.delete(validSource);
      await this.fs?.deleteIfExistsAsync(validSource);
    }

    return {
      uri: validDest,
      sizeBytes: sourceSize,
    };
  }

  async deleteIfExists(uri: string): Promise<void> {
    this.fileSizes.delete(uri);
    await this.fs?.deleteIfExistsAsync(uri);
  }

  async exists(uri: string): Promise<boolean> {
    if (this.fileSizes.has(uri)) {
      return true;
    }
    return (await this.fs?.existsAsync(uri)) ?? false;
  }

  getSizeBytes(uri: string): number | null {
    return this.fileSizes.get(uri) ?? null;
  }
}

export interface CaptureVoiceDraftParams {
  readonly userId: string;
  readonly sourceAudioUri: string;
  readonly sizeBytes?: number | undefined;
  readonly repository: PendingDraftsRepository;
  readonly fileStore: DocumentFileStore;
  readonly audioCopier: AudioFileCopierPort;
  readonly referenceDateIst?: string | undefined;
  readonly generateUuid?: UuidGenerator | undefined;
  readonly nowIso?: (() => string) | undefined;
}

/**
 * Durably copies a finalized `.m4a` recording into `FileSystem.documentDirectory/pending_drafts/<user_id>/`
 * and writes a SQLite `pending_drafts` row (`status: 'captured_offline'`) BEFORE any network call.
 */
export async function captureVoiceDraft(
  params: CaptureVoiceDraftParams,
): Promise<PendingDraftRecord> {
  const validUserId = assertValidUserId(params.userId);
  const validSourceUri = assertSupportedAudioUri(params.sourceAudioUri);

  if (params.sizeBytes !== undefined) {
    assertValidAudioSize(params.sizeBytes);
  }

  const referenceDateIst = assertValidIsoDate(
    params.referenceDateIst ?? getTodayIst(),
    'referenceDateIst',
  );
  const generateUuid = params.generateUuid ?? defaultUuidGenerator;
  const localDraftId = generateValidatedUuid(generateUuid, 'localDraftId');
  const clientRequestId = generateValidatedUuid(generateUuid, 'client_request_id');
  const timestamp = (params.nowIso ?? (() => new Date().toISOString()))();

  await params.fileStore.ensureUserDirs(validUserId);
  const durableAudioUri = await params.fileStore.getPendingDraftAudioPath(
    validUserId,
    localDraftId,
    'm4a',
  );

  const copied = await params.audioCopier.copyToDurablePath(validSourceUri, durableAudioUri);
  try {
    assertValidAudioSize(copied.sizeBytes);
  } catch (error) {
    await params.audioCopier.deleteIfExists(copied.uri);
    throw error;
  }

  const draft: PendingDraftRecord = {
    id: localDraftId,
    user_id: validUserId,
    client_request_id: clientRequestId,
    input_mode: 'voice',
    status: 'captured_offline',
    local_audio_uri: copied.uri,
    audio_storage_path: null,
    raw_text_input: null,
    reference_date_ist: referenceDateIst,
    ai_parse_log_id: null,
    transcript: null,
    parse_warnings: [],
    error_message: null,
    created_at_iso: timestamp,
    updated_at_iso: timestamp,
  };

  try {
    return await params.repository.upsertDraft(draft);
  } catch (error) {
    await params.audioCopier.deleteIfExists(copied.uri);
    throw new VoiceCaptureError(
      'PERSISTENCE_FAILED',
      error instanceof Error ? error.message : 'Failed to persist voice draft to SQLite',
      { cause: error },
    );
  }
}

/**
 * Validates and trims a Treasurer text-mode note (`1..1000` characters).
 */
export function validateTextDraftInput(rawTextInput: string): string {
  if (typeof rawTextInput !== 'string') {
    throw new VoiceCaptureError('EMPTY_TEXT_INPUT', 'Please enter a note before saving.');
  }
  const trimmed = rawTextInput.trim();
  if (trimmed.length === 0) {
    throw new VoiceCaptureError('EMPTY_TEXT_INPUT', 'Please enter a note before saving.');
  }
  if (trimmed.length > MAX_TEXT_INPUT_CHARS) {
    throw new VoiceCaptureError(
      'TEXT_TOO_LONG',
      `Note must be ${String(MAX_TEXT_INPUT_CHARS)} characters or fewer (currently ${String(trimmed.length)}).`,
    );
  }
  return trimmed;
}

export interface CaptureTextDraftParams {
  readonly userId: string;
  readonly rawTextInput: string;
  readonly repository: PendingDraftsRepository;
  readonly referenceDateIst?: string | undefined;
  readonly generateUuid?: UuidGenerator | undefined;
  readonly nowIso?: (() => string) | undefined;
}

/**
 * Validates a text note (`<= 1,000` chars) and persists a SQLite `pending_drafts` row
 * (`input_mode: 'text'`, `status: 'captured_offline'`) BEFORE any network call.
 */
export async function captureTextDraft(
  params: CaptureTextDraftParams,
): Promise<PendingDraftRecord> {
  const validUserId = assertValidUserId(params.userId);
  const trimmedText = validateTextDraftInput(params.rawTextInput);
  const referenceDateIst = assertValidIsoDate(
    params.referenceDateIst ?? getTodayIst(),
    'referenceDateIst',
  );

  const generateUuid = params.generateUuid ?? defaultUuidGenerator;
  const localDraftId = generateValidatedUuid(generateUuid, 'localDraftId');
  const clientRequestId = generateValidatedUuid(generateUuid, 'client_request_id');
  const timestamp = (params.nowIso ?? (() => new Date().toISOString()))();

  const draft: PendingDraftRecord = {
    id: localDraftId,
    user_id: validUserId,
    client_request_id: clientRequestId,
    input_mode: 'text',
    status: 'captured_offline',
    local_audio_uri: null,
    audio_storage_path: null,
    raw_text_input: trimmedText,
    reference_date_ist: referenceDateIst,
    ai_parse_log_id: null,
    transcript: null,
    parse_warnings: [],
    error_message: null,
    created_at_iso: timestamp,
    updated_at_iso: timestamp,
  };

  return params.repository.upsertDraft(draft);
}
