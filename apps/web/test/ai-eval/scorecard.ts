import { parseInrStringToPaise } from '@repo/shared';
import type { ParsedEntryDto } from '@repo/shared';
import type {
  ExpectedEntry,
  GoldenCaseCategory,
  GoldenEvalCase,
  ScoredEntryField,
} from './golden-cases';

export const SCORED_ENTRY_FIELDS: readonly ScoredEntryField[] = [
  'type',
  'amount_inr',
  'payment_mode',
  'flat_number',
  'category_slug',
  'transaction_date',
  'transfer_direction',
] as const;

export interface ScorecardThresholds {
  readonly minFieldAccuracy: number;
  readonly minZeroPiiCompliance: number;
  readonly minNoSilentDefaultCompliance: number;
  readonly maxP95LatencyMs: number;
}

export const DEFAULT_SCORECARD_THRESHOLDS: ScorecardThresholds = {
  minFieldAccuracy: 0.95,
  minZeroPiiCompliance: 1.0,
  minNoSilentDefaultCompliance: 1.0,
  maxP95LatencyMs: 10_000,
} as const;

export interface FieldMismatch {
  readonly entryIndex: number;
  readonly field: ScoredEntryField | 'entry_count';
  readonly expected: string | number | null;
  readonly actual: string | number | null;
}

export interface PiiCheckResult {
  readonly compliant: boolean;
  readonly violations: readonly string[];
}

export interface NoSilentDefaultCheckResult {
  readonly checkedCount: number;
  readonly compliant: boolean;
  readonly violations: readonly string[];
}

export interface CaseEvaluationResult {
  readonly caseId: string;
  readonly category: GoldenCaseCategory;
  readonly inputMode: 'text' | 'voice';
  readonly matchedFields: number;
  readonly totalFields: number;
  readonly entryCountMatched: boolean;
  readonly mismatches: readonly FieldMismatch[];
  readonly piiCheck: PiiCheckResult;
  readonly noSilentDefaultCheck: NoSilentDefaultCheckResult;
  readonly latencyMs: number;
  readonly parseWarnings: readonly string[];
}

export interface ScorecardThresholdFailure {
  readonly metric: 'fieldAccuracy' | 'zeroPiiCompliance' | 'noSilentDefaultCompliance' | 'p95LatencyMs';
  readonly message: string;
}

export interface ScorecardSummary {
  readonly totalCases: number;
  readonly textCases: number;
  readonly audioCases: number;
  readonly matchedFields: number;
  readonly totalFields: number;
  readonly fieldAccuracy: number;
  readonly piiCompliantCases: number;
  readonly zeroPiiCompliance: number;
  readonly noSilentDefaultCheckedCases: number;
  readonly noSilentDefaultCompliantCases: number;
  readonly noSilentDefaultCompliance: number;
  readonly p95LatencyMs: number;
  readonly maxLatencyMs: number;
  readonly thresholds: ScorecardThresholds;
  readonly failures: readonly ScorecardThresholdFailure[];
  readonly passed: boolean;
  readonly caseResults: readonly CaseEvaluationResult[];
}

const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const INDIAN_PHONE_PATTERN = /(?:\+91[\s-]?)?[6-9]\d{9}\b/;
const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/i;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/;
const GOOGLE_API_KEY_PATTERN = /\bAIza[0-9A-Za-z\-_]{20,}\b/;

/**
 * Parses an INR decimal string to integer paise for canonical numeric equality
 * (e.g. "2000" === "2000.00"). Returns null when input is null or unparseable.
 */
export function normalizeAmountToPaise(amountInr: string | null): number | null {
  if (amountInr === null) {
    return null;
  }
  try {
    return parseInrStringToPaise(amountInr);
  } catch {
    return null;
  }
}

/**
 * Verifies a serialized Gemini request payload contains zero PII (emails, phones,
 * auth tokens, API keys, or explicit canary strings).
 * Strips base64 audio payloads before regex scanning to avoid false positives on random binary bytes.
 */
export function checkZeroPiiRequestBody(
  serializedBody: string,
  forbiddenCanaries: readonly string[] = [],
): PiiCheckResult {
  const sanitizedForScan = stripInlineAudioBase64(serializedBody);
  const violations: string[] = [];

  for (const canary of forbiddenCanaries) {
    const trimmed = canary.trim();
    if (trimmed.length > 0 && sanitizedForScan.includes(trimmed)) {
      violations.push(`Forbidden PII canary found in request body: "${trimmed}"`);
    }
  }

  if (EMAIL_PATTERN.test(sanitizedForScan)) {
    violations.push('Email address pattern detected in Gemini request body.');
  }
  if (INDIAN_PHONE_PATTERN.test(sanitizedForScan)) {
    violations.push('Indian phone number pattern detected in Gemini request body.');
  }
  if (BEARER_TOKEN_PATTERN.test(sanitizedForScan)) {
    violations.push('Bearer auth token detected in Gemini request body.');
  }
  if (JWT_PATTERN.test(sanitizedForScan)) {
    violations.push('JWT token detected in Gemini request body.');
  }
  if (GOOGLE_API_KEY_PATTERN.test(sanitizedForScan)) {
    violations.push('Google API key detected in Gemini request body.');
  }
  if (sanitizedForScan.toLowerCase().includes('x-goog-api-key')) {
    violations.push('x-goog-api-key header leaked into Gemini request body.');
  }

  return {
    compliant: violations.length === 0,
    violations,
  };
}

function stripInlineAudioBase64(serializedBody: string): string {
  try {
    const parsed: unknown = JSON.parse(serializedBody);
    const cloned = redactInlineData(parsed);
    return JSON.stringify(cloned);
  } catch {
    return serializedBody;
  }
}

function redactInlineData(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => redactInlineData(item));
  }
  if (typeof node !== 'object' || node === null) {
    return node;
  }
  const record = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === 'inlineData' && typeof value === 'object' && value !== null) {
      const inlineRecord = value as Record<string, unknown>;
      out[key] = {
        ...inlineRecord,
        data: '<redacted-audio-base64>',
      };
      continue;
    }
    out[key] = redactInlineData(value);
  }
  return out;
}

function compareField(
  field: ScoredEntryField,
  expected: ExpectedEntry,
  actual: ParsedEntryDto | undefined,
): { matched: boolean; expectedVal: string | number | null; actualVal: string | number | null } {
  if (!actual) {
    return {
      matched: false,
      expectedVal: expected[field],
      actualVal: null,
    };
  }

  if (field === 'amount_inr') {
    const expectedPaise = normalizeAmountToPaise(expected.amount_inr);
    const actualPaise = normalizeAmountToPaise(actual.amount_inr);
    return {
      matched: expectedPaise === actualPaise,
      expectedVal: expectedPaise,
      actualVal: actualPaise,
    };
  }

  const expectedVal = expected[field];
  const actualVal = actual[field];
  return {
    matched: expectedVal === actualVal,
    expectedVal,
    actualVal,
  };
}

/**
 * Verifies that every field designated as ambiguous/must-remain-null stayed strictly `null`.
 */
export function checkNoSilentDefaults(
  evalCase: GoldenEvalCase,
  actualEntries: readonly ParsedEntryDto[],
): NoSilentDefaultCheckResult {
  const rules = evalCase.mustRemainNullFields ?? [];
  if (rules.length === 0) {
    return { checkedCount: 0, compliant: true, violations: [] };
  }

  const violations: string[] = [];
  let checkedCount = 0;

  for (const rule of rules) {
    const entry = actualEntries[rule.entryIndex];
    for (const field of rule.fields) {
      checkedCount += 1;
      if (!entry) {
        violations.push(
          `Entry #${rule.entryIndex} missing when checking must-remain-null field "${field}".`,
        );
        continue;
      }
      const actualValue = entry[field];
      if (actualValue !== null) {
        violations.push(
          `Silent default detected on entry #${rule.entryIndex}.${field}: expected null, got "${String(actualValue)}".`,
        );
      }
    }
  }

  return {
    checkedCount,
    compliant: violations.length === 0,
    violations,
  };
}

/**
 * Evaluates a single golden case's parsed entries, PII compliance, no-silent-default compliance,
 * and latency.
 */
export function evaluateGoldenCase(params: {
  readonly evalCase: GoldenEvalCase;
  readonly actualEntries: readonly ParsedEntryDto[];
  readonly serializedRequestBody: string;
  readonly latencyMs: number;
  readonly parseWarnings: readonly string[];
  readonly forbiddenCanaries?: readonly string[];
}): CaseEvaluationResult {
  const { evalCase, actualEntries, serializedRequestBody, latencyMs, parseWarnings } = params;
  const mismatches: FieldMismatch[] = [];

  // Score entry count (1 point) + 7 fields per expected entry.
  const entryCountMatched = actualEntries.length === evalCase.expectedEntries.length;
  let totalFields = 1;
  let matchedFields = entryCountMatched ? 1 : 0;

  if (!entryCountMatched) {
    mismatches.push({
      entryIndex: -1,
      field: 'entry_count',
      expected: evalCase.expectedEntries.length,
      actual: actualEntries.length,
    });
  }

  for (let i = 0; i < evalCase.expectedEntries.length; i += 1) {
    const expected = evalCase.expectedEntries[i]!;
    const actual = actualEntries[i];
    for (const field of SCORED_ENTRY_FIELDS) {
      totalFields += 1;
      const cmp = compareField(field, expected, actual);
      if (cmp.matched) {
        matchedFields += 1;
      } else {
        mismatches.push({
          entryIndex: i,
          field,
          expected: cmp.expectedVal,
          actual: cmp.actualVal,
        });
      }
    }
  }

  const piiCheck = checkZeroPiiRequestBody(serializedRequestBody, params.forbiddenCanaries);
  const noSilentDefaultCheck = checkNoSilentDefaults(evalCase, actualEntries);

  return {
    caseId: evalCase.id,
    category: evalCase.category,
    inputMode: evalCase.inputMode,
    matchedFields,
    totalFields,
    entryCountMatched,
    mismatches,
    piiCheck,
    noSilentDefaultCheck,
    latencyMs,
    parseWarnings,
  };
}

/**
 * Nearest-rank P95 percentile calculator for latency in milliseconds.
 */
export function calculateP95LatencyMs(latenciesMs: readonly number[]): number {
  if (latenciesMs.length === 0) {
    return 0;
  }
  const sorted = [...latenciesMs].sort((a, b) => a - b);
  const rankIndex = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(0.95 * sorted.length) - 1),
  );
  return sorted[rankIndex]!;
}

/**
 * Aggregates per-case evaluation results into an overall scorecard and evaluates
 * all release gate thresholds.
 */
export function computeScorecard(
  caseResults: readonly CaseEvaluationResult[],
  thresholds: ScorecardThresholds = DEFAULT_SCORECARD_THRESHOLDS,
): ScorecardSummary {
  const totalCases = caseResults.length;
  const textCases = caseResults.filter((r) => r.inputMode === 'text').length;
  const audioCases = caseResults.filter((r) => r.inputMode === 'voice').length;

  let matchedFields = 0;
  let totalFields = 0;
  let piiCompliantCases = 0;
  let noSilentDefaultCheckedCases = 0;
  let noSilentDefaultCompliantCases = 0;
  let maxLatencyMs = 0;
  const latencies: number[] = [];

  for (const res of caseResults) {
    matchedFields += res.matchedFields;
    totalFields += res.totalFields;
    if (res.piiCheck.compliant) {
      piiCompliantCases += 1;
    }
    if (res.noSilentDefaultCheck.checkedCount > 0) {
      noSilentDefaultCheckedCases += 1;
      if (res.noSilentDefaultCheck.compliant) {
        noSilentDefaultCompliantCases += 1;
      }
    }
    latencies.push(res.latencyMs);
    if (res.latencyMs > maxLatencyMs) {
      maxLatencyMs = res.latencyMs;
    }
  }

  const fieldAccuracy = totalFields === 0 ? 0 : matchedFields / totalFields;
  const zeroPiiCompliance = totalCases === 0 ? 0 : piiCompliantCases / totalCases;
  const noSilentDefaultCompliance =
    noSilentDefaultCheckedCases === 0
      ? 1
      : noSilentDefaultCompliantCases / noSilentDefaultCheckedCases;
  const p95LatencyMs = calculateP95LatencyMs(latencies);

  const failures: ScorecardThresholdFailure[] = [];

  if (fieldAccuracy < thresholds.minFieldAccuracy) {
    failures.push({
      metric: 'fieldAccuracy',
      message: `Field accuracy ${(fieldAccuracy * 100).toFixed(2)}% is below threshold ${(thresholds.minFieldAccuracy * 100).toFixed(2)}%.`,
    });
  }
  if (zeroPiiCompliance < thresholds.minZeroPiiCompliance) {
    failures.push({
      metric: 'zeroPiiCompliance',
      message: `Zero-PII compliance ${(zeroPiiCompliance * 100).toFixed(2)}% is below threshold ${(thresholds.minZeroPiiCompliance * 100).toFixed(2)}%.`,
    });
  }
  if (noSilentDefaultCompliance < thresholds.minNoSilentDefaultCompliance) {
    failures.push({
      metric: 'noSilentDefaultCompliance',
      message: `No-silent-default compliance ${(noSilentDefaultCompliance * 100).toFixed(2)}% is below threshold ${(thresholds.minNoSilentDefaultCompliance * 100).toFixed(2)}%.`,
    });
  }
  if (p95LatencyMs >= thresholds.maxP95LatencyMs) {
    failures.push({
      metric: 'p95LatencyMs',
      message: `P95 latency ${p95LatencyMs}ms met or exceeded limit ${thresholds.maxP95LatencyMs}ms.`,
    });
  }

  return {
    totalCases,
    textCases,
    audioCases,
    matchedFields,
    totalFields,
    fieldAccuracy,
    piiCompliantCases,
    zeroPiiCompliance,
    noSilentDefaultCheckedCases,
    noSilentDefaultCompliantCases,
    noSilentDefaultCompliance,
    p95LatencyMs,
    maxLatencyMs,
    thresholds,
    failures,
    passed: failures.length === 0,
    caseResults,
  };
}

/**
 * Formats a human-readable scorecard summary for CI logs and live eval output.
 */
export function formatScorecardReport(summary: ScorecardSummary): string {
  const lines: string[] = [
    '============================================================',
    `AI REGRESSION SCORECARD — ${summary.passed ? 'PASS' : 'FAIL'}`,
    '============================================================',
    `Cases Evaluated        : ${summary.totalCases} (${summary.textCases} text, ${summary.audioCases} audio)`,
    `Field Accuracy         : ${(summary.fieldAccuracy * 100).toFixed(2)}% (${summary.matchedFields}/${summary.totalFields}) [threshold >= ${(summary.thresholds.minFieldAccuracy * 100).toFixed(0)}%]`,
    `Zero-PII Compliance    : ${(summary.zeroPiiCompliance * 100).toFixed(2)}% (${summary.piiCompliantCases}/${summary.totalCases}) [threshold == 100%]`,
    `No-Silent-Defaults     : ${(summary.noSilentDefaultCompliance * 100).toFixed(2)}% (${summary.noSilentDefaultCompliantCases}/${summary.noSilentDefaultCheckedCases}) [threshold == 100%]`,
    `P95 Latency            : ${summary.p95LatencyMs} ms (max ${summary.maxLatencyMs} ms) [threshold < ${summary.thresholds.maxP95LatencyMs} ms]`,
  ];

  const failingCases = summary.caseResults.filter(
    (c) => c.mismatches.length > 0 || !c.piiCheck.compliant || !c.noSilentDefaultCheck.compliant,
  );

  if (failingCases.length > 0) {
    lines.push('------------------------------------------------------------');
    lines.push(`Case Diagnostics (${failingCases.length} case(s) with issues):`);
    for (const c of failingCases) {
      lines.push(`- [${c.caseId}] (${c.category}, ${c.inputMode})`);
      for (const m of c.mismatches) {
        lines.push(
          `    mismatch entry#${m.entryIndex}.${m.field}: expected=${String(m.expected)} actual=${String(m.actual)}`,
        );
      }
      for (const v of c.piiCheck.violations) {
        lines.push(`    pii violation: ${v}`);
      }
      for (const v of c.noSilentDefaultCheck.violations) {
        lines.push(`    silent-default violation: ${v}`);
      }
    }
  }

  if (summary.failures.length > 0) {
    lines.push('------------------------------------------------------------');
    lines.push('Threshold Failures:');
    for (const f of summary.failures) {
      lines.push(`  * ${f.metric}: ${f.message}`);
    }
  }

  lines.push('============================================================');
  return lines.join('\n');
}
