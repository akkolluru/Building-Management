import 'server-only';

import {
  AI_RATE_LIMIT_PER_DAY,
  AI_RATE_LIMIT_PER_MINUTE,
  addDaysIsoDate,
  type AiParseStatus,
  type CategoryKind,
  getIstWeekday,
  getTodayIst,
  MAX_AI_ENTRIES,
  MAX_VOICE_BYTES,
  ParsedEntrySchema,
  type ParseEntryRequestDto,
  type ParseEntryResponseDto,
  ParseEntryResponseSchema,
  STORAGE_OBJECT_NOT_FOUND,
  SYSTEM_CATEGORY_SLUGS,
} from '@repo/shared';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { parseWithGeminiFlash } from '@/lib/ai/gemini-parser';
import {
  type GeminiCategoryCatalogItem,
  type GeminiParseContext,
  GeminiParseError,
} from '@/lib/ai/gemini-parser-types';
import {
  type ApiAuthenticatedUser,
  createConcurrencyGate,
  createSlidingWindowRateLimiter,
} from '@/lib/api-auth';
import { createAiParseLogViaServiceRole } from '@/lib/supabase/service-role';

const VOICE_NOTES_BUCKET = 'voice-notes';
const RATE_LIMIT_MINUTE_WINDOW_MS = 60_000;
const MP4_FTYP_MIN_BYTES = 12;
const MAX_CONCURRENT_PARSES_PER_USER = 2;

const parseEntryConcurrencyGate = createConcurrencyGate(MAX_CONCURRENT_PARSES_PER_USER);
const parseEntryBurstLimiter = createSlidingWindowRateLimiter({
  maxRequests: AI_RATE_LIMIT_PER_MINUTE,
  windowMs: RATE_LIMIT_MINUTE_WINDOW_MS,
  maxKeys: 5_000,
});
let enableBurstLimiterInTest = false;

/**
 * Resets in-memory concurrency and burst-rate-limit guards between unit tests.
 */
export function resetParseEntryGuardsForTest(options?: {
  enableBurstLimiterInTest?: boolean;
}): void {
  parseEntryConcurrencyGate.reset();
  parseEntryBurstLimiter.reset();
  enableBurstLimiterInTest = options?.enableBurstLimiterInTest ?? false;
}

const StoredRawAiResponseSchema = z.object({
  entries: z.array(ParsedEntrySchema).min(1).max(MAX_AI_ENTRIES),
  parse_warnings: z.array(z.string()).default([]),
});

interface AppSettingsDateRow {
  opening_balance_date: string;
}

interface ExistingAiParseLogRow {
  id: string;
  status: AiParseStatus;
  transcript: string | null;
  raw_ai_response: unknown;
  skipped_entry_indices: number[] | null;
}

interface ConfirmedTransactionIndexRow {
  ai_parse_entry_index: number | null;
}

interface FlatNumberRow {
  flat_number: string;
}

interface ActiveCategoryRow {
  slug: string;
  kind: CategoryKind;
}

export interface ParseEntryErrorBody {
  error: string;
  code?: string;
}

export type OrchestrateParseEntryResult =
  | {
      status: 200;
      body: ParseEntryResponseDto;
      headers?: Record<string, string>;
    }
  | {
      status: 400 | 403 | 409 | 413 | 422 | 429 | 500 | 502 | 504;
      body: ParseEntryErrorBody;
      headers?: Record<string, string>;
    };

export interface OrchestrateParseEntryInput {
  supabase: SupabaseClient;
  user: ApiAuthenticatedUser;
  payload: ParseEntryRequestDto;
  now?: Date;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeEntryIndices(values: readonly unknown[]): number[] {
  const unique = new Set<number>();
  for (const val of values) {
    if (typeof val === 'number' && Number.isInteger(val) && val >= 0 && val < MAX_AI_ENTRIES) {
      unique.add(val);
    }
  }
  return Array.from(unique).sort((a, b) => a - b);
}

function hasMp4FtypMagicBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < MP4_FTYP_MIN_BYTES) {
    return false;
  }
  return (
    bytes[4] === 0x66 && // 'f'
    bytes[5] === 0x74 && // 't'
    bytes[6] === 0x79 && // 'y'
    bytes[7] === 0x70 // 'p'
  );
}

function isStorageNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const record = error as {
    status?: unknown;
    statusCode?: unknown;
    message?: unknown;
  };

  if (record.status === 404 || record.statusCode === 404 || record.statusCode === '404') {
    return true;
  }

  if (typeof record.message === 'string') {
    return /not[\s_-]*found|no such/i.test(record.message);
  }

  return false;
}

function extractErrorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') {
      return code;
    }
  }
  return undefined;
}

function computeIstDayBoundsUtc(
  todayIst: string,
  tomorrowIst: string,
): {
  startOfTodayIstUtc: string;
  startOfTomorrowIstUtc: string;
} {
  return {
    startOfTodayIstUtc: new Date(`${todayIst}T00:00:00+05:30`).toISOString(),
    startOfTomorrowIstUtc: new Date(`${tomorrowIst}T00:00:00+05:30`).toISOString(),
  };
}

/**
 * Orchestrates `POST /api/parse-entry`:
 * 1. Validates and clamps `reference_date_ist` against `[opening_balance_date, today_ist + 1d]`.
 * 2. Performs idempotency-first replay on `(created_by, client_request_id)` before rate limits or AI calls.
 * 3. Enforces DB-backed rolling 60s and IST calendar-day rate limits across all parse log statuses.
 * 4. Validates voice ownership, downloads M4A from private `voice-notes` bucket, enforces <= 2 MB and `ftyp` magic bytes.
 * 5. Fetches zero-PII flat numbers + active categories, calls Gemini Flash, and persists via `service_role` Site 3.
 */
export async function orchestrateParseEntry(
  input: OrchestrateParseEntryInput,
): Promise<OrchestrateParseEntryResult> {
  const { supabase, user, payload } = input;
  const now = input.now ?? new Date();

  // 0. Per-user concurrency gate before any DB lookup to block concurrent replay floods
  const releaseConcurrency = parseEntryConcurrencyGate.tryAcquire(user.id);
  if (!releaseConcurrency) {
    return {
      status: 429,
      headers: { 'Retry-After': '5' },
      body: {
        error: 'Too many concurrent AI parse requests in flight. Please wait and retry.',
        code: 'CONCURRENCY_LIMIT',
      },
    };
  }

  try {
    // 1. Fetch opening_balance_date and validate/clamp reference_date_ist (+1d skew clamp)
    const { data: settingsRow, error: settingsError } = await supabase
      .from('app_settings')
      .select('opening_balance_date')
      .limit(1)
      .maybeSingle<AppSettingsDateRow>();

    if (settingsError || !settingsRow?.opening_balance_date) {
      return {
        status: 500,
        body: { error: 'Failed to load application accounting settings.' },
      };
    }

    const openingBalanceDate = settingsRow.opening_balance_date;
    const todayIst = getTodayIst(now);
    const tomorrowIst = addDaysIsoDate(todayIst, 1);

    if (payload.reference_date_ist < openingBalanceDate) {
      return {
        status: 400,
        body: {
          error: `reference_date_ist cannot be earlier than opening_balance_date (${openingBalanceDate}).`,
        },
      };
    }

    if (payload.reference_date_ist > tomorrowIst) {
      return {
        status: 400,
        body: {
          error: `reference_date_ist cannot be more than 1 day ahead of current IST date (${todayIst}).`,
        },
      };
    }

    const clampedReferenceDate =
      payload.reference_date_ist > todayIst ? todayIst : payload.reference_date_ist;
    const referenceWeekdayIst = getIstWeekday(clampedReferenceDate);

    // 2. Idempotency-First Replay BEFORE rate-limiting, Storage download, or Gemini call
    const { data: existingLog, error: existingLogError } = await supabase
      .from('ai_parse_logs')
      .select('id, status, transcript, raw_ai_response, skipped_entry_indices')
      .eq('created_by', user.id)
      .eq('client_request_id', payload.client_request_id)
      .maybeSingle<ExistingAiParseLogRow>();

    if (existingLogError) {
      return {
        status: 500,
        body: { error: 'Failed to check existing parse log for idempotency.' },
      };
    }

    if (existingLog) {
      if (existingLog.status === 'failed' || existingLog.status === 'discarded') {
        return {
          status: 409,
          body: {
            error:
              'This parse request is in a terminal state. Retry with a new client_request_id to parse again.',
            code: 'PARSE_LOG_TERMINAL',
          },
        };
      }

      const { data: confirmedRows, error: confirmedError } = await supabase
        .from('transactions')
        .select('ai_parse_entry_index')
        .eq('ai_parse_log_id', existingLog.id)
        .is('deleted_at', null)
        .returns<ConfirmedTransactionIndexRow[]>();

      if (confirmedError) {
        return {
          status: 500,
          body: { error: 'Failed to load confirmed entry indices for parse log replay.' },
        };
      }

      const storedPayload = StoredRawAiResponseSchema.safeParse(existingLog.raw_ai_response);
      if (!storedPayload.success) {
        return {
          status: 500,
          body: { error: 'Stored AI parse response is corrupted or unreadable.' },
        };
      }

      const confirmedEntryIndices = normalizeEntryIndices(
        (confirmedRows ?? []).map((row) => row.ai_parse_entry_index),
      );
      const skippedEntryIndices = normalizeEntryIndices(existingLog.skipped_entry_indices ?? []);

      const replayBody: ParseEntryResponseDto = {
        ai_parse_log_id: existingLog.id,
        transcript: existingLog.transcript ?? '',
        parse_warnings: storedPayload.data.parse_warnings,
        entries: storedPayload.data.entries,
        confirmed_entry_indices: confirmedEntryIndices,
        skipped_entry_indices: skippedEntryIndices,
      };

      const validatedReplay = ParseEntryResponseSchema.safeParse(replayBody);
      if (!validatedReplay.success) {
        return {
          status: 500,
          body: { error: 'Stored AI parse replay response failed schema validation.' },
        };
      }

      return {
        status: 200,
        body: validatedReplay.data,
      };
    }

    // 2b. Pre-download/pre-Gemini sliding-window burst limiter
    if (process.env.NODE_ENV !== 'test' || enableBurstLimiterInTest) {
      const burstCheck = parseEntryBurstLimiter.check(user.id);
      if (!burstCheck.allowed) {
        return {
          status: 429,
          headers: { 'Retry-After': String(burstCheck.retryAfterSec) },
          body: {
            error: `Rate limit exceeded: maximum ${AI_RATE_LIMIT_PER_MINUTE} AI parse requests per minute.`,
            code: 'RATE_LIMIT_MINUTE',
          },
        };
      }
    }

    // 3. DB-Backed Rate Limits (rolling 60s + current IST calendar day, counting ALL statuses)
    const oneMinuteAgoIso = new Date(now.getTime() - RATE_LIMIT_MINUTE_WINDOW_MS).toISOString();
    const { count: minuteCount, error: minuteCountError } = await supabase
      .from('ai_parse_logs')
      .select('id', { count: 'exact', head: true })
      .eq('created_by', user.id)
      .gte('created_at', oneMinuteAgoIso);

    if (minuteCountError) {
      return {
        status: 500,
        body: { error: 'Failed to evaluate per-minute AI parse rate limit.' },
      };
    }

    if ((minuteCount ?? 0) >= AI_RATE_LIMIT_PER_MINUTE) {
      return {
        status: 429,
        headers: { 'Retry-After': '60' },
        body: {
          error: `Rate limit exceeded: maximum ${AI_RATE_LIMIT_PER_MINUTE} AI parse requests per minute.`,
          code: 'RATE_LIMIT_MINUTE',
        },
      };
    }

    const { startOfTodayIstUtc, startOfTomorrowIstUtc } = computeIstDayBoundsUtc(
      todayIst,
      tomorrowIst,
    );
    const { count: dayCount, error: dayCountError } = await supabase
      .from('ai_parse_logs')
      .select('id', { count: 'exact', head: true })
      .eq('created_by', user.id)
      .gte('created_at', startOfTodayIstUtc)
      .lt('created_at', startOfTomorrowIstUtc);

    if (dayCountError) {
      return {
        status: 500,
        body: { error: 'Failed to evaluate daily AI parse rate limit.' },
      };
    }

    if ((dayCount ?? 0) >= AI_RATE_LIMIT_PER_DAY) {
      return {
        status: 429,
        body: {
          error: `Daily rate limit exceeded: maximum ${AI_RATE_LIMIT_PER_DAY} AI parse requests per IST day.`,
          code: 'RATE_LIMIT_DAY',
        },
      };
    }

    // 4. Voice Mode Security & Storage Download
    let audioBase64: string | undefined;
    let validatedAudioPath: string | null = null;

    if (payload.input_mode === 'voice') {
      const audioPath = payload.audio_storage_path;
      if (!audioPath) {
        return {
          status: 400,
          body: { error: 'audio_storage_path is required when input_mode is voice.' },
        };
      }

      const ownerPathRegex = new RegExp(
        `^${escapeRegExp(user.id.toLowerCase())}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.m4a$`,
      );
      if (audioPath.includes('..') || !ownerPathRegex.test(audioPath)) {
        return {
          status: 403,
          body: { error: 'Forbidden: audio_storage_path must belong to the authenticated user.' },
        };
      }

      const { data: audioBlob, error: downloadError } = await supabase.storage
        .from(VOICE_NOTES_BUCKET)
        .download(audioPath);

      if (downloadError || !audioBlob) {
        if (isStorageNotFoundError(downloadError)) {
          return {
            status: 422,
            body: {
              error: 'Voice note storage object not found. Re-upload audio and retry.',
              code: STORAGE_OBJECT_NOT_FOUND,
            },
          };
        }
        return {
          status: 502,
          body: { error: 'Failed to download voice note from storage.' },
        };
      }

      const audioBytes = new Uint8Array(await audioBlob.arrayBuffer());
      if (audioBytes.byteLength === 0) {
        return {
          status: 400,
          body: { error: 'Voice note file is empty.' },
        };
      }

      if (audioBytes.byteLength > MAX_VOICE_BYTES) {
        return {
          status: 413,
          body: { error: 'Voice note exceeds the 2 MB maximum size limit.' },
        };
      }

      if (!hasMp4FtypMagicBytes(audioBytes)) {
        return {
          status: 400,
          body: { error: 'Invalid audio file: missing MP4/M4A ftyp header.' },
        };
      }

      audioBase64 = Buffer.from(audioBytes).toString('base64');
      validatedAudioPath = audioPath;
    }

    // 5. Fetch zero-PII flat numbers and active categories via caller RLS client
    const [flatsResult, categoriesResult] = await Promise.all([
      supabase
        .from('flats')
        .select('flat_number')
        .order('sort_order', { ascending: true })
        .returns<FlatNumberRow[]>(),
      supabase
        .from('categories')
        .select('slug, kind')
        .eq('is_active', true)
        .neq('slug', SYSTEM_CATEGORY_SLUGS.MAINTENANCE_REFUND)
        .order('sort_order', { ascending: true })
        .returns<ActiveCategoryRow[]>(),
    ]);

    if (flatsResult.error) {
      return {
        status: 500,
        body: { error: 'Failed to load flat catalog for AI parsing.' },
      };
    }

    if (categoriesResult.error) {
      return {
        status: 500,
        body: { error: 'Failed to load active category catalog for AI parsing.' },
      };
    }

    const flatNumbers: string[] = (flatsResult.data ?? []).map((row) => row.flat_number);
    const activeCategories: GeminiCategoryCatalogItem[] = (categoriesResult.data ?? []).map(
      (row) => ({
        slug: row.slug,
        kind: row.kind,
      }),
    );

    // 6. Invoke Gemini Flash with strictly zero-PII context
    let geminiContext: GeminiParseContext;
    if (payload.input_mode === 'voice') {
      if (!audioBase64) {
        return {
          status: 400,
          body: { error: 'audio_storage_path is required when input_mode is voice.' },
        };
      }
      geminiContext = {
        inputMode: 'voice',
        audioBase64,
        audioMimeType: 'audio/mp4',
        referenceDateIst: clampedReferenceDate,
        referenceWeekdayIst,
        openingBalanceDate,
        todayIst,
        flatNumbers,
        activeCategories,
      };
    } else {
      const rawTextInput = payload.raw_text_input;
      if (!rawTextInput) {
        return {
          status: 400,
          body: { error: 'raw_text_input is required when input_mode is text.' },
        };
      }
      geminiContext = {
        inputMode: 'text',
        rawTextInput,
        referenceDateIst: clampedReferenceDate,
        referenceWeekdayIst,
        openingBalanceDate,
        todayIst,
        flatNumbers,
        activeCategories,
      };
    }

    let geminiResult: Awaited<ReturnType<typeof parseWithGeminiFlash>>;
    try {
      geminiResult = await parseWithGeminiFlash(geminiContext);
    } catch (err) {
      const isGeminiError = err instanceof GeminiParseError;
      const responseStatus: 502 | 504 = isGeminiError && err.statusCode === 504 ? 504 : 502;
      const modelName = isGeminiError ? err.modelName : null;
      const latencyMs = isGeminiError ? err.latencyMs : null;
      const errorMessage =
        err instanceof Error ? err.message : 'Unexpected error while parsing entry with Gemini.';

      try {
        await createAiParseLogViaServiceRole({
          p_created_by: user.id,
          p_client_request_id: payload.client_request_id,
          p_input_mode: payload.input_mode,
          p_status: 'failed',
          p_parsed_entry_count: 0,
          p_audio_storage_path: validatedAudioPath,
          p_raw_text_input: payload.input_mode === 'text' ? (payload.raw_text_input ?? null) : null,
          p_transcript: null,
          p_raw_ai_response: null,
          p_model_name: modelName,
          p_latency_ms: latencyMs,
          p_error_message: errorMessage.slice(0, 1000),
        });
      } catch (persistErr) {
        console.error('Failed to persist failed ai_parse_log:', persistErr);
      }

      return {
        status: responseStatus,
        body: {
          error:
            responseStatus === 504
              ? 'AI parsing timed out. Please retry.'
              : 'AI parsing service failed. Please retry.',
        },
      };
    }

    let savedLog: Awaited<ReturnType<typeof createAiParseLogViaServiceRole>>;
    try {
      savedLog = await createAiParseLogViaServiceRole({
        p_created_by: user.id,
        p_client_request_id: payload.client_request_id,
        p_input_mode: payload.input_mode,
        p_status: 'parsed',
        p_parsed_entry_count: geminiResult.entries.length,
        p_audio_storage_path: validatedAudioPath,
        p_raw_text_input: payload.input_mode === 'text' ? (payload.raw_text_input ?? null) : null,
        p_transcript: geminiResult.transcript,
        p_raw_ai_response: {
          entries: geminiResult.entries,
          parse_warnings: geminiResult.parse_warnings,
          raw: geminiResult.raw_ai_response,
        },
        p_model_name: geminiResult.model_name,
        p_latency_ms: geminiResult.latency_ms,
        p_error_message: null,
      });
    } catch (persistErr) {
      if (extractErrorCode(persistErr) === '23505') {
        return {
          status: 409,
          body: {
            error:
              'Conflict: duplicate parse request or voice note is already associated with an active parse log.',
            code: 'PARSE_LOG_CONFLICT',
          },
        };
      }

      console.error('Failed to persist parsed ai_parse_log:', persistErr);
      return {
        status: 500,
        body: { error: 'Failed to persist AI parse log.' },
      };
    }

    const responseBody: ParseEntryResponseDto = {
      ai_parse_log_id: savedLog.id,
      transcript: geminiResult.transcript,
      parse_warnings: geminiResult.parse_warnings,
      entries: geminiResult.entries,
      confirmed_entry_indices: [],
      skipped_entry_indices: [],
    };

    const validatedResponse = ParseEntryResponseSchema.safeParse(responseBody);
    if (!validatedResponse.success) {
      return {
        status: 500,
        body: { error: 'Parsed AI response failed schema validation.' },
      };
    }

    return {
      status: 200,
      body: validatedResponse.data,
    };
  } finally {
    releaseConcurrency();
  }
}
