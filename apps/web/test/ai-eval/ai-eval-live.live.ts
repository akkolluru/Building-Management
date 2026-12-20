import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseWithGeminiFlash } from '@/lib/ai/gemini-parser';
import {
  ALL_GOLDEN_CASES,
  buildEvalParseContext,
  GOLDEN_AUDIO_CASES,
  GOLDEN_TEXT_CASES,
} from './golden-cases';
import {
  computeScorecard,
  DEFAULT_SCORECARD_THRESHOLDS,
  evaluateGoldenCase,
  formatScorecardReport,
  type CaseEvaluationResult,
} from './scorecard';

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = resolve(CURRENT_DIR, 'fixtures');

function requireGeminiApiKey(): string {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      [
        'Missing GEMINI_API_KEY environment variable for live AI evaluation.',
        'Export a valid Gemini API key and re-run:',
        '  GEMINI_API_KEY=... pnpm --filter @repo/web test:ai-live',
      ].join('\n'),
    );
  }
  return apiKey;
}

function loadAudioFixtureBase64(fixtureFile: string): string {
  return readFileSync(resolve(FIXTURES_DIR, fixtureFile)).toString('base64');
}

describe('Live Gemini AI Regression Suite (test:ai-live)', () => {
  it('evaluates all >= 25 text cases and >= 5 M4A audio clips against live Gemini Flash', async () => {
    const apiKey = requireGeminiApiKey();
    const results: CaseEvaluationResult[] = [];

    for (const evalCase of ALL_GOLDEN_CASES) {
      const audioBase64 =
        evalCase.inputMode === 'voice'
          ? loadAudioFixtureBase64(evalCase.audioFixtureFile!)
          : undefined;
      const ctx = buildEvalParseContext(evalCase, audioBase64);

      let capturedRequestBody = '';
      const observingFetch: typeof fetch = async (input, init) => {
        capturedRequestBody = typeof init?.body === 'string' ? init.body : '';
        return fetch(input, init);
      };

      const parsed = await parseWithGeminiFlash(ctx, {
        apiKey,
        fetchImpl: observingFetch,
      });

      const caseResult = evaluateGoldenCase({
        evalCase,
        actualEntries: parsed.entries,
        serializedRequestBody: capturedRequestBody,
        latencyMs: parsed.latency_ms,
        parseWarnings: parsed.parse_warnings,
      });
      results.push(caseResult);
    }

    const summary = computeScorecard(results, DEFAULT_SCORECARD_THRESHOLDS);
    console.info(`\n${formatScorecardReport(summary)}\n`);

    expect(summary.totalCases).toBe(ALL_GOLDEN_CASES.length);
    expect(summary.textCases).toBe(GOLDEN_TEXT_CASES.length);
    expect(summary.audioCases).toBe(GOLDEN_AUDIO_CASES.length);
    expect(summary.fieldAccuracy).toBeGreaterThanOrEqual(
      DEFAULT_SCORECARD_THRESHOLDS.minFieldAccuracy,
    );
    expect(summary.zeroPiiCompliance).toBe(DEFAULT_SCORECARD_THRESHOLDS.minZeroPiiCompliance);
    expect(summary.noSilentDefaultCompliance).toBe(
      DEFAULT_SCORECARD_THRESHOLDS.minNoSilentDefaultCompliance,
    );
    expect(summary.p95LatencyMs).toBeLessThan(DEFAULT_SCORECARD_THRESHOLDS.maxP95LatencyMs);
    expect(summary.passed).toBe(true);
  });
});
