import {
  STORAGE_OBJECT_NOT_FOUND,
  type ParseEntryRequestDto,
  type ParseEntryResponseDto,
} from '@repo/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PARSE_ENTRY_TIMEOUT_MS,
  ParseEntryApiError,
  callParseEntryApi,
  type FetchPort,
  type FetchResponseLike,
} from '../../src/ai-parse/parse-entry-client.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const CLIENT_REQ_ID = '22222222-2222-4222-8222-222222222222';
const UPLOAD_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const LOG_ID = '33333333-3333-4333-8333-333333333333';

const VALID_VOICE_PAYLOAD: ParseEntryRequestDto = {
  client_request_id: CLIENT_REQ_ID,
  input_mode: 'voice',
  audio_storage_path: `${USER_ID}/${UPLOAD_UUID}.m4a`,
  reference_date_ist: '2026-04-12',
};

const VALID_RESPONSE: ParseEntryResponseDto = {
  ai_parse_log_id: LOG_ID,
  transcript: 'Received 3500 cash from flat 101 for April maintenance',
  parse_warnings: [],
  entries: [
    {
      entry_index: 0,
      type: 'credit',
      transfer_direction: null,
      amount_inr: '3500',
      payment_mode: 'cash',
      category_slug: 'monthly_maintenance',
      description: 'Flat 101 April maintenance',
      transaction_date: '2026-04-12',
      flat_number: '101',
      maintenance_months: ['2026-04'],
      confidence: 0.96,
      ambiguity_notes: null,
    },
  ],
  confirmed_entry_indices: [],
  skipped_entry_indices: [],
};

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

describe('parse-entry-client', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends Bearer auth + validated payload to /api/parse-entry and validates 200 response', async () => {
    const fetchPort = vi.fn<FetchPort>(async () => makeMockResponse(200, VALID_RESPONSE));

    const result = await callParseEntryApi({
      apiBaseUrl: 'https://api.example.com/',
      accessToken: 'jwt-token-123',
      payload: VALID_VOICE_PAYLOAD,
      fetchPort,
    });

    expect(result).toEqual(VALID_RESPONSE);
    expect(fetchPort).toHaveBeenCalledTimes(1);
    const [url, init] = fetchPort.mock.calls[0]!;
    expect(url).toBe('https://api.example.com/api/parse-entry');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      Authorization: 'Bearer jwt-token-123',
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(init.body)).toEqual(VALID_VOICE_PAYLOAD);
  });

  it('maps HTTP 422 with STORAGE_OBJECT_NOT_FOUND (nested error.code or top-level code) deterministically', async () => {
    const fetchNested = vi.fn<FetchPort>(async () =>
      makeMockResponse(422, {
        error: { code: STORAGE_OBJECT_NOT_FOUND, message: 'Audio blob purged' },
      }),
    );

    await expect(
      callParseEntryApi({
        apiBaseUrl: 'https://api.example.com',
        accessToken: 'jwt-token-123',
        payload: VALID_VOICE_PAYLOAD,
        fetchPort: fetchNested,
      }),
    ).rejects.toMatchObject({
      name: 'ParseEntryApiError',
      code: 'STORAGE_OBJECT_NOT_FOUND',
      status: 422,
    });

    const fetchTopLevel = vi.fn<FetchPort>(async () =>
      makeMockResponse(422, { code: STORAGE_OBJECT_NOT_FOUND, message: 'Blob missing' }),
    );

    await expect(
      callParseEntryApi({
        apiBaseUrl: 'https://api.example.com',
        accessToken: 'jwt-token-123',
        payload: VALID_VOICE_PAYLOAD,
        fetchPort: fetchTopLevel,
      }),
    ).rejects.toMatchObject({
      code: 'STORAGE_OBJECT_NOT_FOUND',
      status: 422,
    });
  });

  it('maps HTTP 429 to RATE_LIMITED and preserves Retry-After seconds', async () => {
    const fetchPort = vi.fn<FetchPort>(async () =>
      makeMockResponse(
        429,
        { error: { message: 'Slow down' } },
        { 'Retry-After': '45' },
      ),
    );

    await expect(
      callParseEntryApi({
        apiBaseUrl: 'https://api.example.com',
        accessToken: 'jwt-token-123',
        payload: VALID_VOICE_PAYLOAD,
        fetchPort,
      }),
    ).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
      retryAfterSeconds: 45,
    });
  });

  it('maps HTTP 401 and 403 to UNAUTHORIZED', async () => {
    for (const status of [401, 403]) {
      const fetchPort = vi.fn<FetchPort>(async () =>
        makeMockResponse(status, { error: 'Forbidden' }),
      );
      await expect(
        callParseEntryApi({
          apiBaseUrl: 'https://api.example.com',
          accessToken: 'jwt-token-123',
          payload: VALID_VOICE_PAYLOAD,
          fetchPort,
        }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED', status });
    }
  });

  it('enforces the hard 20s AbortController timeout and maps it to TIMEOUT', async () => {
    vi.useFakeTimers();
    const fetchPort = vi.fn<FetchPort>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const abortErr = new Error('The operation was aborted.');
            abortErr.name = 'AbortError';
            reject(abortErr);
          });
        }),
    );

    const promise = callParseEntryApi({
      apiBaseUrl: 'https://api.example.com',
      accessToken: 'jwt-token-123',
      payload: VALID_VOICE_PAYLOAD,
      fetchPort,
    });

    const assertion = expect(promise).rejects.toMatchObject({
      name: 'ParseEntryApiError',
      code: 'TIMEOUT',
    });

    await vi.advanceTimersByTimeAsync(PARSE_ENTRY_TIMEOUT_MS);
    await assertion;
  });

  it('maps fetch rejections to NETWORK_ERROR and invalid 200 payloads to SERVER_ERROR', async () => {
    const failingFetch = vi.fn<FetchPort>(async () => {
      throw new TypeError('Network request failed');
    });

    await expect(
      callParseEntryApi({
        apiBaseUrl: 'https://api.example.com',
        accessToken: 'jwt-token-123',
        payload: VALID_VOICE_PAYLOAD,
        fetchPort: failingFetch,
      }),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR' });

    const malformedFetch = vi.fn<FetchPort>(async () =>
      makeMockResponse(200, { unexpected: true }),
    );

    await expect(
      callParseEntryApi({
        apiBaseUrl: 'https://api.example.com',
        accessToken: 'jwt-token-123',
        payload: VALID_VOICE_PAYLOAD,
        fetchPort: malformedFetch,
      }),
    ).rejects.toBeInstanceOf(ParseEntryApiError);
  });

  it('rejects invalid request payload before calling fetch', async () => {
    const fetchPort = vi.fn<FetchPort>();

    await expect(
      callParseEntryApi({
        apiBaseUrl: 'https://api.example.com',
        accessToken: 'jwt-token-123',
        payload: {
          client_request_id: CLIENT_REQ_ID,
          input_mode: 'voice',
          // missing audio_storage_path
          reference_date_ist: '2026-04-12',
        },
        fetchPort,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    expect(fetchPort).not.toHaveBeenCalled();
  });
});
