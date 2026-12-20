import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseWithGeminiFlash } from '@/lib/ai/gemini-parser';
import { GeminiParseError, type GeminiParseSuccessResult } from '@/lib/ai/gemini-parser-types';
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
const DEFAULT_INTER_CASE_DELAY_MS = 6_500;
const MAX_RATE_LIMIT_RETRIES = 3;
const RATE_LIMIT_BASE_BACKOFF_MS = 15_000;

function resolveInterCaseDelayMs(): number {
  const raw = process.env.AI_LIVE_DELAY_MS?.trim();
  if (!raw) {
    return DEFAULT_INTER_CASE_DELAY_MS;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_INTER_CASE_DELAY_MS;
}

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
    const interCaseDelayMs = resolveInterCaseDelayMs();
    const results: CaseEvaluationResult[] = [];

    const filterId = process.env.AI_LIVE_CASE_ID?.trim();
    const casesToRun = filterId
      ? ALL_GOLDEN_CASES.filter((c) => c.id === filterId)
      : ALL_GOLDEN_CASES;
    if (casesToRun.length === 0) {
      throw new Error(`AI_LIVE_CASE_ID="${filterId}" matched no golden cases.`);
    }

    for (let idx = 0; idx < casesToRun.length; idx += 1) {
      const evalCase = casesToRun[idx]!;
      if (idx > 0 && interCaseDelayMs > 0) {
        await sleep(interCaseDelayMs);
      }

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

      let parsed: GeminiParseSuccessResult | null = null;
      for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt += 1) {
        try {
          parsed = await parseWithGeminiFlash(ctx, {
            apiKey,
            fetchImpl: observingFetch,
          });
          break;
        } catch (err) {
          const isRateLimited =
            err instanceof GeminiParseError && (err.statusCode === 429 || err.statusCode === 503);
          if (!isRateLimited || attempt === MAX_RATE_LIMIT_RETRIES) {
            throw err;
          }
          const backoffMs = RATE_LIMIT_BASE_BACKOFF_MS * (attempt + 1);
          console.info(
            `[${idx + 1}/${ALL_GOLDEN_CASES.length}] ${evalCase.id}: HTTP ${err.statusCode} rate-limited, backing off ${backoffMs}ms (retry ${attempt + 1}/${MAX_RATE_LIMIT_RETRIES})`,
          );
          await sleep(backoffMs);
        }
      }

      if (!parsed) {
        throw new Error(`Unexpected empty parse result for case ${evalCase.id}`);
      }

      const caseResult = evaluateGoldenCase({
        evalCase,
        actualEntries: parsed.entries,
        serializedRequestBody: capturedRequestBody,
        latencyMs: parsed.latency_ms,
        parseWarnings: parsed.parse_warnings,
      });
      results.push(caseResult);
      console.info(
        `[${idx + 1}/${ALL_GOLDEN_CASES.length}] ${evalCase.id} (${evalCase.inputMode}): ` +
          `${caseResult.matchedFields}/${caseResult.totalFields} fields, ` +
          `${parsed.latency_ms}ms, model=${parsed.model_name}` +
          (caseResult.mismatches.length > 0
            ? ` | mismatches: ${caseResult.mismatches.map((m) => `${m.field}(exp=${String(m.expected)},act=${String(m.actual)})`).join('; ')}`
            : ''),
      );
    }

    const summary = computeScorecard(results, DEFAULT_SCORECARD_THRESHOLDS);
    console.info(`\n${formatScorecardReport(summary)}\n`);

    if (!filterId) {
      expect(summary.totalCases).toBe(ALL_GOLDEN_CASES.length);
      expect(summary.textCases).toBe(GOLDEN_TEXT_CASES.length);
      expect(summary.audioCases).toBe(GOLDEN_AUDIO_CASES.length);
    }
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
