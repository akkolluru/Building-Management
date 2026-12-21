import {
  ParseEntryRequestSchema,
  ParseEntryResponseSchema,
  STORAGE_OBJECT_NOT_FOUND,
  type ParseEntryRequestDto,
  type ParseEntryResponseDto,
} from '@repo/shared';

export const PARSE_ENTRY_TIMEOUT_MS = 20_000 as const;

export type ParseEntryApiErrorCode =
  | 'STORAGE_OBJECT_NOT_FOUND'
  | 'RATE_LIMITED'
  | 'UNAUTHORIZED'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'SERVER_ERROR'
  | 'VALIDATION_ERROR';

export interface ParseEntryApiErrorOptions extends ErrorOptions {
  readonly status?: number | undefined;
  readonly retryAfterSeconds?: number | null | undefined;
}

export class ParseEntryApiError extends Error {
  readonly code: ParseEntryApiErrorCode;
  readonly status: number | undefined;
  readonly retryAfterSeconds: number | null;

  constructor(
    code: ParseEntryApiErrorCode,
    message: string,
    options?: ParseEntryApiErrorOptions,
  ) {
    super(message, options);
    this.name = 'ParseEntryApiError';
    this.code = code;
    this.status = options?.status;
    this.retryAfterSeconds = options?.retryAfterSeconds ?? null;
  }
}

export interface FetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: {
    get(name: string): string | null;
  };
  json(): Promise<unknown>;
  text?(): Promise<string>;
}

export type FetchPort = (
  input: string,
  init: {
    method: 'POST';
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  },
) => Promise<FetchResponseLike>;

export interface CallParseEntryApiParams {
  readonly apiBaseUrl: string;
  readonly accessToken: string;
  readonly payload: ParseEntryRequestDto;
  readonly timeoutMs?: number | undefined;
  readonly fetchPort?: FetchPort | undefined;
}

function defaultFetchPort(): FetchPort {
  const fn = globalThis.fetch;
  if (typeof fn !== 'function') {
    throw new ParseEntryApiError('NETWORK_ERROR', 'Global fetch is unavailable in this runtime.');
  }
  return (input, init) => fn(input, init);
}

function normalizeBaseUrl(apiBaseUrl: string): string {
  const trimmed = apiBaseUrl.trim();
  if (trimmed.length === 0) {
    throw new ParseEntryApiError('VALIDATION_ERROR', 'apiBaseUrl must be a non-empty string.');
  }
  return trimmed.replace(/\/+$/, '');
}

function parseRetryAfterHeader(headerValue: string | null): number | null {
  if (headerValue === null) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
  }
  const parsedDateMs = Date.parse(trimmed);
  if (!Number.isNaN(parsedDateMs)) {
    const deltaSeconds = Math.ceil((parsedDateMs - Date.now()) / 1000);
    return Math.max(0, deltaSeconds);
  }
  return null;
}

async function readResponseBodySafe(response: FetchResponseLike): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    if (typeof response.text === 'function') {
      try {
        return await response.text();
      } catch {
        return null;
      }
    }
    return null;
  }
}

function extractBodyErrorCode(body: unknown): string | null {
  if (body === null || body === undefined || typeof body !== 'object') {
    return null;
  }
  const record = body as Record<string, unknown>;
  if (typeof record.code === 'string' && record.code.length > 0) {
    return record.code;
  }
  const nestedError = record.error;
  if (typeof nestedError === 'string' && nestedError.length > 0) {
    return nestedError;
  }
  if (nestedError !== null && nestedError !== undefined && typeof nestedError === 'object') {
    const nestedRecord = nestedError as Record<string, unknown>;
    if (typeof nestedRecord.code === 'string' && nestedRecord.code.length > 0) {
      return nestedRecord.code;
    }
  }
  return null;
}

function extractBodyErrorMessage(body: unknown): string | null {
  if (typeof body === 'string' && body.trim().length > 0) {
    return body.trim();
  }
  if (body === null || body === undefined || typeof body !== 'object') {
    return null;
  }
  const record = body as Record<string, unknown>;
  if (typeof record.message === 'string' && record.message.trim().length > 0) {
    return record.message.trim();
  }
  const nestedError = record.error;
  if (typeof nestedError === 'string' && nestedError.trim().length > 0) {
    return nestedError.trim();
  }
  if (nestedError !== null && nestedError !== undefined && typeof nestedError === 'object') {
    const nestedRecord = nestedError as Record<string, unknown>;
    if (typeof nestedRecord.message === 'string' && nestedRecord.message.trim().length > 0) {
      return nestedRecord.message.trim();
    }
  }
  return null;
}

function isAbortError(err: unknown): boolean {
  if (err instanceof Error && err.name === 'AbortError') {
    return true;
  }
  if (err !== null && typeof err === 'object') {
    const record = err as Record<string, unknown>;
    return record.name === 'AbortError';
  }
  return false;
}

/**
 * Calls `POST ${apiBaseUrl}/api/parse-entry` with strict Zod request & response validation,
 * a hard 20s `AbortController` timeout, and deterministic `ParseEntryApiError` classification.
 */
export async function callParseEntryApi(
  params: CallParseEntryApiParams,
): Promise<ParseEntryResponseDto> {
  const baseUrl = normalizeBaseUrl(params.apiBaseUrl);
  const accessToken = params.accessToken.trim();
  if (accessToken.length === 0) {
    throw new ParseEntryApiError('UNAUTHORIZED', 'Missing access token for /api/parse-entry.');
  }

  const parsedRequest = ParseEntryRequestSchema.safeParse(params.payload);
  if (!parsedRequest.success) {
    throw new ParseEntryApiError(
      'VALIDATION_ERROR',
      parsedRequest.error.issues[0]?.message ?? 'Invalid /api/parse-entry request payload.',
      { cause: parsedRequest.error },
    );
  }

  const timeoutMs = params.timeoutMs ?? PARSE_ENTRY_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new ParseEntryApiError('VALIDATION_ERROR', 'timeoutMs must be a positive number.');
  }

  const fetchImpl = params.fetchPort ?? defaultFetchPort();
  const controller = new AbortController();
  let timedOut = false;
  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  let response: FetchResponseLike;
  try {
    response = await fetchImpl(`${baseUrl}/api/parse-entry`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(parsedRequest.data),
      signal: controller.signal,
    });
  } catch (err: unknown) {
    if (timedOut || isAbortError(err)) {
      throw new ParseEntryApiError(
        'TIMEOUT',
        `AI parse request timed out after ${timeoutMs}ms.`,
        { cause: err },
      );
    }
    const reason = err instanceof Error ? err.message : String(err);
    throw new ParseEntryApiError('NETWORK_ERROR', `Network request failed: ${reason}`, {
      cause: err,
    });
  } finally {
    clearTimeout(timeoutHandle);
  }

  if (response.status === 401 || response.status === 403) {
    const body = await readResponseBodySafe(response);
    const message =
      extractBodyErrorMessage(body) ?? 'Your session is unauthorized. Please sign in again.';
    throw new ParseEntryApiError('UNAUTHORIZED', message, { status: response.status });
  }

  if (response.status === 429) {
    const body = await readResponseBodySafe(response);
    const retryAfterSeconds = parseRetryAfterHeader(response.headers.get('retry-after'));
    const message =
      extractBodyErrorMessage(body) ??
      'Too many AI parse requests right now. Please wait a moment and try again.';
    throw new ParseEntryApiError('RATE_LIMITED', message, {
      status: response.status,
      retryAfterSeconds,
    });
  }

  if (response.status === 422) {
    const body = await readResponseBodySafe(response);
    const bodyCode = extractBodyErrorCode(body);
    if (bodyCode === STORAGE_OBJECT_NOT_FOUND) {
      throw new ParseEntryApiError(
        'STORAGE_OBJECT_NOT_FOUND',
        extractBodyErrorMessage(body) ?? 'Uploaded audio file was not found in storage.',
        { status: response.status },
      );
    }
    throw new ParseEntryApiError(
      'SERVER_ERROR',
      extractBodyErrorMessage(body) ?? 'Unable to parse entry (HTTP 422).',
      { status: response.status },
    );
  }

  if (!response.ok) {
    const body = await readResponseBodySafe(response);
    throw new ParseEntryApiError(
      'SERVER_ERROR',
      extractBodyErrorMessage(body) ?? `AI parse server error (HTTP ${response.status}).`,
      { status: response.status },
    );
  }

  let jsonBody: unknown;
  try {
    jsonBody = await response.json();
  } catch (err: unknown) {
    throw new ParseEntryApiError('SERVER_ERROR', 'Failed to decode /api/parse-entry JSON response.', {
      status: response.status,
      cause: err,
    });
  }

  const parsedResponse = ParseEntryResponseSchema.safeParse(jsonBody);
  if (!parsedResponse.success) {
    throw new ParseEntryApiError(
      'SERVER_ERROR',
      parsedResponse.error.issues[0]?.message ?? 'Invalid /api/parse-entry response schema.',
      { status: response.status, cause: parsedResponse.error },
    );
  }

  return parsedResponse.data;
}
