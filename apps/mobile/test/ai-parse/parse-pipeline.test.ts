import {
  STORAGE_OBJECT_NOT_FOUND,
  type ParseEntryResponseDto,
} from '@repo/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PARSE_ENTRY_TIMEOUT_MS,
  type FetchPort,
  type FetchResponseLike,
} from '../../src/ai-parse/parse-entry-client.js';
import {
  ESCAPE_HATCH_DELAY_MS,
  runParseDraftPipeline,
  type ParseProgressUpdate,
} from '../../src/ai-parse/parse-pipeline.js';
import type { SupabaseVoiceStoragePort } from '../../src/ai-parse/voice-upload.js';
import type { PendingDraftRecord } from '../../src/contracts/index.js';
import {
  InMemorySqliteExecutor,
  PendingDraftsRepository,
  initializeStorageSchema,
} from '../../src/storage/index.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const INITIAL_CLIENT_REQ_ID = '22222222-2222-4222-8222-222222222222';
const RETRY_CLIENT_REQ_ID = '33333333-3333-4333-8333-333333333333';
const UPLOAD_UUID_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UPLOAD_UUID_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ENTRY_ID_0 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ENTRY_REQ_0 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ENTRY_ID_1 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const ENTRY_REQ_1 = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const PARSE_LOG_ID = '99999999-9999-4999-8999-999999999999';

function makeVoiceDraft(overrides: Partial<PendingDraftRecord> = {}): PendingDraftRecord {
  return {
    id: 'draft-1',
    user_id: USER_ID,
    client_request_id: INITIAL_CLIENT_REQ_ID,
    input_mode: 'voice',
    status: 'captured_offline',
    local_audio_uri: `file:///app-sandbox/documents/pending_drafts/${USER_ID}/draft-1.m4a`,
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

function makeParseResponse(
  overrides: Partial<ParseEntryResponseDto> = {},
): ParseEntryResponseDto {
  return {
    ai_parse_log_id: PARSE_LOG_ID,
    transcript: 'Flat 101 paid 3500 cash and paid plumber 600 UPI',
    parse_warnings: ['Verify plumber category'],
    entries: [
      {
        entry_index: 0,
        type: 'credit',
        transfer_direction: null,
        amount_inr: '3500',
        payment_mode: 'cash',
        category_slug: 'monthly_maintenance',
        description: 'Flat 101 maintenance',
        transaction_date: '2026-04-12',
        flat_number: '101',
        maintenance_months: ['2026-04'],
        confidence: 0.95,
        ambiguity_notes: null,
      },
      {
        entry_index: 1,
        type: 'debit',
        transfer_direction: null,
        amount_inr: '600',
        payment_mode: 'upi_bank',
        category_slug: 'plumbing',
        description: 'Plumber repair',
        transaction_date: '2026-04-12',
        flat_number: null,
        maintenance_months: [],
        confidence: 0.88,
        ambiguity_notes: null,
      },
    ],
    confirmed_entry_indices: [],
    skipped_entry_indices: [],
    ...overrides,
  };
}

function makeMockResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): FetchResponseLike {
  const lowered = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => lowered[name.toLowerCase()] ?? null,
    },
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

async function createRepo(): Promise<PendingDraftsRepository> {
  const executor = new InMemorySqliteExecutor();
  await initializeStorageSchema(executor);
  return new PendingDraftsRepository(executor);
}

function makeUuidSequence(uuids: string[]): () => string {
  const queue = [...uuids];
  return () => {
    const next = queue.shift();
    if (!next) {
      throw new Error('Exhausted UUID test sequence');
    }
    return next;
  };
}

describe('parse-pipeline', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs uploading -> parsing -> preparing for a fresh voice draft and persists entries in SQLite', async () => {
    const repo = await createRepo();
    const draft = makeVoiceDraft();
    await repo.upsertDraft(draft);

    const progressEvents: ParseProgressUpdate[] = [];
    const uploadSpy = vi.fn(async (bucketPath: string) => ({ path: bucketPath }));
    const storagePort: SupabaseVoiceStoragePort = { uploadAudioFile: uploadSpy };
    const fetchPort = vi.fn<FetchPort>(async () => makeMockResponse(200, makeParseResponse()));

    const result = await runParseDraftPipeline({
      draft,
      userId: USER_ID,
      apiBaseUrl: 'https://api.example.com',
      accessToken: 'jwt-123',
      storagePort,
      draftsRepo: repo,
      entriesRepo: repo,
      fetchPort,
      generateUuid: makeUuidSequence([
        UPLOAD_UUID_1,
        ENTRY_ID_0,
        ENTRY_REQ_0,
        ENTRY_ID_1,
        ENTRY_REQ_1,
      ]),
      onProgress: (u) => progressEvents.push(u),
      nowIso: () => '2026-04-12T10:05:00.000Z',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }

    expect(result.retriedAfterStaleAudio).toBe(false);
    expect(progressEvents).toEqual([
      { step: 'uploading', label: 'Uploading audio...' },
      { step: 'parsing', label: 'Understanding note...' },
      { step: 'preparing', label: 'Preparing preview...' },
    ]);
    expect(result.draft.status).toBe('parsed_ready');
    expect(result.draft.audio_storage_path).toBe(`${USER_ID}/${UPLOAD_UUID_1}.m4a`);
    expect(result.draft.ai_parse_log_id).toBe(PARSE_LOG_ID);
    expect(result.draft.parse_warnings).toEqual(['Verify plumber category']);
    expect(result.entries).toHaveLength(2);
    expect(result.entries[0]?.client_request_id).toBe(ENTRY_REQ_0);
    expect(result.entries[1]?.client_request_id).toBe(ENTRY_REQ_1);
    expect(result.entries.every((e) => e.status === 'pending')).toBe(true);
  });

  it('performs EXACTLY ONE transparent self-heal on HTTP 422 STORAGE_OBJECT_NOT_FOUND and succeeds', async () => {
    const repo = await createRepo();
    const stalePath = `${USER_ID}/${UPLOAD_UUID_1}.m4a`;
    const freshPath = `${USER_ID}/${UPLOAD_UUID_2}.m4a`;
    const draft = makeVoiceDraft({ audio_storage_path: stalePath });
    await repo.upsertDraft(draft);

    const uploadSpy = vi.fn(async (bucketPath: string) => ({ path: bucketPath }));
    const fetchPort = vi.fn<FetchPort>(async (_url, init) => {
      const body = JSON.parse(init.body) as { audio_storage_path: string };
      if (body.audio_storage_path === stalePath) {
        return makeMockResponse(422, {
          error: { code: STORAGE_OBJECT_NOT_FOUND, message: 'Purged by orphan sweep' },
        });
      }
      return makeMockResponse(200, makeParseResponse());
    });

    const result = await runParseDraftPipeline({
      draft,
      userId: USER_ID,
      apiBaseUrl: 'https://api.example.com',
      accessToken: 'jwt-123',
      storagePort: { uploadAudioFile: uploadSpy },
      draftsRepo: repo,
      entriesRepo: repo,
      fetchPort,
      generateUuid: makeUuidSequence([
        UPLOAD_UUID_2,
        ENTRY_ID_0,
        ENTRY_REQ_0,
        ENTRY_ID_1,
        ENTRY_REQ_1,
      ]),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }

    expect(result.retriedAfterStaleAudio).toBe(true);
    expect(result.draft.audio_storage_path).toBe(freshPath);
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(fetchPort).toHaveBeenCalledTimes(2);
  });

  it('NEVER loops when the single self-heal retry also returns 422 STORAGE_OBJECT_NOT_FOUND and marks parse_failed', async () => {
    const repo = await createRepo();
    const stalePath = `${USER_ID}/${UPLOAD_UUID_1}.m4a`;
    const draft = makeVoiceDraft({ audio_storage_path: stalePath });
    await repo.upsertDraft(draft);

    const uploadSpy = vi.fn(async (bucketPath: string) => ({ path: bucketPath }));
    const fetchPort = vi.fn<FetchPort>(async () =>
      makeMockResponse(422, {
        error: { code: STORAGE_OBJECT_NOT_FOUND, message: 'Still missing in storage' },
      }),
    );

    const result = await runParseDraftPipeline({
      draft,
      userId: USER_ID,
      apiBaseUrl: 'https://api.example.com',
      accessToken: 'jwt-123',
      storagePort: { uploadAudioFile: uploadSpy },
      draftsRepo: repo,
      entriesRepo: repo,
      fetchPort,
      generateUuid: makeUuidSequence([UPLOAD_UUID_2]),
    });

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }

    expect(result.errorCode).toBe('STORAGE_OBJECT_NOT_FOUND');
    expect(result.retriedAfterStaleAudio).toBe(true);
    expect(result.draft.status).toBe('parse_failed');
    expect(result.draft.local_audio_uri).toBe(draft.local_audio_uri);
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(fetchPort).toHaveBeenCalledTimes(2);

    const stored = await repo.getDraftById(USER_ID, draft.id);
    expect(stored?.status).toBe('parse_failed');
    expect(stored?.local_audio_uri).toBe(draft.local_audio_uri);
  });

  it('mints a fresh client_request_id on retry after parse_failed while REUSING persisted audio_storage_path', async () => {
    const repo = await createRepo();
    const persistedPath = `${USER_ID}/${UPLOAD_UUID_1}.m4a`;
    const failedDraft = makeVoiceDraft({
      status: 'parse_failed',
      client_request_id: INITIAL_CLIENT_REQ_ID,
      audio_storage_path: persistedPath,
      error_message: 'Previous parse failed',
    });
    await repo.upsertDraft(failedDraft);

    const uploadSpy = vi.fn(async (bucketPath: string) => ({ path: bucketPath }));
    const fetchPort = vi.fn<FetchPort>(async () => makeMockResponse(200, makeParseResponse()));

    const result = await runParseDraftPipeline({
      draft: failedDraft,
      userId: USER_ID,
      apiBaseUrl: 'https://api.example.com',
      accessToken: 'jwt-123',
      storagePort: { uploadAudioFile: uploadSpy },
      draftsRepo: repo,
      entriesRepo: repo,
      fetchPort,
      generateUuid: makeUuidSequence([
        RETRY_CLIENT_REQ_ID,
        ENTRY_ID_0,
        ENTRY_REQ_0,
        ENTRY_ID_1,
        ENTRY_REQ_1,
      ]),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }

    expect(uploadSpy).not.toHaveBeenCalled();
    expect(result.draft.client_request_id).toBe(RETRY_CLIENT_REQ_ID);
    expect(result.draft.audio_storage_path).toBe(persistedPath);

    const [, init] = fetchPort.mock.calls[0]!;
    const sentBody = JSON.parse(init.body) as {
      client_request_id: string;
      audio_storage_path: string;
    };
    expect(sentBody.client_request_id).toBe(RETRY_CLIENT_REQ_ID);
    expect(sentBody.audio_storage_path).toBe(persistedPath);
  });

  it('idempotently syncs confirmed_entry_indices & skipped_entry_indices while preserving existing entry client_request_id', async () => {
    const repo = await createRepo();
    const persistedPath = `${USER_ID}/${UPLOAD_UUID_1}.m4a`;
    const draft = makeVoiceDraft({ audio_storage_path: persistedPath });
    await repo.upsertDraft(draft);

    const initialResponse = makeParseResponse();
    await repo.upsertDraftEntries(USER_ID, draft.id, [
      {
        id: ENTRY_ID_0,
        draft_id: draft.id,
        user_id: USER_ID,
        entry_index: 0,
        client_request_id: ENTRY_REQ_0,
        status: 'pending',
        parsed_entry: initialResponse.entries[0]!,
        edited_payload: { note: 'kept' },
        transaction_id: null,
        error_message: null,
        created_at_iso: '2026-04-12T10:00:00.000Z',
        updated_at_iso: '2026-04-12T10:00:00.000Z',
      },
      {
        id: ENTRY_ID_1,
        draft_id: draft.id,
        user_id: USER_ID,
        entry_index: 1,
        client_request_id: ENTRY_REQ_1,
        status: 'pending',
        parsed_entry: initialResponse.entries[1]!,
        edited_payload: null,
        transaction_id: null,
        error_message: null,
        created_at_iso: '2026-04-12T10:00:00.000Z',
        updated_at_iso: '2026-04-12T10:00:00.000Z',
      },
    ]);

    const replayResponse = makeParseResponse({
      confirmed_entry_indices: [0],
      skipped_entry_indices: [1],
    });
    const fetchPort = vi.fn<FetchPort>(async () => makeMockResponse(200, replayResponse));
    const generateUuid = vi.fn(() => {
      throw new Error('Should not generate new UUIDs for existing entries');
    });

    const result = await runParseDraftPipeline({
      draft,
      userId: USER_ID,
      apiBaseUrl: 'https://api.example.com',
      accessToken: 'jwt-123',
      storagePort: { uploadAudioFile: vi.fn() },
      draftsRepo: repo,
      entriesRepo: repo,
      fetchPort,
      generateUuid,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }

    expect(generateUuid).not.toHaveBeenCalled();
    expect(result.entries[0]?.id).toBe(ENTRY_ID_0);
    expect(result.entries[0]?.client_request_id).toBe(ENTRY_REQ_0);
    expect(result.entries[0]?.status).toBe('confirmed');
    expect(result.entries[0]?.edited_payload).toEqual({ note: 'kept' });
    expect(result.entries[1]?.id).toBe(ENTRY_ID_1);
    expect(result.entries[1]?.client_request_id).toBe(ENTRY_REQ_1);
    expect(result.entries[1]?.status).toBe('skipped');
  });

  it('fires onEscapeHatchAvailable at 8s and preserves local_audio_uri when 20s timeout triggers', async () => {
    vi.useFakeTimers();
    const repo = await createRepo();
    const persistedPath = `${USER_ID}/${UPLOAD_UUID_1}.m4a`;
    const draft = makeVoiceDraft({ audio_storage_path: persistedPath });
    await repo.upsertDraft(draft);

    const onEscapeHatchAvailable = vi.fn();
    const fetchPort = vi.fn<FetchPort>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const abortErr = new Error('Aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          });
        }),
    );

    const promise = runParseDraftPipeline({
      draft,
      userId: USER_ID,
      apiBaseUrl: 'https://api.example.com',
      accessToken: 'jwt-123',
      storagePort: { uploadAudioFile: vi.fn() },
      draftsRepo: repo,
      entriesRepo: repo,
      fetchPort,
      onEscapeHatchAvailable,
    });

    await vi.advanceTimersByTimeAsync(ESCAPE_HATCH_DELAY_MS - 1);
    expect(onEscapeHatchAvailable).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(onEscapeHatchAvailable).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(PARSE_ENTRY_TIMEOUT_MS - ESCAPE_HATCH_DELAY_MS);
    const result = await promise;

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }

    expect(result.errorCode).toBe('TIMEOUT');
    expect(result.draft.status).toBe('parse_failed');
    expect(result.draft.local_audio_uri).toBe(draft.local_audio_uri);

    const stored = await repo.getDraftById(USER_ID, draft.id);
    expect(stored?.local_audio_uri).toBe(draft.local_audio_uri);
    expect(stored?.status).toBe('parse_failed');
  });

  it('surfaces RATE_LIMITED and Retry-After seconds while marking draft parse_failed', async () => {
    const repo = await createRepo();
    const textDraft: PendingDraftRecord = {
      ...makeVoiceDraft(),
      input_mode: 'text',
      local_audio_uri: null,
      audio_storage_path: null,
      raw_text_input: 'Paid watchman 8000 cash',
    };
    await repo.upsertDraft(textDraft);

    const fetchPort = vi.fn<FetchPort>(async () =>
      makeMockResponse(429, { error: { message: 'Rate limit exceeded' } }, { 'Retry-After': '30' }),
    );

    const result = await runParseDraftPipeline({
      draft: textDraft,
      userId: USER_ID,
      apiBaseUrl: 'https://api.example.com',
      accessToken: 'jwt-123',
      storagePort: { uploadAudioFile: vi.fn() },
      draftsRepo: repo,
      entriesRepo: repo,
      fetchPort,
    });

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }

    expect(result.errorCode).toBe('RATE_LIMITED');
    expect(result.retryAfterSeconds).toBe(30);
    expect(result.draft.status).toBe('parse_failed');
  });
});
