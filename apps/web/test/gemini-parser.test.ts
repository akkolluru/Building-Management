import { describe, expect, it, vi } from 'vitest';
import {
  buildGeminiRequestBody,
  buildGeminiSystemInstruction,
  parseWithGeminiFlash,
  sanitizeGeminiRawOutput,
} from '@/lib/ai/gemini-parser';
import { GeminiParseError, type GeminiParseContext } from '@/lib/ai/gemini-parser-types';

function makeBaseContext(overrides?: Partial<GeminiParseContext>): GeminiParseContext {
  return {
    inputMode: 'text',
    rawTextInput: 'Flat 201 paid 2000 cash and 1000 GPay for Dec maintenance today',
    referenceDateIst: '2026-12-21',
    referenceWeekdayIst: 'Monday',
    openingBalanceDate: '2026-04-01',
    todayIst: '2026-12-21',
    flatNumbers: ['101', '102', '201', '202', '301'],
    activeCategories: [
      { slug: 'monthly_maintenance', kind: 'credit' },
      { slug: 'parking_fee', kind: 'credit' },
      { slug: 'electricity_bill', kind: 'debit' },
      { slug: 'plumber_repair', kind: 'debit' },
      { slug: 'maintenance_refund', kind: 'debit' },
    ],
    ...overrides,
  };
}

function makeGeminiHttpResponse(payload: unknown, status = 200): Response {
  const envelope = {
    candidates: [
      {
        content: {
          role: 'model',
          parts: [
            {
              text: typeof payload === 'string' ? payload : JSON.stringify(payload),
            },
          ],
        },
      },
    ],
  };
  return new Response(JSON.stringify(envelope), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('buildGeminiSystemInstruction & buildGeminiRequestBody', () => {
  it('enforces zero-PII context and strips maintenance_refund even when supplied', () => {
    const ctxWithExtraPii = {
      ...makeBaseContext(),
      residentName: 'Ramesh Sharma',
      email: 'ramesh@example.com',
      phone: '+919876543210',
    } as GeminiParseContext;

    const instruction = buildGeminiSystemInstruction(ctxWithExtraPii);
    const body = buildGeminiRequestBody(ctxWithExtraPii);
    const serialized = JSON.stringify(body);

    expect(instruction).toContain('2026-12-21');
    expect(instruction).toContain('Monday');
    expect(instruction).toContain('101, 102, 201, 202, 301');
    expect(instruction).toContain('monthly_maintenance (credit)');
    expect(instruction).toContain('electricity_bill (debit)');
    expect(instruction).not.toContain('maintenance_refund (debit)');

    // Zero PII in prompt or request payload
    expect(serialized).not.toContain('Ramesh Sharma');
    expect(serialized).not.toContain('ramesh@example.com');
    expect(serialized).not.toContain('+919876543210');

    // Structured JSON generation config
    expect(body.generationConfig).toMatchObject({
      temperature: 0.1,
      responseMimeType: 'application/json',
    });
  });

  it('builds voice inlineData payload with audio/mp4 and rejects missing inputs', () => {
    const base = makeBaseContext();
    const voiceCtx: GeminiParseContext = {
      inputMode: 'voice',
      audioBase64: 'AAAAIGZ0eXBpc29t',
      audioMimeType: 'audio/mp4',
      referenceDateIst: base.referenceDateIst,
      referenceWeekdayIst: base.referenceWeekdayIst,
      openingBalanceDate: base.openingBalanceDate,
      todayIst: base.todayIst,
      flatNumbers: base.flatNumbers,
      activeCategories: base.activeCategories,
    };

    const body = buildGeminiRequestBody(voiceCtx) as {
      contents: Array<{ parts: Array<Record<string, unknown>> }>;
    };
    const parts = body.contents[0]?.parts ?? [];
    expect(parts[0]).toEqual({
      inlineData: {
        mimeType: 'audio/mp4',
        data: 'AAAAIGZ0eXBpc29t',
      },
    });

    const missingAudioCtx: GeminiParseContext = {
      inputMode: 'voice',
      referenceDateIst: base.referenceDateIst,
      referenceWeekdayIst: base.referenceWeekdayIst,
      openingBalanceDate: base.openingBalanceDate,
      todayIst: base.todayIst,
      flatNumbers: base.flatNumbers,
      activeCategories: base.activeCategories,
    };
    expect(() => buildGeminiRequestBody(missingAudioCtx)).toThrow(GeminiParseError);

    expect(() =>
      buildGeminiRequestBody(makeBaseContext({ inputMode: 'text', rawTextInput: '   ' })),
    ).toThrow(GeminiParseError);
  });
});

describe('sanitizeGeminiRawOutput', () => {
  it('parses multi-entry split payment modes cleanly with sequential entry_index', () => {
    const ctx = makeBaseContext();
    const result = sanitizeGeminiRawOutput(
      {
        transcript: 'Flat 201 paid 2000 cash and 1000 GPay for Dec maintenance today',
        entries: [
          {
            type: 'credit',
            transfer_direction: null,
            amount_inr: '2000',
            payment_mode: 'cash',
            category_slug: 'monthly_maintenance',
            description: 'Dec maintenance cash portion',
            transaction_date: '2026-12-21',
            flat_number: '201',
            maintenance_months: ['2026-12'],
            confidence: 0.96,
            ambiguity_notes: null,
          },
          {
            type: 'credit',
            transfer_direction: null,
            amount_inr: '1000',
            payment_mode: 'upi_bank',
            category_slug: 'monthly_maintenance',
            description: 'Dec maintenance GPay portion',
            transaction_date: '2026-12-21',
            flat_number: '201',
            maintenance_months: ['2026-12'],
            confidence: 0.94,
            ambiguity_notes: null,
          },
        ],
      },
      ctx,
    );

    expect(result.parse_warnings).toEqual([]);
    expect(result.entries).toHaveLength(2);
    expect(result.entries[0]).toMatchObject({
      entry_index: 0,
      type: 'credit',
      amount_inr: '2000',
      payment_mode: 'cash',
      category_slug: 'monthly_maintenance',
      flat_number: '201',
      maintenance_months: ['2026-12'],
    });
    expect(result.entries[1]).toMatchObject({
      entry_index: 1,
      type: 'credit',
      amount_inr: '1000',
      payment_mode: 'upi_bank',
      category_slug: 'monthly_maintenance',
      flat_number: '201',
      maintenance_months: ['2026-12'],
    });
  });

  it('coerces unknown category_slug, maintenance_refund, category kind mismatch, and unknown flat_number to null with warnings', () => {
    const ctx = makeBaseContext();
    const result = sanitizeGeminiRawOutput(
      {
        transcript: '',
        entries: [
          {
            type: 'credit',
            transfer_direction: null,
            amount_inr: '1500',
            payment_mode: 'cash',
            category_slug: 'invented_slug',
            description: 'Unknown category',
            transaction_date: '2026-12-20',
            flat_number: '999',
            maintenance_months: [],
            confidence: 0.8,
            ambiguity_notes: null,
          },
          {
            type: 'debit',
            transfer_direction: null,
            amount_inr: '500',
            payment_mode: 'upi_bank',
            category_slug: 'maintenance_refund',
            description: 'Disallowed refund category',
            transaction_date: '2026-12-20',
            flat_number: '201',
            maintenance_months: [],
            confidence: 0.9,
            ambiguity_notes: null,
          },
          {
            type: 'credit',
            transfer_direction: null,
            amount_inr: '800',
            payment_mode: 'cash',
            category_slug: 'electricity_bill',
            description: 'Debit category used on credit entry',
            transaction_date: '2026-12-20',
            flat_number: '101',
            maintenance_months: [],
            confidence: 0.85,
            ambiguity_notes: null,
          },
        ],
      },
      ctx,
    );

    // Falls back to rawTextInput when transcript is empty in text mode
    expect(result.transcript).toBe(ctx.rawTextInput);
    expect(result.entries[0]?.category_slug).toBeNull();
    expect(result.entries[0]?.flat_number).toBeNull();
    expect(result.entries[1]?.category_slug).toBeNull();
    expect(result.entries[1]?.flat_number).toBe('201');
    expect(result.entries[2]?.category_slug).toBeNull();
    expect(result.entries[2]?.flat_number).toBe('101');
    expect(result.parse_warnings.length).toBeGreaterThanOrEqual(4);
  });

  it('coerces invalid/negative/zero/huge amounts, pre-inception/future dates, and drops invalid maintenance_months', () => {
    const ctx = makeBaseContext({
      openingBalanceDate: '2026-04-01',
      todayIst: '2026-12-21',
    });

    const result = sanitizeGeminiRawOutput(
      {
        transcript: 'Bad amounts and dates',
        entries: [
          {
            type: 'debit',
            transfer_direction: null,
            amount_inr: '-500',
            payment_mode: 'cash',
            category_slug: 'plumber_repair',
            description: 'Negative amount and pre-inception date',
            transaction_date: '2026-03-31',
            flat_number: null,
            maintenance_months: ['2026-12', '2026-13', 'Dec-2026', '2026-12', '2027-01'],
            confidence: 1.5,
            ambiguity_notes: null,
          },
          {
            type: 'debit',
            transfer_direction: null,
            amount_inr: '999999999',
            payment_mode: 'upi_bank',
            category_slug: 'electricity_bill',
            description: 'Huge amount and future date',
            transaction_date: '2026-12-22',
            flat_number: null,
            maintenance_months: [],
            confidence: -0.4,
            ambiguity_notes: null,
          },
          {
            type: 'credit',
            transfer_direction: null,
            amount_inr: '0',
            payment_mode: 'cash',
            category_slug: 'monthly_maintenance',
            description: 'Zero amount and invalid calendar date',
            transaction_date: '2026-02-30',
            flat_number: '101',
            maintenance_months: [],
            confidence: Number.NaN,
            ambiguity_notes: null,
          },
        ],
      },
      ctx,
    );

    expect(result.entries[0]?.amount_inr).toBeNull();
    expect(result.entries[0]?.transaction_date).toBeNull();
    expect(result.entries[0]?.maintenance_months).toEqual(['2026-12', '2027-01']);
    expect(result.entries[0]?.confidence).toBe(1);

    expect(result.entries[1]?.amount_inr).toBeNull();
    expect(result.entries[1]?.transaction_date).toBeNull();
    expect(result.entries[1]?.confidence).toBe(0);

    expect(result.entries[2]?.amount_inr).toBeNull();
    expect(result.entries[2]?.transaction_date).toBeNull();
    expect(result.entries[2]?.confidence).toBe(0.5);

    expect(result.parse_warnings.length).toBeGreaterThanOrEqual(7);
  });

  it('coerces transfer entries to clear payment_mode, category_slug, flat_number, and maintenance_months', () => {
    const ctx = makeBaseContext();
    const result = sanitizeGeminiRawOutput(
      {
        transcript: 'Deposited 15000 cash into bank account',
        entries: [
          {
            type: 'transfer',
            transfer_direction: 'cash_to_bank',
            amount_inr: '15000',
            payment_mode: 'cash',
            category_slug: 'monthly_maintenance',
            description: 'Cash deposit to bank',
            transaction_date: '2026-12-21',
            flat_number: '101',
            maintenance_months: ['2026-12'],
            confidence: 0.92,
            ambiguity_notes: null,
          },
        ],
      },
      ctx,
    );

    expect(result.entries[0]).toMatchObject({
      entry_index: 0,
      type: 'transfer',
      transfer_direction: 'cash_to_bank',
      amount_inr: '15000',
      payment_mode: null,
      category_slug: null,
      flat_number: null,
      maintenance_months: [],
      transaction_date: '2026-12-21',
    });
  });

  it('throws GeminiParseError on empty entries and truncates entries exceeding 10', () => {
    const ctx = makeBaseContext();
    expect(() => sanitizeGeminiRawOutput({ transcript: 'empty', entries: [] }, ctx)).toThrow(
      GeminiParseError,
    );

    const elevenEntries = Array.from({ length: 11 }, (_, i) => ({
      type: 'credit',
      transfer_direction: null,
      amount_inr: String(1000 + i),
      payment_mode: 'cash',
      category_slug: 'monthly_maintenance',
      description: `Entry ${i + 1}`,
      transaction_date: '2026-12-21',
      flat_number: '101',
      maintenance_months: [],
      confidence: 0.9,
      ambiguity_notes: null,
    }));

    const result = sanitizeGeminiRawOutput(
      { transcript: 'Eleven entries', entries: elevenEntries },
      ctx,
    );
    expect(result.entries).toHaveLength(10);
    expect(result.parse_warnings.some((w) => w.includes('truncated'))).toBe(true);
  });
});

describe('parseWithGeminiFlash', () => {
  const validPayload = {
    transcript: 'Flat 201 paid 3000 GPay for Dec maintenance',
    entries: [
      {
        type: 'credit',
        transfer_direction: null,
        amount_inr: '3000',
        payment_mode: 'upi_bank',
        category_slug: 'monthly_maintenance',
        description: 'Dec maintenance',
        transaction_date: '2026-12-21',
        flat_number: '201',
        maintenance_months: ['2026-12'],
        confidence: 0.95,
        ambiguity_notes: null,
      },
    ],
  };

  it('sends API key strictly in x-goog-api-key header (never in URL query string)', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => makeGeminiHttpResponse(validPayload));

    const result = await parseWithGeminiFlash(makeBaseContext(), {
      fetchImpl: fetchMock,
      apiKey: 'secret-gemini-key-123',
      primaryModel: 'gemini-2.5-flash',
      fallbackModel: 'gemini-2.0-flash',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0]!;
    expect(String(calledUrl)).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
    );
    expect(String(calledUrl)).not.toContain('secret-gemini-key-123');
    expect(String(calledUrl)).not.toContain('key=');
    expect(calledInit?.headers).toMatchObject({
      'content-type': 'application/json',
      'x-goog-api-key': 'secret-gemini-key-123',
    });

    expect(result.model_name).toBe('gemini-2.5-flash');
    expect(result.latency_ms).toBeGreaterThanOrEqual(0);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]?.amount_inr).toBe('3000');
  });

  it('falls back from primary to fallback model on HTTP 429', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(makeGeminiHttpResponse(validPayload));

    const result = await parseWithGeminiFlash(makeBaseContext(), {
      fetchImpl: fetchMock,
      apiKey: 'test-key',
      primaryModel: 'gemini-2.5-flash',
      fallbackModel: 'gemini-2.0-flash',
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('gemini-2.5-flash:generateContent');
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('gemini-2.0-flash:generateContent');
    expect(result.model_name).toBe('gemini-2.0-flash');
    expect(result.entries).toHaveLength(1);
  });

  it('falls back from primary to fallback model on HTTP 503', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('service unavailable', { status: 503 }))
      .mockResolvedValueOnce(makeGeminiHttpResponse(validPayload));

    const result = await parseWithGeminiFlash(makeBaseContext(), {
      fetchImpl: fetchMock,
      apiKey: 'test-key',
      primaryModel: 'gemini-2.5-flash',
      fallbackModel: 'gemini-2.0-flash',
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.model_name).toBe('gemini-2.0-flash');
  });

  it('falls back from primary to fallback model after 10s primary AbortController timeout within 16s budget', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockImplementationOnce(
          (_input, init) =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => {
                reject(new DOMException('The operation was aborted.', 'AbortError'));
              });
            }),
        )
        .mockImplementationOnce(async (_input, init) => {
          expect(init?.signal?.aborted).toBe(false);
          return makeGeminiHttpResponse(validPayload);
        });

      const parsePromise = parseWithGeminiFlash(makeBaseContext(), {
        fetchImpl: fetchMock,
        apiKey: 'test-key',
        primaryModel: 'gemini-2.5-flash',
        fallbackModel: 'gemini-2.0-flash',
        timeoutMs: 16_000,
      });

      await vi.advanceTimersByTimeAsync(9_999);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      const result = await parsePromise;

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(result.model_name).toBe('gemini-2.0-flash');
      expect(result.latency_ms).toBe(10_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('allocates remaining 6s to fallback and throws 504 when both primary (10s) and fallback (6s) time out', async () => {
    vi.useFakeTimers();
    try {
      const abortOnSignal: typeof fetch = (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        });

      const fetchMock = vi.fn<typeof fetch>(abortOnSignal);

      const parsePromise = parseWithGeminiFlash(makeBaseContext(), {
        fetchImpl: fetchMock,
        apiKey: 'test-key',
        primaryModel: 'gemini-2.5-flash',
        fallbackModel: 'gemini-2.0-flash',
        timeoutMs: 16_000,
      });
      const handledRejection = parsePromise.catch((err: unknown) => err);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Fallback still has 6000ms budget; at +5999ms it must not have aborted yet
      await vi.advanceTimersByTimeAsync(5_999);
      expect(fetchMock.mock.calls[1]?.[1]?.signal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);

      const caught = await handledRejection;
      expect(caught).toBeInstanceOf(GeminiParseError);
      expect(caught).toMatchObject({
        name: 'GeminiParseError',
        statusCode: 504,
        modelName: 'gemini-2.0-flash',
        latencyMs: 16_000,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips fallback when remaining budget is below 1000ms after primary fails', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn<typeof fetch>(
        () =>
          new Promise((resolve) => {
            setTimeout(() => {
              resolve(new Response('service unavailable', { status: 503 }));
            }, 100);
          }),
      );

      const parsePromise = parseWithGeminiFlash(makeBaseContext(), {
        fetchImpl: fetchMock,
        apiKey: 'test-key',
        primaryModel: 'gemini-2.5-flash',
        fallbackModel: 'gemini-2.0-flash',
        timeoutMs: 1_000,
      });
      const handledRejection = parsePromise.catch((err: unknown) => err);

      await vi.advanceTimersByTimeAsync(100);
      const caught = await handledRejection;

      expect(caught).toBeInstanceOf(GeminiParseError);
      expect(caught).toMatchObject({
        name: 'GeminiParseError',
        statusCode: 502,
        modelName: 'gemini-2.5-flash',
        latencyMs: 100,
      });
      // Remaining budget was 900ms (< 1000ms), so fallback must not be invoked
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('honors custom timeoutMs below 1000ms without clamping primary timeout up to 1000ms', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn<typeof fetch>(
        (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            });
          }),
      );

      const parsePromise = parseWithGeminiFlash(makeBaseContext(), {
        fetchImpl: fetchMock,
        apiKey: 'test-key',
        primaryModel: 'gemini-2.5-flash',
        fallbackModel: 'gemini-2.0-flash',
        timeoutMs: 500,
      });
      const handledRejection = parsePromise.catch((err: unknown) => err);

      await vi.advanceTimersByTimeAsync(499);
      expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);

      const caught = await handledRejection;
      expect(caught).toBeInstanceOf(GeminiParseError);
      expect(caught).toMatchObject({
        name: 'GeminiParseError',
        statusCode: 504,
        modelName: 'gemini-2.5-flash',
        latencyMs: 500,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('throws GeminiParseError with 502 when both primary and fallback return 503 or malformed JSON', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('bad gateway', { status: 503 }))
      .mockResolvedValueOnce(makeGeminiHttpResponse('{not-valid-json'));

    await expect(
      parseWithGeminiFlash(makeBaseContext(), {
        fetchImpl: fetchMock,
        apiKey: 'test-key',
        primaryModel: 'gemini-2.5-flash',
        fallbackModel: 'gemini-2.0-flash',
      }),
    ).rejects.toMatchObject({
      name: 'GeminiParseError',
      statusCode: 502,
      modelName: 'gemini-2.0-flash',
    });
  });

  it('resolves GEMINI_API_KEY, GEMINI_MODEL, and GEMINI_FALLBACK_MODEL from environment via getGeminiConfig()', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'env-secret-key-456');
    vi.stubEnv('GEMINI_MODEL', 'gemini-env-primary');
    vi.stubEnv('GEMINI_FALLBACK_MODEL', 'gemini-env-fallback');
    try {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
        .mockResolvedValueOnce(makeGeminiHttpResponse(validPayload));

      const result = await parseWithGeminiFlash(makeBaseContext(), {
        fetchImpl: fetchMock,
      });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [firstUrl, firstInit] = fetchMock.mock.calls[0]!;
      const [secondUrl, secondInit] = fetchMock.mock.calls[1]!;

      expect(String(firstUrl)).toBe(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-env-primary:generateContent',
      );
      expect(firstInit?.headers).toMatchObject({
        'x-goog-api-key': 'env-secret-key-456',
      });

      expect(String(secondUrl)).toBe(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-env-fallback:generateContent',
      );
      expect(secondInit?.headers).toMatchObject({
        'x-goog-api-key': 'env-secret-key-456',
      });
      expect(result.model_name).toBe('gemini-env-fallback');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('resolves GEMINI_MODEL and GEMINI_FALLBACK_MODEL from process.env when only apiKey is passed in options', async () => {
    vi.stubEnv('GEMINI_API_KEY', '');
    vi.stubEnv('GEMINI_MODEL', 'gemini-partial-primary');
    vi.stubEnv('GEMINI_FALLBACK_MODEL', 'gemini-partial-fallback');
    try {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response('service unavailable', { status: 503 }))
        .mockResolvedValueOnce(makeGeminiHttpResponse(validPayload));

      const result = await parseWithGeminiFlash(makeBaseContext(), {
        fetchImpl: fetchMock,
        apiKey: 'explicit-only-key',
      });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
        'gemini-partial-primary:generateContent',
      );
      expect(String(fetchMock.mock.calls[1]?.[0])).toContain(
        'gemini-partial-fallback:generateContent',
      );
      expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({
        'x-goog-api-key': 'explicit-only-key',
      });
      expect(result.model_name).toBe('gemini-partial-fallback');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('fails closed when GEMINI_API_KEY is missing and no explicit apiKey is provided', async () => {
    vi.stubEnv('GEMINI_API_KEY', '   ');
    try {
      const fetchMock = vi.fn<typeof fetch>();

      await expect(
        parseWithGeminiFlash(makeBaseContext(), {
          fetchImpl: fetchMock,
        }),
      ).rejects.toThrow('Missing or empty GEMINI_API_KEY environment variable.');

      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
