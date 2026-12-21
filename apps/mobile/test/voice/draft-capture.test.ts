import { MAX_TEXT_INPUT_CHARS, getTodayIst } from '@repo/shared';
import { describe, expect, it } from 'vitest';
import {
  DocumentFileStore,
  InMemoryFileSystemPort,
  InMemorySqliteExecutor,
  MobileStorageService,
  type PendingDraftsRepository,
} from '../../src/storage/index.js';
import { MAX_CLIENT_AUDIO_BYTES, VoiceRecordingError } from '../../src/voice/audio-recorder.js';
import {
  InMemoryAudioFileCopierPort,
  VoiceCaptureError,
  captureTextDraft,
  captureVoiceDraft,
  validateTextDraftInput,
} from '../../src/voice/draft-capture.js';

const USER_ID = 'treasurer-101';
const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function createStorageFixture() {
  const executor = new InMemorySqliteExecutor();
  const fs = new InMemoryFileSystemPort('file:///app-sandbox/documents/');
  const fileStore = new DocumentFileStore(fs);
  const storage = new MobileStorageService({ executor, fileStore, fileSystem: fs });
  await storage.initialize();
  const audioCopier = new InMemoryAudioFileCopierPort(fs);
  return { executor, fs, fileStore, storage, audioCopier };
}

describe('MOB-10 offline-first voice & text draft capture', () => {
  it('durably stores .m4a under documentDirectory/pending_drafts/<user_id>/ and writes SQLite pending_drafts row before network', async () => {
    const { executor, fs, fileStore, storage, audioCopier } = await createStorageFixture();
    const tempAudioUri = 'file:///app-sandbox/tmp/raw-note.m4a';
    audioCopier.registerSourceFile(tempAudioUri, 42_500);

    const draft = await captureVoiceDraft({
      userId: USER_ID,
      sourceAudioUri: tempAudioUri,
      sizeBytes: 42_500,
      repository: storage.drafts,
      fileStore,
      audioCopier,
      nowIso: () => '2026-12-21T08:30:00.000Z',
    });

    expect(draft.id).toMatch(UUID_V4_REGEX);
    expect(draft.client_request_id).toMatch(UUID_V4_REGEX);
    expect(draft.id).not.toBe(draft.client_request_id);
    expect(draft.user_id).toBe(USER_ID);
    expect(draft.input_mode).toBe('voice');
    expect(draft.status).toBe('captured_offline');
    expect(draft.audio_storage_path).toBeNull();
    expect(draft.raw_text_input).toBeNull();
    expect(draft.reference_date_ist).toBe(getTodayIst());
    expect(draft.local_audio_uri).toBe(
      `file:///app-sandbox/documents/pending_drafts/${USER_ID}/${draft.id}.m4a`,
    );
    expect(draft.local_audio_uri).not.toContain('cache');

    // Durable file exists in DocumentFileStore and temp file was cleaned up
    expect(await fs.existsAsync(draft.local_audio_uri!)).toBe(true);
    expect(await audioCopier.exists(draft.local_audio_uri!)).toBe(true);
    expect(await audioCopier.exists(tempAudioUri)).toBe(false);

    // SQLite persistence survives simulated Android force-stop / DB reopen
    const reopenedExecutor = InMemorySqliteExecutor.fromSnapshot(executor.exportSnapshot());
    const reopenedStorage = new MobileStorageService({
      executor: reopenedExecutor,
      fileStore,
      fileSystem: fs,
    });
    const persisted = await reopenedStorage.drafts.getDraftById(USER_ID, draft.id);
    expect(persisted).toEqual(draft);
  });

  it('rejects forbidden audio formats (.opus, .ogg, .3gp, .amr) before copying or inserting SQLite row', async () => {
    const { fileStore, storage, audioCopier } = await createStorageFixture();

    for (const ext of ['.opus', '.ogg', '.3gp', '.amr']) {
      await expect(
        captureVoiceDraft({
          userId: USER_ID,
          sourceAudioUri: `file:///app-sandbox/tmp/note${ext}`,
          sizeBytes: 12_000,
          repository: storage.drafts,
          fileStore,
          audioCopier,
        }),
      ).rejects.toThrowError(VoiceRecordingError);
    }

    expect(await storage.drafts.listDraftsByUser(USER_ID)).toEqual([]);
  });

  it('rejects voice recordings > 1 MB without persisting a draft', async () => {
    const { fileStore, storage, audioCopier } = await createStorageFixture();
    const oversizedUri = 'file:///app-sandbox/tmp/too-big.m4a';
    audioCopier.registerSourceFile(oversizedUri, MAX_CLIENT_AUDIO_BYTES + 100);

    await expect(
      captureVoiceDraft({
        userId: USER_ID,
        sourceAudioUri: oversizedUri,
        sizeBytes: MAX_CLIENT_AUDIO_BYTES + 100,
        repository: storage.drafts,
        fileStore,
        audioCopier,
      }),
    ).rejects.toThrowError(VoiceCaptureError);

    expect(await storage.drafts.listDraftsByUser(USER_ID)).toEqual([]);
  });

  it('cleans up copied .m4a file if SQLite upsertDraft fails', async () => {
    const { fs, fileStore, audioCopier } = await createStorageFixture();
    const tempAudioUri = 'file:///app-sandbox/tmp/rollback.m4a';
    audioCopier.registerSourceFile(tempAudioUri, 15_000);

    const failingRepo = {
      upsertDraft: async () => {
        throw new Error('SQLITE_FULL');
      },
    } as unknown as PendingDraftsRepository;

    await expect(
      captureVoiceDraft({
        userId: USER_ID,
        sourceAudioUri: tempAudioUri,
        sizeBytes: 15_000,
        repository: failingRepo,
        fileStore,
        audioCopier,
      }),
    ).rejects.toThrowError(VoiceCaptureError);

    // Ensure no orphaned .m4a remains under pending_drafts/<userId>/
    const remainingFiles = fs
      .listFiles()
      .filter((uri) => uri.includes(`/pending_drafts/${USER_ID}/`));
    expect(remainingFiles).toEqual([]);
  });

  it('validates text input (non-empty and <= 1,000 chars) and persists SQLite pending_drafts row offline', async () => {
    const { storage } = await createStorageFixture();

    expect(() => validateTextDraftInput('')).toThrowError(VoiceCaptureError);
    expect(() => validateTextDraftInput('   \n\t  ')).toThrowError(VoiceCaptureError);
    expect(() => validateTextDraftInput('a'.repeat(MAX_TEXT_INPUT_CHARS + 1))).toThrowError(
      VoiceCaptureError,
    );

    const exactLimit = 'a'.repeat(MAX_TEXT_INPUT_CHARS);
    expect(validateTextDraftInput(`  ${exactLimit}  `)).toBe(exactLimit);

    const draft = await captureTextDraft({
      userId: USER_ID,
      rawTextInput: '  Received ₹2,500 cash maintenance from Flat 101 for December  ',
      repository: storage.drafts,
      referenceDateIst: '2026-12-21',
      nowIso: () => '2026-12-21T08:35:00.000Z',
    });

    expect(draft.id).toMatch(UUID_V4_REGEX);
    expect(draft.client_request_id).toMatch(UUID_V4_REGEX);
    expect(draft.input_mode).toBe('text');
    expect(draft.status).toBe('captured_offline');
    expect(draft.local_audio_uri).toBeNull();
    expect(draft.audio_storage_path).toBeNull();
    expect(draft.raw_text_input).toBe(
      'Received ₹2,500 cash maintenance from Flat 101 for December',
    );
    expect(draft.reference_date_ist).toBe('2026-12-21');

    const stored = await storage.drafts.getDraftById(USER_ID, draft.id);
    expect(stored).toEqual(draft);
  });
});
