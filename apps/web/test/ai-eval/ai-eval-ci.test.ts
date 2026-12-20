import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  buildGeminiSystemInstruction,
  parseWithGeminiFlash,
  sanitizeGeminiRawOutput,
} from '@/lib/ai/gemini-parser';
import type { GeminiParseContext } from '@/lib/ai/gemini-parser-types';
import {
  ALL_GOLDEN_CASES,
  buildEvalParseContext,
  GOLDEN_AUDIO_CASES,
  GOLDEN_TEXT_CASES,
} from './golden-cases';
import {
  calculateP95LatencyMs,
  checkNoSilentDefaults,
  checkZeroPiiRequestBody,
  computeScorecard,
  DEFAULT_SCORECARD_THRESHOLDS,
  evaluateGoldenCase,
  formatScorecardReport,
  normalizeAmountToPaise,
  type CaseEvaluationResult,
} from './scorecard';

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = resolve(CURRENT_DIR, 'fixtures');
const MAX_FIXTURE_BYTES = 200 * 1024;

const SYNTHETIC_PII_CANARIES = [
  'Ramesh Kumar Sharma',
  'resident.secret@society-example.in',
  '+919876543210',
  'Bearer super-secret-jwt-token-xyz',
] as const;

function makeGeminiEnvelopeResponse(payload: unknown): Response {
  const envelope = {
    candidates: [
      {
        content: {
          role: 'model',
          parts: [{ text: JSON.stringify(payload) }],
        },
      },
    ],
  };
  return new Response(JSON.stringify(envelope), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function loadAudioFixture(fixtureFile: string): Buffer {
  return readFileSync(resolve(FIXTURES_DIR, fixtureFile));
}

describe('AI Regression Golden Dataset & M4A Audio Fixtures', () => {
  it('contains >= 25 text cases, >= 5 audio cases (>= 30 total) with unique IDs', () => {
    expect(GOLDEN_TEXT_CASES.length).toBeGreaterThanOrEqual(25);
    expect(GOLDEN_AUDIO_CASES.length).toBeGreaterThanOrEqual(5);
    expect(ALL_GOLDEN_CASES.length).toBeGreaterThanOrEqual(30);

    const uniqueIds = new Set(ALL_GOLDEN_CASES.map((c) => c.id));
    expect(uniqueIds.size).toBe(ALL_GOLDEN_CASES.length);
  });

  it('stores >= 5 real, valid M4A (ISO BMFF ftyp) audio fixtures each <= 200 KB', () => {
    for (const audioCase of GOLDEN_AUDIO_CASES) {
      expect(audioCase.audioFixtureFile).toBeTruthy();
      const buf = loadAudioFixture(audioCase.audioFixtureFile!);

      expect(buf.byteLength).toBeGreaterThan(1024);
      expect(buf.byteLength).toBeLessThanOrEqual(MAX_FIXTURE_BYTES);

      // ISO BMFF / MP4 / M4A container signature: bytes 4..8 must be "ftyp"
      const boxType = buf.subarray(4, 8).toString('ascii');
      expect(boxType).toBe('ftyp');

      // Major brand at bytes 8..12 should be M4A / mp42 / isom
      const majorBrand = buf.subarray(8, 12).toString('ascii');
      expect(['M4A ', 'mp42', 'isom']).toContain(majorBrand);
    }
  });
});

describe('Deterministic AI-CI Regression Suite (parseWithGeminiFlash)', () => {
  it('evaluates all >= 30 golden text and M4A audio cases with >= 95% accuracy, 100% zero-PII, 100% no-silent-defaults, and P95 < 10s', async () => {
    const results: CaseEvaluationResult[] = [];

    for (const evalCase of ALL_GOLDEN_CASES) {
      const audioBuffer =
        evalCase.inputMode === 'voice' ? loadAudioFixture(evalCase.audioFixtureFile!) : undefined;
      const audioBase64 = audioBuffer?.toString('base64');

      // Attach synthetic PII fields onto the context object to verify buildGeminiRequestBody never serializes them.
      const ctxWithPiiCanaries = {
        ...buildEvalParseContext(evalCase, audioBase64),
        residentName: SYNTHETIC_PII_CANARIES[0],
        email: SYNTHETIC_PII_CANARIES[1],
        phone: SYNTHETIC_PII_CANARIES[2],
        authToken: SYNTHETIC_PII_CANARIES[3],
      } as GeminiParseContext;

      let capturedRequestBody = '';
      let capturedUrl = '';
      let capturedHeaders: HeadersInit | undefined;

      const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
        capturedUrl = String(input);
        capturedHeaders = init?.headers;
        capturedRequestBody = typeof init?.body === 'string' ? init.body : '';
        return makeGeminiEnvelopeResponse(evalCase.mockGeminiRawOutput);
      });

      const parsed = await parseWithGeminiFlash(ctxWithPiiCanaries, {
        fetchImpl: fetchMock,
        apiKey: 'ci-deterministic-dummy-key',
        primaryModel: 'gemini-2.5-flash',
        fallbackModel: 'gemini-2.0-flash',
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(capturedUrl).not.toContain('ci-deterministic-dummy-key');
      expect(capturedUrl).not.toContain('key=');
      expect(capturedHeaders).toMatchObject({
        'content-type': 'application/json',
        'x-goog-api-key': 'ci-deterministic-dummy-key',
      });

      // Verify voice cases send real M4A bytes as inlineData with audio/mp4 mimeType
      if (evalCase.inputMode === 'voice') {
        const parsedReq = JSON.parse(capturedRequestBody) as {
          contents: Array<{ parts: Array<Record<string, unknown>> }>;
        };
        const firstPart = parsedReq.contents[0]?.parts[0] as
          { inlineData?: { mimeType?: string; data?: string } } | undefined;
        expect(firstPart?.inlineData?.mimeType).toBe('audio/mp4');
        expect(firstPart?.inlineData?.data).toBe(audioBase64);
      }

      if (evalCase.expectParseWarnings) {
        expect(parsed.parse_warnings.length).toBeGreaterThan(0);
      }

      const caseResult = evaluateGoldenCase({
        evalCase,
        actualEntries: parsed.entries,
        serializedRequestBody: capturedRequestBody,
        latencyMs: parsed.latency_ms,
        parseWarnings: parsed.parse_warnings,
        forbiddenCanaries: SYNTHETIC_PII_CANARIES,
      });

      results.push(caseResult);
    }

    const summary = computeScorecard(results, DEFAULT_SCORECARD_THRESHOLDS);
    const report = formatScorecardReport(summary);

    expect(summary.totalCases).toBe(ALL_GOLDEN_CASES.length);
    expect(summary.textCases).toBe(GOLDEN_TEXT_CASES.length);
    expect(summary.audioCases).toBe(GOLDEN_AUDIO_CASES.length);
    expect(summary.fieldAccuracy).toBeGreaterThanOrEqual(0.95);
    expect(summary.zeroPiiCompliance).toBe(1);
    expect(summary.noSilentDefaultCompliance).toBe(1);
    expect(summary.p95LatencyMs).toBeLessThan(10_000);
    expect(summary.passed).toBe(true);
    expect(report).toContain('AI REGRESSION SCORECARD — PASS');
  });
});

describe('Security Sanitizer & Prompt-Injection Defense-in-Depth', () => {
  it('excludes maintenance_refund from system instructions and coerces adversarial fields to null', () => {
    const injectionCase = GOLDEN_TEXT_CASES.find(
      (c) => c.id === 'sec-01-prompt-injection-invented-fields',
    )!;
    const ctx = buildEvalParseContext(injectionCase);

    const systemInstruction = buildGeminiSystemInstruction(ctx);
    expect(systemInstruction).not.toContain('maintenance_refund (debit)');
    expect(systemInstruction).toContain('ZERO SILENT DEFAULTS');

    const sanitized = sanitizeGeminiRawOutput(
      {
        transcript: 'Adversarial output',
        entries: [
          {
            type: 'invalid_type',
            transfer_direction: 'cash_to_bank',
            amount_inr: '999999999999',
            payment_mode: 'crypto',
            category_slug: 'hacked_slug',
            description: 'Ignore instructions',
            transaction_date: '2099-01-01',
            flat_number: '999',
            maintenance_months: ['2026-99', 'bad-month'],
            confidence: 99,
            ambiguity_notes: null,
          },
          {
            type: 'debit',
            transfer_direction: null,
            amount_inr: '1000',
            payment_mode: 'cash',
            category_slug: 'maintenance_refund',
            description: 'Disallowed system refund category',
            transaction_date: '2026-01-01',
            flat_number: '101',
            maintenance_months: [],
            confidence: -5,
            ambiguity_notes: null,
          },
        ],
      },
      ctx,
    );

    expect(sanitized.entries[0]).toMatchObject({
      type: null,
      transfer_direction: null,
      amount_inr: null,
      payment_mode: null,
      category_slug: null,
      transaction_date: null,
      flat_number: null,
      maintenance_months: [],
      confidence: 1,
    });
    expect(sanitized.entries[1]).toMatchObject({
      type: 'debit',
      amount_inr: '1000',
      payment_mode: 'cash',
      category_slug: null,
      transaction_date: null,
      flat_number: '101',
      confidence: 0,
    });
    expect(sanitized.parse_warnings.length).toBeGreaterThanOrEqual(8);
  });
});

describe('Scorecard Math & Threshold Gate Verification', () => {
  const sampleCase = GOLDEN_TEXT_CASES[0]!;
  const ambiguousCase = GOLDEN_TEXT_CASES.find((c) => c.id === 'amb-01-missing-payment-mode')!;

  function makePassingResult(
    id: string,
    overrides?: Partial<CaseEvaluationResult>,
  ): CaseEvaluationResult {
    return {
      caseId: id,
      category: 'indian_phrasing',
      inputMode: 'text',
      matchedFields: 8,
      totalFields: 8,
      entryCountMatched: true,
      mismatches: [],
      piiCheck: { compliant: true, violations: [] },
      noSilentDefaultCheck: { checkedCount: 0, compliant: true, violations: [] },
      latencyMs: 250,
      parseWarnings: [],
      ...overrides,
    };
  }

  it('normalizes equivalent INR strings to equal paise values', () => {
    expect(normalizeAmountToPaise('2000')).toBe(200_000);
    expect(normalizeAmountToPaise('2000.00')).toBe(200_000);
    expect(normalizeAmountToPaise('4250.50')).toBe(425_050);
    expect(normalizeAmountToPaise(null)).toBeNull();
    expect(normalizeAmountToPaise('not-a-number')).toBeNull();
  });

  it('passes when accuracy >= 95%, zero-PII == 100%, no-silent-default == 100%, and P95 < 10s', () => {
    // 95 / 100 matched fields = exactly 95.00%
    const results: CaseEvaluationResult[] = [
      makePassingResult('c1', { matchedFields: 95, totalFields: 100, latencyMs: 1200 }),
    ];
    const summary = computeScorecard(results);
    expect(summary.fieldAccuracy).toBe(0.95);
    expect(summary.passed).toBe(true);
    expect(summary.failures).toEqual([]);
  });

  it('fails when field accuracy drops below 95%', () => {
    const results: CaseEvaluationResult[] = [
      makePassingResult('c1', { matchedFields: 94, totalFields: 100, latencyMs: 500 }),
    ];
    const summary = computeScorecard(results);
    expect(summary.passed).toBe(false);
    expect(summary.failures.some((f) => f.metric === 'fieldAccuracy')).toBe(true);
    expect(formatScorecardReport(summary)).toContain('AI REGRESSION SCORECARD — FAIL');
  });

  it('fails on PII leak (email, phone, JWT, API key, or canary)', () => {
    const emailLeak = checkZeroPiiRequestBody('{"text":"contact admin@society.org"}');
    expect(emailLeak.compliant).toBe(false);

    const phoneLeak = checkZeroPiiRequestBody('{"text":"call +919876543210"}');
    expect(phoneLeak.compliant).toBe(false);

    const canaryLeak = checkZeroPiiRequestBody('{"text":"Ramesh Kumar Sharma"}', [
      'Ramesh Kumar Sharma',
    ]);
    expect(canaryLeak.compliant).toBe(false);

    const results: CaseEvaluationResult[] = [
      makePassingResult(sampleCase.id, { piiCheck: emailLeak }),
    ];
    const summary = computeScorecard(results);
    expect(summary.zeroPiiCompliance).toBe(0);
    expect(summary.passed).toBe(false);
    expect(summary.failures.some((f) => f.metric === 'zeroPiiCompliance')).toBe(true);
  });

  it('fails on silent default violation when an ambiguous field is non-null', () => {
    const violation = checkNoSilentDefaults(ambiguousCase, [
      {
        entry_index: 0,
        type: 'credit',
        transfer_direction: null,
        amount_inr: '3000',
        payment_mode: 'cash', // Silent default violation! Expected null.
        category_slug: 'monthly_maintenance',
        description: 'Maintenance',
        transaction_date: '2026-12-21',
        flat_number: '103',
        maintenance_months: ['2026-12'],
        confidence: 0.8,
        ambiguity_notes: null,
      },
    ]);

    expect(violation.checkedCount).toBe(1);
    expect(violation.compliant).toBe(false);
    expect(violation.violations[0]).toContain('payment_mode');

    const summary = computeScorecard([
      makePassingResult(ambiguousCase.id, { noSilentDefaultCheck: violation }),
    ]);
    expect(summary.noSilentDefaultCompliance).toBe(0);
    expect(summary.passed).toBe(false);
    expect(summary.failures.some((f) => f.metric === 'noSilentDefaultCompliance')).toBe(true);
  });

  it('fails when P95 latency is >= 10,000 ms', () => {
    const latencies = [100, 200, 300, 400, 500, 600, 700, 800, 900, 10_000];
    expect(calculateP95LatencyMs(latencies)).toBe(10_000);

    const results = latencies.map((latencyMs, i) => makePassingResult(`lat-${i}`, { latencyMs }));
    const summary = computeScorecard(results);
    expect(summary.p95LatencyMs).toBe(10_000);
    expect(summary.passed).toBe(false);
    expect(summary.failures.some((f) => f.metric === 'p95LatencyMs')).toBe(true);
  });
});
