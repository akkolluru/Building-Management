import type { AiInputMode, CategoryKind, ParsedEntryDto } from '@repo/shared';

export interface GeminiCategoryCatalogItem {
  slug: string;
  kind: CategoryKind;
}

/**
 * Zero-PII context passed to Gemini Flash.
 * Strictly contains flat numbers and active category slugs — never resident names, emails, or phones.
 */
export interface GeminiParseContext {
  inputMode: AiInputMode;
  rawTextInput?: string;
  audioBase64?: string;
  audioMimeType?: 'audio/mp4';
  referenceDateIst: string;
  referenceWeekdayIst: string;
  openingBalanceDate: string;
  todayIst: string;
  flatNumbers: readonly string[];
  activeCategories: readonly GeminiCategoryCatalogItem[];
}

export interface GeminiParseSuccessResult {
  transcript: string;
  parse_warnings: string[];
  entries: ParsedEntryDto[];
  raw_ai_response: Record<string, unknown>;
  model_name: string;
  latency_ms: number;
}

export interface GeminiParseOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  apiKey?: string;
  primaryModel?: string;
  fallbackModel?: string;
}

export class GeminiParseError extends Error {
  readonly statusCode: number;
  readonly modelName: string | null;
  readonly latencyMs: number;

  constructor(
    message: string,
    options: { statusCode: number; modelName: string | null; latencyMs: number },
  ) {
    super(message);
    this.name = 'GeminiParseError';
    this.statusCode = options.statusCode;
    this.modelName = options.modelName;
    this.latencyMs = options.latencyMs;
  }
}
