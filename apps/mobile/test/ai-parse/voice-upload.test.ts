import { describe, expect, it, vi } from 'vitest';
import {
  VOICE_AUDIO_CONTENT_TYPE,
  VoiceUploadError,
  buildVoiceStoragePath,
  uploadVoiceDraftAudio,
  type SupabaseVoiceStoragePort,
} from '../../src/ai-parse/voice-upload.js';
import type { PendingDraftRecord } from '../../src/contracts/index.js';
import {
  InMemorySqliteExecutor,
  PendingDraftsRepository,
  initializeStorageSchema,
} from '../../src/storage/index.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const CLIENT_REQ_ID = '22222222-2222-4222-8222-222222222222';
const UPLOAD_UUID_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UPLOAD_UUID_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function makeVoiceDraft(overrides: Partial<PendingDraftRecord> = {}): PendingDraftRecord {
  return {
    id: 'draft-voice-1',
    user_id: USER_ID,
    client_request_id: CLIENT_REQ_ID,
    input_mode: 'voice',
    status: 'captured_offline',
    local_audio_uri: `file:///app-sandbox/documents/pending_drafts/${USER_ID}/draft-voice-1.m4a`,
    audio_storage_path: null,
    raw_text_input: null,
    reference_date_ist: '2026-04-12',
    ai_parse_log_id: null,
    transcript: null,
    parse_warnings: [],
    error_message: null,
    created_at_iso: '2026-04-12T10:00:00.000Z',
    updated_at_iso: '2026-04-12T10:00:00.000Z',
    ...overrides,
  };
}

describe('voice-upload', () => {
  it('builds a schema-valid <userId>/<uploadUuid>.m4a path and rejects invalid inputs', () => {
    expect(buildVoiceStoragePath(USER_ID, UPLOAD_UUID_1)).toBe(`${USER_ID}/${UPLOAD_UUID_1}.m4a`);
    expect(() => buildVoiceStoragePath(USER_ID, 'not-a-uuid')).toThrow(VoiceUploadError);
    expect(() => buildVoiceStoragePath(USER_ID, '../escape')).toThrow(VoiceUploadError);
  });

  it('uploads with a fresh decoupled <upload_uuid> (not client_request_id) and persists audio_storage_path in SQLite', async () => {
    const executor = new InMemorySqliteExecutor();
    await initializeStorageSchema(executor);
    const draftsRepo = new PendingDraftsRepository(executor);

    const draft = makeVoiceDraft();
    await draftsRepo.upsertDraft(draft);

    const uploadSpy = vi.fn(async (bucketPath: string) => ({ path: bucketPath }));
    const storagePort: SupabaseVoiceStoragePort = {
      uploadAudioFile: uploadSpy,
    };

    const result = await uploadVoiceDraftAudio({
      draft,
      userId: USER_ID,
      storagePort,
      draftsRepo,
      generateUuid: () => UPLOAD_UUID_1,
      nowIso: () => '2026-04-12T10:01:00.000Z',
    });

    const expectedPath = `${USER_ID}/${UPLOAD_UUID_1}.m4a`;
    expect(result.audioStoragePath).toBe(expectedPath);
    expect(result.uploadUuid).toBe(UPLOAD_UUID_1);
    expect(result.reusedExisting).toBe(false);
    expect(result.audioStoragePath).not.toContain(CLIENT_REQ_ID);

    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy).toHaveBeenCalledWith(
      expectedPath,
      draft.local_audio_uri,
      VOICE_AUDIO_CONTENT_TYPE,
    );

    const stored = await draftsRepo.getDraftById(USER_ID, draft.id);
    expect(stored?.audio_storage_path).toBe(expectedPath);
    expect(stored?.updated_at_iso).toBe('2026-04-12T10:01:00.000Z');
    expect(stored?.local_audio_uri).toBe(draft.local_audio_uri);
  });

  it('reuses already-persisted audio_storage_path without re-uploading', async () => {
    const executor = new InMemorySqliteExecutor();
    await initializeStorageSchema(executor);
    const draftsRepo = new PendingDraftsRepository(executor);

    const persistedPath = `${USER_ID}/${UPLOAD_UUID_1}.m4a`;
    const draft = makeVoiceDraft({ audio_storage_path: persistedPath });
    await draftsRepo.upsertDraft(draft);

    const uploadSpy = vi.fn(async (bucketPath: string) => ({ path: bucketPath }));
    const generateUuid = vi.fn(() => UPLOAD_UUID_2);

    const result = await uploadVoiceDraftAudio({
      draft,
      userId: USER_ID,
      storagePort: { uploadAudioFile: uploadSpy },
      draftsRepo,
      generateUuid,
    });

    expect(result.audioStoragePath).toBe(persistedPath);
    expect(result.uploadUuid).toBeNull();
    expect(result.reusedExisting).toBe(true);
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(generateUuid).not.toHaveBeenCalled();
  });

  it('throws INVALID_INPUT if local_audio_uri is missing when audio_storage_path is null', async () => {
    const executor = new InMemorySqliteExecutor();
    await initializeStorageSchema(executor);
    const draftsRepo = new PendingDraftsRepository(executor);

    const draft = makeVoiceDraft({ local_audio_uri: null, audio_storage_path: null });

    await expect(
      uploadVoiceDraftAudio({
        draft,
        userId: USER_ID,
        storagePort: { uploadAudioFile: vi.fn() },
        draftsRepo,
        generateUuid: () => UPLOAD_UUID_1,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});
