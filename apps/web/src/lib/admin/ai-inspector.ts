import {
  type AiInputMode,
  type AiParseLogRow,
  type AiParseStatus,
  formatPaiseToInr,
  SIGNED_URL_TTL_SECONDS,
} from '@repo/shared';
import { z } from 'zod';
import { formatDeterministicIstDateTime } from '@/lib/format-ist';

export type { AiInputMode, AiParseLogRow, AiParseStatus };

export const AI_INSPECTOR_PAGE_SIZE = 25;
export const MAX_AI_INSPECTOR_PAGE = 10_000;
export const VOICE_NOTES_BUCKET = 'voice-notes' as const;
export const VOICE_NOTE_SIGNED_URL_TTL_SECONDS = SIGNED_URL_TTL_SECONDS; // 300s (5 minutes)

export const AI_PARSE_STATUS_OPTIONS = [
  'all',
  'parsed',
  'partially_confirmed',
  'confirmed',
  'discarded',
  'failed',
] as const;

export type AiInspectorStatusFilter = (typeof AI_PARSE_STATUS_OPTIONS)[number];

export const AI_INPUT_MODE_OPTIONS = ['all', 'voice', 'text'] as const;

export type AiInspectorInputModeFilter = (typeof AI_INPUT_MODE_OPTIONS)[number];

export const AiInspectorFilterSchema = z.object({
  status: z.enum(AI_PARSE_STATUS_OPTIONS).default('all'),
  input_mode: z.enum(AI_INPUT_MODE_OPTIONS).default('all'),
  search: z.string().trim().max(200).default(''),
  page: z.coerce.number().int().min(1).max(MAX_AI_INSPECTOR_PAGE).default(1),
});

export type AiInspectorFilters = z.infer<typeof AiInspectorFilterSchema>;

export const DEFAULT_AI_INSPECTOR_FILTERS: AiInspectorFilters = {
  status: 'all',
  input_mode: 'all',
  search: '',
  page: 1,
};

export type VoiceAudioState = 'text' | 'purged' | 'available';

export type VoiceSignedUrlResult =
  | {
      ok: true;
      signedUrl: string;
      expiresInSeconds: number;
    }
  | {
      ok: false;
      error: string;
    };

export interface AudioLoadGuard {
  /** Starts a new load request bound to `logId` and returns its monotonic token. */
  begin(logId: string): number;
  /** Invalidates any in-flight request (e.g., on log change, drawer close, or unmount). */
  invalidate(nextActiveLogId: string | null): void;
  /** Returns true only when `token` is still latest and `logId` is still the active selection. */
  isCurrent(token: number, logId: string): boolean;
}

/**
 * Tracks the active log selection and monotonic request sequence so stale in-flight
 * signed-URL responses cannot overwrite a newly selected or closed drawer state.
 */
export function createAudioLoadGuard(initialLogId: string | null = null): AudioLoadGuard {
  let activeLogId: string | null = initialLogId;
  let sequence = 0;

  return {
    begin(logId: string): number {
      activeLogId = logId;
      sequence += 1;
      return sequence;
    },
    invalidate(nextActiveLogId: string | null): void {
      activeLogId = nextActiveLogId;
      sequence += 1;
    },
    isCurrent(token: number, logId: string): boolean {
      return token === sequence && activeLogId === logId;
    },
  };
}

export interface VoiceStorageBucketClient {
  createSignedUrl(
    path: string,
    expiresIn: number,
  ): Promise<{
    data: { signedUrl: string } | null;
    error: { message?: string | undefined } | null;
  }>;
}

export interface VoiceStorageClient {
  storage: {
    from(bucket: string): VoiceStorageBucketClient;
  };
}

interface AiLogsPostgrestError {
  message?: string | undefined;
  code?: string | undefined;
  status?: number | undefined;
}

interface AiLogsQueryResult {
  data: AiParseLogRow[] | null;
  error: AiLogsPostgrestError | null;
  count: number | null;
}

interface AiLogsQueryBuilder extends PromiseLike<AiLogsQueryResult> {
  eq(column: string, value: string): AiLogsQueryBuilder;
  or(filters: string): AiLogsQueryBuilder;
  order(column: string, options: { ascending: boolean }): AiLogsQueryBuilder;
  range(from: number, to: number): AiLogsQueryBuilder;
}

export interface AiParseLogsQueryClient {
  from(table: 'ai_parse_logs'): {
    select(columns: string, options: { count: 'exact' }): AiLogsQueryBuilder;
  };
}

export interface AiInspectorPageResult {
  rows: AiParseLogRow[];
  totalCount: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export interface ConfirmedDiffField {
  field: string;
  label: string;
  beforeDisplay: string;
  afterDisplay: string;
  hasBeforeAfter: boolean;
}

export interface ConfirmedDiffEntry {
  entryKey: string;
  entryIndex: number | null;
  fields: ConfirmedDiffField[];
  confirmedWithoutEdits: boolean;
}

export type AiBadgeTone = 'info' | 'success' | 'warning' | 'danger';

const AI_PARSE_LOG_SELECT =
  'id, client_request_id, input_mode, status, parsed_entry_count, audio_storage_path, audio_purged_at, raw_text_input, transcript, raw_ai_response, final_confirmed_diff, skipped_entry_indices, model_name, latency_ms, error_message, created_by, created_at';

const AI_STATUS_LABELS: Readonly<Record<AiParseStatus, string>> = {
  parsed: 'Parsed',
  partially_confirmed: 'Partially Confirmed',
  confirmed: 'Confirmed',
  discarded: 'Discarded',
  failed: 'Failed',
};

const AI_INPUT_MODE_LABELS: Readonly<Record<AiInputMode, string>> = {
  voice: 'Voice',
  text: 'Text',
};

function stripNullBytes(value: string): string {
  return value.replace(/\0/g, '');
}

function firstParam(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') {
    return stripNullBytes(value);
  }
  if (Array.isArray(value)) {
    return typeof value[0] === 'string' ? stripNullBytes(value[0]) : undefined;
  }
  return undefined;
}

/**
 * Parses and normalizes URL search params for `/admin/ai-inspector`.
 * Invalid values gracefully fall back to safe defaults so malformed URLs never crash the page.
 */
export function parseAiInspectorSearchParams(
  searchParams: Record<string, string | string[] | undefined>,
): AiInspectorFilters {
  const rawStatus = firstParam(searchParams.status)?.trim();
  const rawInputMode = firstParam(searchParams.input_mode)?.trim();
  const rawSearch = firstParam(searchParams.search);
  const rawPage = firstParam(searchParams.page)?.trim();

  const statusParsed = AiInspectorFilterSchema.shape.status.safeParse(rawStatus);
  const inputModeParsed = AiInspectorFilterSchema.shape.input_mode.safeParse(rawInputMode);
  const searchParsed = AiInspectorFilterSchema.shape.search.safeParse(rawSearch);

  let page = 1;
  if (rawPage && /^\d+$/.test(rawPage)) {
    const parsedPage = Number.parseInt(rawPage, 10);
    if (Number.isFinite(parsedPage) && parsedPage >= 1) {
      page = Math.min(parsedPage, MAX_AI_INSPECTOR_PAGE);
    }
  }

  return {
    status: statusParsed.success ? statusParsed.data : 'all',
    input_mode: inputModeParsed.success ? inputModeParsed.data : 'all',
    search: searchParsed.success ? searchParsed.data : '',
    page,
  };
}

/**
 * Builds a clean `/admin/ai-inspector` URL omitting default filter values.
 */
export function buildAiInspectorHref(filters: Partial<AiInspectorFilters>): string {
  const params = new URLSearchParams();

  if (filters.status && filters.status !== 'all') {
    params.set('status', filters.status);
  }
  if (filters.input_mode && filters.input_mode !== 'all') {
    params.set('input_mode', filters.input_mode);
  }
  const trimmedSearch = stripNullBytes(filters.search ?? '').trim();
  if (trimmedSearch.length > 0) {
    params.set('search', trimmedSearch);
  }
  if (typeof filters.page === 'number' && Number.isInteger(filters.page) && filters.page > 1) {
    params.set('page', String(filters.page));
  }

  const query = params.toString();
  return query.length > 0 ? `/admin/ai-inspector?${query}` : '/admin/ai-inspector';
}

/**
 * Sanitizes a user search string before embedding into a PostgREST `.or()` ilike expression.
 * Strips filter delimiter characters (commas, parentheses) and escapes SQL LIKE wildcards.
 */
export function sanitizePostgrestIlikeTerm(raw: string): string {
  return stripNullBytes(raw)
    .trim()
    .replace(/[,()]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/%/g, '\\%')
    .replace(/_/g, '\\_')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Queries a paginated slice of `public.ai_parse_logs` under caller RLS.
 * Makes ZERO storage or signed-URL calls.
 */
export async function fetchAiParseLogsPage(
  client: AiParseLogsQueryClient,
  filters: AiInspectorFilters,
  pageSize = AI_INSPECTOR_PAGE_SIZE,
): Promise<AiInspectorPageResult> {
  const safePageSize = Math.max(1, Math.min(100, Math.floor(pageSize)));
  const safePage =
    Number.isFinite(filters.page) && Number.isInteger(filters.page) && filters.page >= 1
      ? Math.min(filters.page, MAX_AI_INSPECTOR_PAGE)
      : 1;
  const from = (safePage - 1) * safePageSize;
  const to = from + safePageSize - 1;

  let query = client.from('ai_parse_logs').select(AI_PARSE_LOG_SELECT, { count: 'exact' });

  if (filters.status !== 'all') {
    query = query.eq('status', filters.status);
  }

  if (filters.input_mode !== 'all') {
    query = query.eq('input_mode', filters.input_mode);
  }

  const sanitizedSearch = sanitizePostgrestIlikeTerm(filters.search);
  if (sanitizedSearch.length > 0) {
    const pattern = `%${sanitizedSearch}%`;
    query = query.or(
      `transcript.ilike.${pattern},raw_text_input.ilike.${pattern},error_message.ilike.${pattern}`,
    );
  }

  const { data, error, count } = await query
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .range(from, to);

  if (error) {
    if (error.code === 'PGRST103' || error.status === 416) {
      return {
        rows: [],
        totalCount: 0,
        page: safePage,
        pageSize: safePageSize,
        hasMore: false,
      };
    }
    throw new Error(error.message ?? 'Failed loading AI parse logs.');
  }

  const rows = data ?? [];
  const totalCount = typeof count === 'number' ? count : rows.length;
  const hasMore = from + rows.length < totalCount;

  return {
    rows,
    totalCount,
    page: safePage,
    pageSize: safePageSize,
    hasMore,
  };
}

/**
 * Classifies the voice audio playback availability of an `ai_parse_logs` row.
 */
export function getVoiceAudioState(
  log: Pick<AiParseLogRow, 'input_mode' | 'audio_purged_at' | 'audio_storage_path'>,
): VoiceAudioState {
  if (log.input_mode === 'text') {
    return 'text';
  }

  const hasStoragePath =
    typeof log.audio_storage_path === 'string' && log.audio_storage_path.trim().length > 0;

  if (log.audio_purged_at !== null || !hasStoragePath) {
    return 'purged';
  }

  return 'available';
}

const UNSAFE_VOICE_STORAGE_PATH_REGEX = /\.\.|%2e|\\|\0/i;

function isSafeVoiceStoragePath(path: string): boolean {
  if (path.length === 0 || path.startsWith('/') || path.endsWith('/')) {
    return false;
  }
  return !UNSAFE_VOICE_STORAGE_PATH_REGEX.test(path);
}

/**
 * Lazily mints a short-lived (5-minute / 300s) signed URL from the private `voice-notes` bucket.
 * Must ONLY be invoked in response to an explicit user click.
 */
export async function createVoiceNoteSignedUrl(
  supabase: VoiceStorageClient,
  audioStoragePath: string | null | undefined,
): Promise<VoiceSignedUrlResult> {
  if (typeof audioStoragePath !== 'string') {
    return {
      ok: false,
      error: 'Voice audio storage path is unavailable.',
    };
  }

  const trimmedPath = audioStoragePath.trim();
  if (trimmedPath.length === 0) {
    return {
      ok: false,
      error: 'Voice audio storage path is unavailable.',
    };
  }

  if (audioStoragePath.includes('\0') || !isSafeVoiceStoragePath(trimmedPath)) {
    return {
      ok: false,
      error: 'Invalid voice audio storage path.',
    };
  }

  try {
    const { data, error } = await supabase.storage
      .from(VOICE_NOTES_BUCKET)
      .createSignedUrl(trimmedPath, VOICE_NOTE_SIGNED_URL_TTL_SECONDS);

    if (error || !data?.signedUrl) {
      return {
        ok: false,
        error: error?.message ?? 'Could not generate a signed audio URL. Please try again.',
      };
    }

    return {
      ok: true,
      signedUrl: data.signedUrl,
      expiresInSeconds: VOICE_NOTE_SIGNED_URL_TTL_SECONDS,
    };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : 'Unexpected error generating signed audio URL.',
    };
  }
}

export function formatAiInspectorTimestampIst(iso: string | null | undefined): string {
  if (!iso) {
    return '—';
  }
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return iso;
  }
  return formatDeterministicIstDateTime(parsed, { includeSeconds: true });
}

export function formatAiParseStatus(status: AiParseStatus): string {
  return AI_STATUS_LABELS[status] ?? status;
}

export function getAiParseStatusTone(status: AiParseStatus): AiBadgeTone {
  switch (status) {
    case 'confirmed':
      return 'success';
    case 'partially_confirmed':
      return 'warning';
    case 'failed':
      return 'danger';
    case 'discarded':
      return 'warning';
    case 'parsed':
      return 'info';
  }
}

export function formatAiInputMode(mode: AiInputMode): string {
  return AI_INPUT_MODE_LABELS[mode] ?? mode;
}

export function formatLatencyMs(latencyMs: number | null | undefined): string {
  if (typeof latencyMs !== 'number' || !Number.isFinite(latencyMs)) {
    return '—';
  }
  return `${Math.round(latencyMs)} ms`;
}

export function getAiLogPreviewText(
  log: Pick<AiParseLogRow, 'transcript' | 'raw_text_input' | 'error_message'>,
  maxLength = 96,
): string {
  const candidate =
    log.transcript?.trim() || log.raw_text_input?.trim() || log.error_message?.trim() || '';

  if (candidate.length === 0) {
    return '—';
  }

  const singleLine = candidate.replace(/\s+/g, ' ');
  if (singleLine.length <= maxLength) {
    return singleLine;
  }

  return `${singleLine.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

export function formatSkippedEntryIndices(indices: readonly number[] | null | undefined): number[] {
  if (!Array.isArray(indices) || indices.length === 0) {
    return [];
  }

  const unique = new Set<number>();
  for (const idx of indices) {
    if (typeof idx === 'number' && Number.isInteger(idx) && idx >= 0) {
      unique.add(idx);
    }
  }

  return Array.from(unique).sort((a, b) => a - b);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatFieldLabel(field: string): string {
  return field
    .split('_')
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function formatDiffValue(field: string, value: unknown): string {
  if (value === null || value === undefined) {
    return '—';
  }

  if (field.endsWith('_paise') && typeof value === 'number' && Number.isSafeInteger(value)) {
    return `${formatPaiseToInr(value)} (${value} paise)`;
  }

  if (typeof value === 'string') {
    return value.length > 0 ? value : '""';
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }

  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Formats `final_confirmed_diff` JSONB (keyed by 0-based entry index) into structured per-entry diffs.
 */
export function formatConfirmedDiffEntries(
  finalConfirmedDiff: Record<string, unknown> | null | undefined,
): ConfirmedDiffEntry[] {
  if (!isPlainRecord(finalConfirmedDiff)) {
    return [];
  }

  const keys = Object.keys(finalConfirmedDiff).sort((a, b) => {
    const numA = Number(a);
    const numB = Number(b);
    const aIsNum = Number.isInteger(numA) && String(numA) === a;
    const bIsNum = Number.isInteger(numB) && String(numB) === b;
    if (aIsNum && bIsNum) {
      return numA - numB;
    }
    return a.localeCompare(b);
  });

  const entries: ConfirmedDiffEntry[] = [];

  for (const entryKey of keys) {
    const parsedIndex = Number(entryKey);
    const entryIndex =
      Number.isInteger(parsedIndex) && String(parsedIndex) === entryKey ? parsedIndex : null;
    const rawEntry = finalConfirmedDiff[entryKey];

    if (!isPlainRecord(rawEntry)) {
      entries.push({
        entryKey,
        entryIndex,
        confirmedWithoutEdits: false,
        fields: [
          {
            field: 'value',
            label: 'Value',
            beforeDisplay: '—',
            afterDisplay: formatDiffValue('value', rawEntry),
            hasBeforeAfter: false,
          },
        ],
      });
      continue;
    }

    const fieldKeys = Object.keys(rawEntry).sort((a, b) => a.localeCompare(b));
    if (fieldKeys.length === 0) {
      entries.push({
        entryKey,
        entryIndex,
        confirmedWithoutEdits: true,
        fields: [],
      });
      continue;
    }

    const fields: ConfirmedDiffField[] = fieldKeys.map((field) => {
      const rawFieldVal = rawEntry[field];
      if (isPlainRecord(rawFieldVal) && ('before' in rawFieldVal || 'after' in rawFieldVal)) {
        return {
          field,
          label: formatFieldLabel(field),
          beforeDisplay: formatDiffValue(field, rawFieldVal.before),
          afterDisplay: formatDiffValue(field, rawFieldVal.after),
          hasBeforeAfter: true,
        };
      }

      return {
        field,
        label: formatFieldLabel(field),
        beforeDisplay: '—',
        afterDisplay: formatDiffValue(field, rawFieldVal),
        hasBeforeAfter: false,
      };
    });

    entries.push({
      entryKey,
      entryIndex,
      confirmedWithoutEdits: false,
      fields,
    });
  }

  return entries;
}

/**
 * Pretty-prints `raw_ai_response` JSONB safely for the debug JSON viewer.
 */
export function formatRawAiResponseJson(rawAiResponse: unknown): string | null {
  if (rawAiResponse === null || rawAiResponse === undefined) {
    return null;
  }

  if (typeof rawAiResponse === 'string') {
    const trimmed = rawAiResponse.trim();
    if (trimmed.length === 0) {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return JSON.stringify(parsed, null, 2);
    } catch {
      return rawAiResponse;
    }
  }

  try {
    return JSON.stringify(rawAiResponse, null, 2);
  } catch {
    return String(rawAiResponse);
  }
}
