import {
  addDaysIsoDate,
  getIstWeekday,
  getTodayIst,
  MAX_VOICE_BYTES,
  type ParsedEntryDto,
  ParseEntryResponseSchema,
  STORAGE_OBJECT_NOT_FOUND,
  SYSTEM_CATEGORY_SLUGS,
} from '@repo/shared';
import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type GeminiParseContext,
  GeminiParseError,
  type GeminiParseSuccessResult,
} from '@/lib/ai/gemini-parser-types';
import { orchestrateParseEntry } from '@/lib/ai/parse-entry-orchestrator';
import type * as ApiAuthModule from '@/lib/api-auth';

const {
  mockRequireApiRole,
  mockParseWithGeminiFlash,
  mockCreateAiParseLogViaServiceRole,
} = vi.hoisted(() => ({
  mockRequireApiRole: vi.fn(),
  mockParseWithGeminiFlash: vi.fn(),
  mockCreateAiParseLogViaServiceRole: vi.fn(),
}));

vi.mock('@/lib/api-auth', async () => {
  const actual = await vi.importActual<typeof ApiAuthModule>('@/lib/api-auth');
  return {
    ...actual,
    requireApiRole: mockRequireApiRole,
  };
});

vi.mock('@/lib/ai/gemini-parser', () => ({
  parseWithGeminiFlash: mockParseWithGeminiFlash,
}));

vi.mock('@/lib/supabase/service-role', () => ({
  createAiParseLogViaServiceRole: mockCreateAiParseLogViaServiceRole,
}));

import { dynamic, maxDuration, POST } from '@/app/api/parse-entry/route';
import { jsonNoStore } from '@/lib/api-auth';

const TREASURER_ID = '11111111-1111-1111-1111-111111111111';
const OTHER_USER_ID = '99999999-9999-9999-9999-999999999999';
const CLIENT_REQ_ID_1 = '22222222-2222-2222-2222-222222222222';
const CLIENT_REQ_ID_2 = '33333333-3333-3333-3333-333333333333';
const PARSE_LOG_ID_1 = '44444444-4444-4444-4444-444444444444';
const PARSE_LOG_ID_2 = '55555555-5555-5555-5555-555555555555';
const AUDIO_UUID = '66666666-6666-6666-6666-666666666666';

const VALID_VOICE_PATH = `${TREASURER_ID}/${AUDIO_UUID}.m4a`;
const FOREIGN_VOICE_PATH = `${OTHER_USER_ID}/${AUDIO_UUID}.m4a`;

const TODAY_IST = getTodayIst();
const TOMORROW_IST = addDaysIsoDate(TODAY_IST, 1);
const TWO_DAYS_AHEAD_IST = addDaysIsoDate(TODAY_IST, 2);
const OPENING_BALANCE_DATE = '2026-01-01';
const BEFORE_OPENING_DATE = '2025-12-31';

const SAMPLE_PARSED_ENTRIES: ParsedEntryDto[] = [
  {
    entry_index: 0,
    type: 'credit',
    transfer_direction: null,
    amount_inr: '3500.00',
    payment_mode: 'upi_bank',
    category_slug: 'monthly_maintenance',
    description: 'Flat 101 maintenance',
    transaction_date: TODAY_IST,
    flat_number: '101',
    maintenance_months: [TODAY_IST.slice(0, 7)],
    confidence: 0.94,
    ambiguity_notes: null,
  },
];

const SAMPLE_GEMINI_RESULT: GeminiParseSuccessResult = {
  transcript: 'Flat 101 paid 3500 by UPI for maintenance',
  parse_warnings: [],
  entries: SAMPLE_PARSED_ENTRIES,
  raw_ai_response: { candidates: [{ index: 0 }] },
  model_name: 'gemini-2.5-flash',
  latency_ms: 420,
};

function makeValidMp4Blob(extraBytes = 16): Blob {
  const buf = new Uint8Array(12 + extraBytes);
  buf[0] = 0x00;
  buf[1] = 0x00;
  buf[2] = 0x00;
  buf[3] = 0x18;
  // ASCII 'ftyp' at offset 4..7
  buf[4] = 0x66;
  buf[5] = 0x74;
  buf[6] = 0x79;
  buf[7] = 0x70;
  // 'M4A ' brand
  buf[8] = 0x4d;
  buf[9] = 0x34;
  buf[10] = 0x41;
  buf[11] = 0x20;
  return new Blob([buf], { type: 'audio/mp4' });
}

interface MockSupabaseConfig {
  openingBalanceDate?: string;
  existingLog?: {
    id: string;
    status: 'parsed' | 'failed' | 'partially_confirmed' | 'confirmed' | 'discarded';
    transcript: string | null;
    raw_ai_response: unknown;
    skipped_entry_indices: number[];
  } | null;
  confirmedRows?: Array<{ ai_parse_entry_index: number | null }>;
  minuteCount?: number;
  dayCount?: number;
  flats?: Array<{ flat_number: string }>;
  categories?: Array<{ slug: string; kind: 'credit' | 'debit' }>;
  storageDownload?: { data: Blob | null; error: unknown };
}

function createMockSupabase(config: MockSupabaseConfig = {}) {
  const selectedByTable: Record<string, string[]> = {};
  const categoryNeqCalls: Array<[string, unknown]> = [];
  const categoryEqCalls: Array<[string, unknown]> = [];
  const rateLimitQueries: Array<{
    eq: Array<[string, unknown]>;
    gte: Array<[string, unknown]>;
    lt: Array<[string, unknown]>;
  }> = [];
  let rateLimitQueryCount = 0;

  const storageDownloadSpy = vi.fn().mockResolvedValue(
    config.storageDownload ?? {
      data: makeValidMp4Blob(),
      error: null,
    },
  );
  const storageFromSpy = vi.fn().mockReturnValue({
    download: storageDownloadSpy,
  });

  const from = vi.fn((table: string) => {
    if (table === 'app_settings') {
      return {
        select: (cols: string) => {
          (selectedByTable[table] ??= []).push(cols);
          return {
            limit: () => ({
              maybeSingle: vi.fn().mockResolvedValue({
                data: { opening_balance_date: config.openingBalanceDate ?? OPENING_BALANCE_DATE },
                error: null,
              }),
            }),
          };
        },
      };
    }

    if (table === 'ai_parse_logs') {
      return {
        select: (cols: string, opts?: { count?: string; head?: boolean }) => {
          (selectedByTable[table] ??= []).push(cols);
          if (opts?.head) {
            rateLimitQueryCount += 1;
            const queryRecord = {
              eq: [] as Array<[string, unknown]>,
              gte: [] as Array<[string, unknown]>,
              lt: [] as Array<[string, unknown]>,
            };
            rateLimitQueries.push(queryRecord);
            let isDayQuery = false;
            const chain = {
              eq: (col: string, val: unknown) => {
                queryRecord.eq.push([col, val]);
                return chain;
              },
              gte: (col: string, val: unknown) => {
                queryRecord.gte.push([col, val]);
                return chain;
              },
              lt: (col: string, val: unknown) => {
                queryRecord.lt.push([col, val]);
                isDayQuery = true;
                return chain;
              },
              then: (
                resolve: (val: { count: number; error: null }) => unknown,
                reject?: (reason: unknown) => unknown,
              ) =>
                Promise.resolve({
                  count: isDayQuery ? (config.dayCount ?? 0) : (config.minuteCount ?? 0),
                  error: null,
                }).then(resolve, reject),
            };
            return chain;
          }

          return {
            eq: () => ({
              eq: () => ({
                maybeSingle: vi.fn().mockResolvedValue({
                  data: config.existingLog ?? null,
                  error: null,
                }),
              }),
            }),
          };
        },
      };
    }

    if (table === 'transactions') {
      return {
        select: (cols: string) => {
          (selectedByTable[table] ??= []).push(cols);
          return {
            eq: () => ({
              is: () => ({
                returns: vi.fn().mockResolvedValue({
                  data: config.confirmedRows ?? [],
                  error: null,
                }),
              }),
            }),
          };
        },
      };
    }

    if (table === 'flats') {
      return {
        select: (cols: string) => {
          (selectedByTable[table] ??= []).push(cols);
          return {
            order: () => ({
              returns: vi.fn().mockResolvedValue({
                data: config.flats ?? [{ flat_number: '101' }, { flat_number: '102' }],
                error: null,
              }),
            }),
          };
        },
      };
    }

    if (table === 'categories') {
      return {
        select: (cols: string) => {
          (selectedByTable[table] ??= []).push(cols);
          return {
            eq: (col: string, val: unknown) => {
              categoryEqCalls.push([col, val]);
              return {
                neq: (neqCol: string, neqVal: unknown) => {
                  categoryNeqCalls.push([neqCol, neqVal]);
                  return {
                    order: () => ({
                      returns: vi.fn().mockResolvedValue({
                        data: config.categories ?? [
                          { slug: 'monthly_maintenance', kind: 'credit' },
                          { slug: 'electricity_bill', kind: 'debit' },
                        ],
                        error: null,
                      }),
                    }),
                  };
                },
              };
            },
          };
        },
      };
    }

    throw new Error(`Unexpected table queried in test: ${table}`);
  });

  return {
    supabase: {
      from,
      storage: { from: storageFromSpy },
    },
    selectedByTable,
    categoryEqCalls,
    categoryNeqCalls,
    storageFromSpy,
    storageDownloadSpy,
    rateLimitQueries,
    getRateLimitQueryCount: () => rateLimitQueryCount,
  };
}

function mockAuthenticatedTreasurer(
  supabase: ReturnType<typeof createMockSupabase>['supabase'],
  role: 'treasurer' | 'admin' = 'treasurer',
) {
  mockRequireApiRole.mockResolvedValue({
    ok: true as const,
    authMethod: 'bearer' as const,
    authUser: { id: TREASURER_ID },
    user: {
      id: TREASURER_ID,
      email: 'treasurer@example.com',
      full_name: 'Treasurer User',
      role,
      flat_id: null,
      revoked_at: null,
    },
    supabase,
  });
}

function makeRequest(body: unknown): Request {
  return new Request('http://127.0.0.1:3000/api/parse-entry', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('POST /api/parse-entry route and orchestrator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('exports force-dynamic and maxDuration = 20', () => {
    expect(dynamic).toBe('force-dynamic');
    expect(maxDuration).toBe(20);
  });

  it('returns 401 when unauthenticated and 403 for member role without calling Gemini', async () => {
    mockRequireApiRole.mockResolvedValueOnce({
      ok: false,
      response: jsonNoStore({ error: 'Unauthorized' }, { status: 401 }),
    });

    const unauthRes = await POST(
      makeRequest({
        client_request_id: CLIENT_REQ_ID_1,
        input_mode: 'text',
        raw_text_input: 'Flat 101 paid 3500',
        reference_date_ist: TODAY_IST,
      }),
    );
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get('cache-control')).toBe('no-store, private');
    expect(mockRequireApiRole).toHaveBeenCalledWith(expect.any(Request), ['treasurer', 'admin']);

    mockRequireApiRole.mockResolvedValueOnce({
      ok: false,
      response: jsonNoStore({ error: 'Forbidden' }, { status: 403 }),
    });

    const memberRes = await POST(
      makeRequest({
        client_request_id: CLIENT_REQ_ID_1,
        input_mode: 'text',
        raw_text_input: 'Flat 101 paid 3500',
        reference_date_ist: TODAY_IST,
      }),
    );
    expect(memberRes.status).toBe(403);
    expect(memberRes.headers.get('cache-control')).toBe('no-store, private');
    expect(mockParseWithGeminiFlash).not.toHaveBeenCalled();
  });

  it('returns 400 on malformed JSON or invalid Zod payload', async () => {
    const mock = createMockSupabase();
    mockAuthenticatedTreasurer(mock.supabase);

    const badJson = await POST(makeRequest('{not-valid-json'));
    expect(badJson.status).toBe(400);
    expect(badJson.headers.get('cache-control')).toBe('no-store, private');

    const missingText = await POST(
      makeRequest({
        client_request_id: CLIENT_REQ_ID_1,
        input_mode: 'text',
        reference_date_ist: TODAY_IST,
      }),
    );
    expect(missingText.status).toBe(400);

    const missingAudio = await POST(
      makeRequest({
        client_request_id: CLIENT_REQ_ID_1,
        input_mode: 'voice',
        reference_date_ist: TODAY_IST,
      }),
    );
    expect(missingAudio.status).toBe(400);
    expect(mockParseWithGeminiFlash).not.toHaveBeenCalled();
  });

  it('returns 400 when reference_date_ist < opening_balance_date or > today_ist + 1d', async () => {
    const mock = createMockSupabase({ openingBalanceDate: OPENING_BALANCE_DATE });
    mockAuthenticatedTreasurer(mock.supabase);

    const tooEarly = await POST(
      makeRequest({
        client_request_id: CLIENT_REQ_ID_1,
        input_mode: 'text',
        raw_text_input: 'Paid electricity bill 1200 cash',
        reference_date_ist: BEFORE_OPENING_DATE,
      }),
    );
    expect(tooEarly.status).toBe(400);
    expect(tooEarly.headers.get('cache-control')).toBe('no-store, private');

    const tooFarFuture = await POST(
      makeRequest({
        client_request_id: CLIENT_REQ_ID_1,
        input_mode: 'text',
        raw_text_input: 'Paid electricity bill 1200 cash',
        reference_date_ist: TWO_DAYS_AHEAD_IST,
      }),
    );
    expect(tooFarFuture.status).toBe(400);
    expect(mockParseWithGeminiFlash).not.toHaveBeenCalled();
  });

  it('accepts reference_date_ist === today_ist + 1d and clamps it to today_ist in GeminiParseContext', async () => {
    const mock = createMockSupabase();
    mockAuthenticatedTreasurer(mock.supabase);
    mockParseWithGeminiFlash.mockResolvedValue(SAMPLE_GEMINI_RESULT);
    mockCreateAiParseLogViaServiceRole.mockResolvedValue({ id: PARSE_LOG_ID_1 });

    const res = await POST(
      makeRequest({
        client_request_id: CLIENT_REQ_ID_1,
        input_mode: 'text',
        raw_text_input: 'Flat 101 paid 3500 UPI maintenance',
        reference_date_ist: TOMORROW_IST,
      }),
    );

    expect(res.status).toBe(200);
    expect(mockParseWithGeminiFlash).toHaveBeenCalledTimes(1);
    const ctx = mockParseWithGeminiFlash.mock.calls[0]?.[0] as GeminiParseContext;
    expect(ctx.referenceDateIst).toBe(TODAY_IST);
    expect(ctx.todayIst).toBe(TODAY_IST);
    expect(ctx.referenceWeekdayIst).toBe(getIstWeekday(TODAY_IST));
  });

  it('replays existing parsed/partially_confirmed log without calling Gemini or rate-limit checks and returns confirmed/skipped indices', async () => {
    const mock = createMockSupabase({
      existingLog: {
        id: PARSE_LOG_ID_1,
        status: 'partially_confirmed',
        transcript: 'Flat 101 and 102 paid 3500 each',
        raw_ai_response: {
          entries: [
            SAMPLE_PARSED_ENTRIES[0],
            { ...SAMPLE_PARSED_ENTRIES[0], entry_index: 1, flat_number: '102' },
            { ...SAMPLE_PARSED_ENTRIES[0], entry_index: 2, flat_number: '103' },
          ],
          parse_warnings: ['Low confidence on entry 2'],
        },
        skipped_entry_indices: [2, 2],
      },
      confirmedRows: [{ ai_parse_entry_index: 1 }, { ai_parse_entry_index: 0 }],
      minuteCount: 99, // Must be bypassed because idempotency runs BEFORE rate limiting
    });
    mockAuthenticatedTreasurer(mock.supabase);

    const res = await POST(
      makeRequest({
        client_request_id: CLIENT_REQ_ID_1,
        input_mode: 'voice',
        audio_storage_path: VALID_VOICE_PATH,
        reference_date_ist: TODAY_IST,
      }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store, private');
    const json = await res.json();
    expect(ParseEntryResponseSchema.safeParse(json).success).toBe(true);
    expect(json).toMatchObject({
      ai_parse_log_id: PARSE_LOG_ID_1,
      transcript: 'Flat 101 and 102 paid 3500 each',
      parse_warnings: ['Low confidence on entry 2'],
      confirmed_entry_indices: [0, 1],
      skipped_entry_indices: [2],
    });
    expect(mock.getRateLimitQueryCount()).toBe(0);
    expect(mock.storageDownloadSpy).not.toHaveBeenCalled();
    expect(mockParseWithGeminiFlash).not.toHaveBeenCalled();
    expect(mockCreateAiParseLogViaServiceRole).not.toHaveBeenCalled();
  });

  it('returns 409 PARSE_LOG_TERMINAL on replay of failed/discarded log and allows clean retry with a fresh client_request_id reusing audio_storage_path', async () => {
    const failedMock = createMockSupabase({
      existingLog: {
        id: PARSE_LOG_ID_1,
        status: 'failed',
        transcript: null,
        raw_ai_response: null,
        skipped_entry_indices: [],
      },
    });
    mockAuthenticatedTreasurer(failedMock.supabase);

    const replayFailedRes = await POST(
      makeRequest({
        client_request_id: CLIENT_REQ_ID_1,
        input_mode: 'voice',
        audio_storage_path: VALID_VOICE_PATH,
        reference_date_ist: TODAY_IST,
      }),
    );
    expect(replayFailedRes.status).toBe(409);
    expect(await replayFailedRes.json()).toMatchObject({ code: 'PARSE_LOG_TERMINAL' });
    expect(mockParseWithGeminiFlash).not.toHaveBeenCalled();

    const discardedMock = createMockSupabase({
      existingLog: {
        id: PARSE_LOG_ID_1,
        status: 'discarded',
        transcript: 'Flat 101 paid 3500',
        raw_ai_response: { entries: SAMPLE_PARSED_ENTRIES, parse_warnings: [] },
        skipped_entry_indices: [],
      },
    });
    mockAuthenticatedTreasurer(discardedMock.supabase);

    const replayDiscardedRes = await POST(
      makeRequest({
        client_request_id: CLIENT_REQ_ID_1,
        input_mode: 'voice',
        audio_storage_path: VALID_VOICE_PATH,
        reference_date_ist: TODAY_IST,
      }),
    );
    expect(replayDiscardedRes.status).toBe(409);
    expect(await replayDiscardedRes.json()).toMatchObject({ code: 'PARSE_LOG_TERMINAL' });
    expect(mockParseWithGeminiFlash).not.toHaveBeenCalled();

    // Retry with a fresh client_request_id reusing the exact same uploaded audio_storage_path
    const retryMock = createMockSupabase({ existingLog: null });
    mockAuthenticatedTreasurer(retryMock.supabase);
    mockParseWithGeminiFlash.mockResolvedValue(SAMPLE_GEMINI_RESULT);
    mockCreateAiParseLogViaServiceRole.mockResolvedValue({ id: PARSE_LOG_ID_2 });

    const retryRes = await POST(
      makeRequest({
        client_request_id: CLIENT_REQ_ID_2,
        input_mode: 'voice',
        audio_storage_path: VALID_VOICE_PATH,
        reference_date_ist: TODAY_IST,
      }),
    );

    expect(retryRes.status).toBe(200);
    expect(mockCreateAiParseLogViaServiceRole).toHaveBeenCalledWith(
      expect.objectContaining({
        p_client_request_id: CLIENT_REQ_ID_2,
        p_audio_storage_path: VALID_VOICE_PATH,
        p_status: 'parsed',
      }),
    );
  });

  it('returns 429 RATE_LIMIT_MINUTE with Retry-After: 60 when >= 10 logs exist in rolling 60s', async () => {
    const mock = createMockSupabase({ minuteCount: 10, dayCount: 10 });
    mockAuthenticatedTreasurer(mock.supabase);

    const res = await POST(
      makeRequest({
        client_request_id: CLIENT_REQ_ID_1,
        input_mode: 'text',
        raw_text_input: 'Flat 101 paid 3500',
        reference_date_ist: TODAY_IST,
      }),
    );

    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    expect(res.headers.get('cache-control')).toBe('no-store, private');
    expect(await res.json()).toMatchObject({ code: 'RATE_LIMIT_MINUTE' });
    expect(mock.rateLimitQueries).toHaveLength(1);
    expect(mock.rateLimitQueries[0]?.eq).toEqual([['created_by', TREASURER_ID]]);
    expect(mock.rateLimitQueries[0]?.gte).toEqual([['created_at', expect.any(String)]]);
    expect(mock.rateLimitQueries[0]?.lt).toEqual([]);
    expect(mockParseWithGeminiFlash).not.toHaveBeenCalled();
  });

  it('returns 429 RATE_LIMIT_DAY when >= 100 logs exist in current IST day and verifies IST UTC bounds', async () => {
    const mock = createMockSupabase({ minuteCount: 2, dayCount: 100 });
    mockAuthenticatedTreasurer(mock.supabase);

    const res = await POST(
      makeRequest({
        client_request_id: CLIENT_REQ_ID_1,
        input_mode: 'text',
        raw_text_input: 'Flat 101 paid 3500',
        reference_date_ist: TODAY_IST,
      }),
    );

    expect(res.status).toBe(429);
    expect(res.headers.get('cache-control')).toBe('no-store, private');
    expect(await res.json()).toMatchObject({ code: 'RATE_LIMIT_DAY' });
    expect(mock.rateLimitQueries).toHaveLength(2);
    expect(mock.rateLimitQueries[0]?.eq).toEqual([['created_by', TREASURER_ID]]);
    expect(mock.rateLimitQueries[1]?.eq).toEqual([['created_by', TREASURER_ID]]);
    expect(mock.rateLimitQueries[1]?.gte).toEqual([
      ['created_at', new Date(`${TODAY_IST}T00:00:00+05:30`).toISOString()],
    ]);
    expect(mock.rateLimitQueries[1]?.lt).toEqual([
      ['created_at', new Date(`${TOMORROW_IST}T00:00:00+05:30`).toISOString()],
    ]);
    expect(mockParseWithGeminiFlash).not.toHaveBeenCalled();

    // Verify IST midnight rollover when UTC date differs from IST date (19:00 UTC == 00:30 IST next day)
    const rolloverMock = createMockSupabase({ minuteCount: 0, dayCount: 100 });
    const rolloverResult = await orchestrateParseEntry({
      supabase: rolloverMock.supabase as unknown as SupabaseClient,
      user: {
        id: TREASURER_ID,
        email: 'treasurer@example.com',
        full_name: 'Treasurer User',
        role: 'treasurer',
        flat_id: null,
        revoked_at: null,
      },
      payload: {
        client_request_id: CLIENT_REQ_ID_2,
        input_mode: 'text',
        raw_text_input: 'Flat 101 paid 3500',
        reference_date_ist: '2026-04-16',
      },
      now: new Date('2026-04-15T19:00:00.000Z'),
    });

    expect(rolloverResult.status).toBe(429);
    expect(rolloverMock.rateLimitQueries[1]?.eq).toEqual([['created_by', TREASURER_ID]]);
    expect(rolloverMock.rateLimitQueries[1]?.gte).toEqual([
      ['created_at', '2026-04-15T18:30:00.000Z'],
    ]);
    expect(rolloverMock.rateLimitQueries[1]?.lt).toEqual([
      ['created_at', '2026-04-16T18:30:00.000Z'],
    ]);
  });

  it('returns 403 when audio_storage_path does not start with <user.id>/', async () => {
    const mock = createMockSupabase();
    mockAuthenticatedTreasurer(mock.supabase);

    const res = await POST(
      makeRequest({
        client_request_id: CLIENT_REQ_ID_1,
        input_mode: 'voice',
        audio_storage_path: FOREIGN_VOICE_PATH,
        reference_date_ist: TODAY_IST,
      }),
    );

    expect(res.status).toBe(403);
    expect(res.headers.get('cache-control')).toBe('no-store, private');
    expect(mock.storageDownloadSpy).not.toHaveBeenCalled();
    expect(mockParseWithGeminiFlash).not.toHaveBeenCalled();
  });

  it('returns 422 STORAGE_OBJECT_NOT_FOUND when voice Storage object is missing', async () => {
    const mock = createMockSupabase({
      storageDownload: {
        data: null,
        error: { statusCode: '404', message: 'Object not found' },
      },
    });
    mockAuthenticatedTreasurer(mock.supabase);

    const res = await POST(
      makeRequest({
        client_request_id: CLIENT_REQ_ID_1,
        input_mode: 'voice',
        audio_storage_path: VALID_VOICE_PATH,
        reference_date_ist: TODAY_IST,
      }),
    );

    expect(res.status).toBe(422);
    expect(res.headers.get('cache-control')).toBe('no-store, private');
    expect(await res.json()).toEqual({
      error: 'Voice note storage object not found. Re-upload audio and retry.',
      code: STORAGE_OBJECT_NOT_FOUND,
    });
    expect(mockParseWithGeminiFlash).not.toHaveBeenCalled();
  });

  it('returns 400 when .m4a lacks ftyp magic bytes at offset 4..7 and 413 when > 2 MB', async () => {
    const badMagicBytes = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
    ]);
    const badMagicMock = createMockSupabase({
      storageDownload: {
        data: new Blob([badMagicBytes], { type: 'audio/mp4' }),
        error: null,
      },
    });
    mockAuthenticatedTreasurer(badMagicMock.supabase);

    const badMagicRes = await POST(
      makeRequest({
        client_request_id: CLIENT_REQ_ID_1,
        input_mode: 'voice',
        audio_storage_path: VALID_VOICE_PATH,
        reference_date_ist: TODAY_IST,
      }),
    );
    expect(badMagicRes.status).toBe(400);
    expect(mockParseWithGeminiFlash).not.toHaveBeenCalled();

    const oversizedBuf = new Uint8Array(MAX_VOICE_BYTES + 1);
    oversizedBuf[4] = 0x66;
    oversizedBuf[5] = 0x74;
    oversizedBuf[6] = 0x79;
    oversizedBuf[7] = 0x70;
    const oversizedMock = createMockSupabase({
      storageDownload: {
        data: new Blob([oversizedBuf], { type: 'audio/mp4' }),
        error: null,
      },
    });
    mockAuthenticatedTreasurer(oversizedMock.supabase);

    const oversizedRes = await POST(
      makeRequest({
        client_request_id: CLIENT_REQ_ID_1,
        input_mode: 'voice',
        audio_storage_path: VALID_VOICE_PATH,
        reference_date_ist: TODAY_IST,
      }),
    );
    expect(oversizedRes.status).toBe(413);
    expect(mockParseWithGeminiFlash).not.toHaveBeenCalled();
  });

  it('returns 200 on voice and text success with zero PII in GeminiParseContext and no-store cache headers', async () => {
    // Voice mode success
    const voiceMock = createMockSupabase();
    mockAuthenticatedTreasurer(voiceMock.supabase);
    mockParseWithGeminiFlash.mockResolvedValueOnce(SAMPLE_GEMINI_RESULT);
    mockCreateAiParseLogViaServiceRole.mockResolvedValueOnce({ id: PARSE_LOG_ID_1 });

    const voiceRes = await POST(
      makeRequest({
        client_request_id: CLIENT_REQ_ID_1,
        input_mode: 'voice',
        audio_storage_path: VALID_VOICE_PATH,
        reference_date_ist: TODAY_IST,
      }),
    );

    expect(voiceRes.status).toBe(200);
    expect(voiceRes.headers.get('cache-control')).toBe('no-store, private');
    const voiceJson = await voiceRes.json();
    expect(ParseEntryResponseSchema.safeParse(voiceJson).success).toBe(true);
    expect(voiceJson).toMatchObject({
      ai_parse_log_id: PARSE_LOG_ID_1,
      confirmed_entry_indices: [],
      skipped_entry_indices: [],
    });

    // Verify ZERO PII in DB queries and GeminiParseContext
    expect(voiceMock.selectedByTable.flats).toEqual(['flat_number']);
    expect(voiceMock.selectedByTable.categories).toEqual(['slug, kind']);
    expect(voiceMock.categoryEqCalls).toContainEqual(['is_active', true]);
    expect(voiceMock.categoryNeqCalls).toContainEqual([
      'slug',
      SYSTEM_CATEGORY_SLUGS.MAINTENANCE_REFUND,
    ]);

    const voiceCtx = mockParseWithGeminiFlash.mock.calls[0]?.[0] as GeminiParseContext;
    expect(voiceCtx.inputMode).toBe('voice');
    expect(voiceCtx.audioMimeType).toBe('audio/mp4');
    expect(typeof voiceCtx.audioBase64).toBe('string');
    expect(voiceCtx.flatNumbers).toEqual(['101', '102']);
    expect(voiceCtx.activeCategories).toEqual([
      { slug: 'monthly_maintenance', kind: 'credit' },
      { slug: 'electricity_bill', kind: 'debit' },
    ]);
    expect(JSON.stringify(voiceCtx)).not.toContain('resident_name');
    expect(JSON.stringify(voiceCtx)).not.toContain('treasurer@example.com');

    // Text mode success
    const textMock = createMockSupabase();
    mockAuthenticatedTreasurer(textMock.supabase, 'admin');
    mockParseWithGeminiFlash.mockResolvedValueOnce(SAMPLE_GEMINI_RESULT);
    mockCreateAiParseLogViaServiceRole.mockResolvedValueOnce({ id: PARSE_LOG_ID_2 });

    const textRes = await POST(
      makeRequest({
        client_request_id: CLIENT_REQ_ID_2,
        input_mode: 'text',
        raw_text_input: '  Flat 101 paid 3500 by UPI  ',
        reference_date_ist: TODAY_IST,
      }),
    );

    expect(textRes.status).toBe(200);
    expect(textRes.headers.get('cache-control')).toBe('no-store, private');
    const textCtx = mockParseWithGeminiFlash.mock.calls[1]?.[0] as GeminiParseContext;
    expect(textCtx.inputMode).toBe('text');
    expect(textCtx.rawTextInput).toBe('Flat 101 paid 3500 by UPI');
    expect(textCtx.audioBase64).toBeUndefined();
    expect(mockCreateAiParseLogViaServiceRole).toHaveBeenLastCalledWith(
      expect.objectContaining({
        p_created_by: TREASURER_ID,
        p_client_request_id: CLIENT_REQ_ID_2,
        p_input_mode: 'text',
        p_status: 'parsed',
        p_parsed_entry_count: 1,
        p_audio_storage_path: null,
        p_raw_text_input: 'Flat 101 paid 3500 by UPI',
        p_raw_ai_response: {
          entries: SAMPLE_GEMINI_RESULT.entries,
          parse_warnings: SAMPLE_GEMINI_RESULT.parse_warnings,
          raw: SAMPLE_GEMINI_RESULT.raw_ai_response,
        },
      }),
    );
  });

  it('persists status failed via service_role and returns 502 on Gemini upstream failure and 504 on timeout', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // 1. Upstream Gemini failure -> 502
      const mock502 = createMockSupabase();
      mockAuthenticatedTreasurer(mock502.supabase);
      mockParseWithGeminiFlash.mockRejectedValueOnce(
        new GeminiParseError('Gemini returned 503', {
          statusCode: 502,
          modelName: 'gemini-2.5-flash',
          latencyMs: 310,
        }),
      );
      mockCreateAiParseLogViaServiceRole.mockResolvedValueOnce({ id: PARSE_LOG_ID_1 });

      const res502 = await POST(
        makeRequest({
          client_request_id: CLIENT_REQ_ID_1,
          input_mode: 'text',
          raw_text_input: 'Flat 101 paid 3500',
          reference_date_ist: TODAY_IST,
        }),
      );

      expect(res502.status).toBe(502);
      expect(res502.headers.get('cache-control')).toBe('no-store, private');
      expect(mockCreateAiParseLogViaServiceRole).toHaveBeenCalledWith(
        expect.objectContaining({
          p_client_request_id: CLIENT_REQ_ID_1,
          p_status: 'failed',
          p_parsed_entry_count: 0,
          p_model_name: 'gemini-2.5-flash',
          p_latency_ms: 310,
          p_error_message: 'Gemini returned 503',
        }),
      );

      // 2. Timeout -> 504 (even if secondary DB logging fails, primary 504 is preserved)
      const mock504 = createMockSupabase();
      mockAuthenticatedTreasurer(mock504.supabase);
      mockParseWithGeminiFlash.mockRejectedValueOnce(
        new GeminiParseError('Gemini request timed out', {
          statusCode: 504,
          modelName: 'gemini-2.5-flash',
          latencyMs: 12000,
        }),
      );
      mockCreateAiParseLogViaServiceRole.mockRejectedValueOnce(new Error('Secondary DB error'));

      const res504 = await POST(
        makeRequest({
          client_request_id: CLIENT_REQ_ID_2,
          input_mode: 'voice',
          audio_storage_path: VALID_VOICE_PATH,
          reference_date_ist: TODAY_IST,
        }),
      );

      expect(res504.status).toBe(504);
      expect(res504.headers.get('cache-control')).toBe('no-store, private');
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('returns 400 on 0-byte voice blob and 502 on non-404 Storage download failure', async () => {
    const emptyMock = createMockSupabase({
      storageDownload: {
        data: new Blob([], { type: 'audio/mp4' }),
        error: null,
      },
    });
    mockAuthenticatedTreasurer(emptyMock.supabase);

    const emptyRes = await POST(
      makeRequest({
        client_request_id: CLIENT_REQ_ID_1,
        input_mode: 'voice',
        audio_storage_path: VALID_VOICE_PATH,
        reference_date_ist: TODAY_IST,
      }),
    );
    expect(emptyRes.status).toBe(400);
    expect(emptyRes.headers.get('cache-control')).toBe('no-store, private');
    expect(mockParseWithGeminiFlash).not.toHaveBeenCalled();

    const storageErrMock = createMockSupabase({
      storageDownload: {
        data: null,
        error: { statusCode: '500', message: 'Internal storage service error' },
      },
    });
    mockAuthenticatedTreasurer(storageErrMock.supabase);

    const storageErrRes = await POST(
      makeRequest({
        client_request_id: CLIENT_REQ_ID_2,
        input_mode: 'voice',
        audio_storage_path: VALID_VOICE_PATH,
        reference_date_ist: TODAY_IST,
      }),
    );
    expect(storageErrRes.status).toBe(502);
    expect(storageErrRes.headers.get('cache-control')).toBe('no-store, private');
    expect(mockParseWithGeminiFlash).not.toHaveBeenCalled();
  });

  it('returns 409 PARSE_LOG_CONFLICT when createAiParseLogViaServiceRole raises Postgres 23505', async () => {
    const mock = createMockSupabase();
    mockAuthenticatedTreasurer(mock.supabase);
    mockParseWithGeminiFlash.mockResolvedValueOnce(SAMPLE_GEMINI_RESULT);
    const conflictErr = Object.assign(
      new Error('duplicate key value violates unique constraint'),
      { code: '23505' },
    );
    mockCreateAiParseLogViaServiceRole.mockRejectedValueOnce(conflictErr);

    const res = await POST(
      makeRequest({
        client_request_id: CLIENT_REQ_ID_1,
        input_mode: 'text',
        raw_text_input: 'Flat 101 paid 3500',
        reference_date_ist: TODAY_IST,
      }),
    );

    expect(res.status).toBe(409);
    expect(res.headers.get('cache-control')).toBe('no-store, private');
    expect(await res.json()).toMatchObject({ code: 'PARSE_LOG_CONFLICT' });
  });

  it('enforces strict UUID grouping in orchestrateParseEntry for direct callers', async () => {
    const mock = createMockSupabase();

    for (const malformedPath of [
      `${TREASURER_ID}/------------------------------------.m4a`,
      `${TREASURER_ID}/666666666666666666666666666666666666.m4a`,
    ]) {
      const result = await orchestrateParseEntry({
        supabase: mock.supabase as unknown as SupabaseClient,
        user: {
          id: TREASURER_ID,
          email: 'treasurer@example.com',
          full_name: 'Treasurer User',
          role: 'treasurer',
          flat_id: null,
          revoked_at: null,
        },
        payload: {
          client_request_id: CLIENT_REQ_ID_1,
          input_mode: 'voice',
          audio_storage_path: malformedPath,
          reference_date_ist: TODAY_IST,
        },
      });

      expect(result.status).toBe(403);
    }

    expect(mock.storageDownloadSpy).not.toHaveBeenCalled();
    expect(mockParseWithGeminiFlash).not.toHaveBeenCalled();
  });
});
