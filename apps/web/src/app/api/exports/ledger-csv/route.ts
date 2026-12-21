import { getTodayIst, type LedgerFilter, LedgerFilterSchema } from '@repo/shared';
import type { SupabaseClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';
import { FLAGGED_QUEUE_SELECT, parseFlaggedTransactions } from '@/lib/admin/ledger';
import { jsonNoStore, requireApiRole } from '@/lib/api-auth';
import { buildLedgerCsv } from '@/lib/exports/csv';
import {
  buildDisplayNameLookup,
  type LedgerItemDto,
  parseActiveUserDisplayNames,
} from '@/lib/member/ledger';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const EXPORT_PAGE_SIZE = 1000;
const MAX_EXPORT_PAGES = 100;
const RATE_LIMIT_MAX_REQUESTS = 10;
const RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_CONCURRENT_EXPORTS_PER_USER = 2;

const requestTimestampsByUser = new Map<string, number[]>();
const activeExportsByUser = new Map<string, number>();

function acquireExportSlot(userId: string): NextResponse | null {
  const now = Date.now();
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  const recentTimestamps = (requestTimestampsByUser.get(userId) ?? []).filter(
    (timestamp) => timestamp > cutoff,
  );

  if (recentTimestamps.length === 0) {
    requestTimestampsByUser.delete(userId);
  } else {
    requestTimestampsByUser.set(userId, recentTimestamps);
  }

  if (recentTimestamps.length >= RATE_LIMIT_MAX_REQUESTS) {
    const oldestTimestamp = recentTimestamps[0]!;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldestTimestamp + RATE_LIMIT_WINDOW_MS - now) / 1000),
    );
    return jsonNoStore(
      { error: 'Too many CSV export requests. Please wait before trying again.' },
      {
        status: 429,
        headers: {
          'Retry-After': String(retryAfterSeconds),
        },
      },
    );
  }

  const activeCount = activeExportsByUser.get(userId) ?? 0;
  if (activeCount >= MAX_CONCURRENT_EXPORTS_PER_USER) {
    return jsonNoStore(
      {
        error:
          'Too many concurrent CSV export requests. Please wait for an active export to finish.',
      },
      {
        status: 429,
        headers: {
          'Retry-After': '5',
        },
      },
    );
  }

  recentTimestamps.push(now);
  requestTimestampsByUser.set(userId, recentTimestamps);
  activeExportsByUser.set(userId, activeCount + 1);
  return null;
}

function releaseExportSlot(userId: string): void {
  const current = activeExportsByUser.get(userId) ?? 0;
  if (current <= 1) {
    activeExportsByUser.delete(userId);
  } else {
    activeExportsByUser.set(userId, current - 1);
  }
}

type FilterParseResult =
  | { ok: true; filter: LedgerFilter }
  | {
      ok: false;
      error: string;
      issues?: Array<{ path: string; message: string }>;
    };

function parseBooleanQueryParam(
  rawValue: string | null,
  fieldName: string,
): { ok: true; value: boolean | undefined } | { ok: false; error: string } {
  if (rawValue === null) {
    return { ok: true, value: undefined };
  }

  const normalized = rawValue.trim().toLowerCase();
  if (normalized.length === 0) {
    return { ok: true, value: undefined };
  }
  if (normalized === 'true' || normalized === '1') {
    return { ok: true, value: true };
  }
  if (normalized === 'false' || normalized === '0') {
    return { ok: true, value: false };
  }

  return {
    ok: false,
    error: `Invalid boolean query parameter "${fieldName}": expected true or false.`,
  };
}

function parseLedgerFilterFromSearchParams(searchParams: URLSearchParams): FilterParseResult {
  const candidate: Record<string, unknown> = {};

  for (const key of [
    'date_from',
    'date_to',
    'month',
    'type',
    'payment_mode',
    'category_id',
    'flat_id',
    'search',
  ] as const) {
    const raw = searchParams.get(key);
    if (raw !== null) {
      const trimmed = raw.trim();
      if (trimmed.length > 0) {
        candidate[key] = trimmed;
      }
    }
  }

  for (const boolKey of ['is_flagged', 'include_deleted'] as const) {
    const parsedBool = parseBooleanQueryParam(searchParams.get(boolKey), boolKey);
    if (!parsedBool.ok) {
      return { ok: false, error: parsedBool.error };
    }
    if (parsedBool.value !== undefined) {
      candidate[boolKey] = parsedBool.value;
    }
  }

  const parsed = LedgerFilterSchema.safeParse(candidate);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    return {
      ok: false,
      error: firstIssue?.message ?? 'Invalid ledger filter query parameters.',
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    };
  }

  const filter: LedgerFilter = {};
  if (parsed.data.date_from !== undefined) filter.date_from = parsed.data.date_from;
  if (parsed.data.date_to !== undefined) filter.date_to = parsed.data.date_to;
  if (parsed.data.month !== undefined) filter.month = parsed.data.month;
  if (parsed.data.type !== undefined) filter.type = parsed.data.type;
  if (parsed.data.payment_mode !== undefined) filter.payment_mode = parsed.data.payment_mode;
  if (parsed.data.category_id !== undefined) filter.category_id = parsed.data.category_id;
  if (parsed.data.flat_id !== undefined) filter.flat_id = parsed.data.flat_id;
  if (parsed.data.search !== undefined && parsed.data.search.length > 0) {
    filter.search = parsed.data.search;
  }
  if (parsed.data.is_flagged !== undefined) filter.is_flagged = parsed.data.is_flagged;
  if (parsed.data.include_deleted !== undefined) {
    filter.include_deleted = parsed.data.include_deleted;
  }

  return { ok: true, filter };
}

function getMonthDateBounds(month: string): { start: string; end: string } {
  const year = Number(month.slice(0, 4));
  const monthNum = Number(month.slice(5, 7));
  const lastDay = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
  return {
    start: `${month}-01`,
    end: `${month}-${String(lastDay).padStart(2, '0')}`,
  };
}

function escapeIlikePattern(search: string): string {
  const escaped = search.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
  return `%${escaped}%`;
}

function buildFilteredTransactionsPageQuery(
  supabase: SupabaseClient,
  filter: LedgerFilter,
  from: number,
  to: number,
) {
  const selectClause = filter.flat_id
    ? `${FLAGGED_QUEUE_SELECT}, flat_filter:maintenance_allocations!inner(flat_id)`
    : FLAGGED_QUEUE_SELECT;

  let query = supabase.from('transactions').select(selectClause);

  if (filter.include_deleted !== true) {
    query = query.is('deleted_at', null);
  }

  let effectiveDateFrom = filter.date_from;
  let effectiveDateTo = filter.date_to;
  if (filter.month) {
    const bounds = getMonthDateBounds(filter.month);
    effectiveDateFrom =
      effectiveDateFrom && effectiveDateFrom > bounds.start ? effectiveDateFrom : bounds.start;
    effectiveDateTo =
      effectiveDateTo && effectiveDateTo < bounds.end ? effectiveDateTo : bounds.end;
  }

  if (effectiveDateFrom) {
    query = query.gte('transaction_date', effectiveDateFrom);
  }
  if (effectiveDateTo) {
    query = query.lte('transaction_date', effectiveDateTo);
  }
  if (filter.type) {
    query = query.eq('type', filter.type);
  }
  if (filter.payment_mode) {
    query = query.eq('payment_mode', filter.payment_mode);
  }
  if (filter.category_id) {
    query = query.eq('category_id', filter.category_id);
  }
  if (filter.flat_id) {
    query = query.eq('flat_filter.flat_id', filter.flat_id);
  }
  if (filter.search) {
    query = query.ilike('description', escapeIlikePattern(filter.search));
  }
  if (filter.is_flagged !== undefined) {
    query = query.eq('is_flagged', filter.is_flagged);
  }

  return query
    .order('transaction_date', { ascending: true })
    .order('created_at', { ascending: true })
    .order('id', { ascending: true })
    .range(from, to);
}

function resolveExportFilename(filter: LedgerFilter): string {
  if (filter.month) {
    return `ledger-${filter.month}.csv`;
  }
  if (filter.date_from && filter.date_to) {
    return `ledger-${filter.date_from}-to-${filter.date_to}.csv`;
  }
  if (filter.date_from) {
    return `ledger-from-${filter.date_from}.csv`;
  }
  if (filter.date_to) {
    return `ledger-to-${filter.date_to}.csv`;
  }
  return `ledger-${getTodayIst()}.csv`;
}

function mapLedgerQueryError(error: {
  code?: string | null;
  message?: string | null;
}): NextResponse {
  if (error.code === '42501') {
    return jsonNoStore({ error: 'Forbidden: insufficient permissions.' }, { status: 403 });
  }
  if (error.code === '22023' || error.code === '22P02') {
    return jsonNoStore({ error: 'Invalid ledger filter parameters.' }, { status: 400 });
  }
  return jsonNoStore({ error: 'Failed to export ledger CSV.' }, { status: 500 });
}

export async function GET(request: Request): Promise<NextResponse> {
  const auth = await requireApiRole(request, ['admin']);
  if (!auth.ok) {
    return auth.response;
  }

  let searchParams: URLSearchParams;
  try {
    searchParams = new URL(request.url).searchParams;
  } catch {
    return jsonNoStore({ error: 'Invalid request URL.' }, { status: 400 });
  }

  const parsedFilter = parseLedgerFilterFromSearchParams(searchParams);
  if (!parsedFilter.ok) {
    return jsonNoStore(
      parsedFilter.issues
        ? { error: parsedFilter.error, issues: parsedFilter.issues }
        : { error: parsedFilter.error },
      { status: 400 },
    );
  }

  const filter = parsedFilter.filter;
  const rateLimitResponse = acquireExportSlot(auth.user.id);
  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  try {
    const seenIds = new Set<string>();
    const allItems: LedgerItemDto[] = [];

    const appendChunk = (rows: readonly LedgerItemDto[]): number => {
      let added = 0;
      for (const item of rows) {
        if (!seenIds.has(item.id)) {
          seenIds.add(item.id);
          allItems.push(item);
          added += 1;
        }
      }
      return added;
    };

    const [firstPageRes, displayNamesRes] = await Promise.all([
      buildFilteredTransactionsPageQuery(auth.supabase, filter, 0, EXPORT_PAGE_SIZE - 1),
      auth.supabase.rpc('get_active_user_display_names'),
    ]);

    if (firstPageRes.error) {
      return mapLedgerQueryError(firstPageRes.error);
    }
    if (displayNamesRes.error) {
      return mapLedgerQueryError(displayNamesRes.error);
    }

    const displayNameLookup = buildDisplayNameLookup(
      parseActiveUserDisplayNames(displayNamesRes.data),
    );

    let currentRows = parseFlaggedTransactions(firstPageRes.data);
    appendChunk(currentRows);
    let pageCount = 1;

    while (currentRows.length === EXPORT_PAGE_SIZE) {
      if (pageCount >= MAX_EXPORT_PAGES) {
        return jsonNoStore(
          { error: 'Ledger export exceeded maximum page limit.' },
          { status: 500 },
        );
      }

      const from = pageCount * EXPORT_PAGE_SIZE;
      const to = from + EXPORT_PAGE_SIZE - 1;
      const nextPageRes = await buildFilteredTransactionsPageQuery(auth.supabase, filter, from, to);

      if (nextPageRes.error) {
        return mapLedgerQueryError(nextPageRes.error);
      }

      currentRows = parseFlaggedTransactions(nextPageRes.data);
      if (currentRows.length === 0) {
        break;
      }

      const added = appendChunk(currentRows);
      if (added === 0) {
        return jsonNoStore(
          { error: 'Ledger export pagination stalled on duplicate page.' },
          { status: 500 },
        );
      }

      pageCount += 1;
    }

    const csvBody = buildLedgerCsv(allItems, displayNameLookup, {
      includeDeletedColumns: filter.include_deleted === true,
    });
    const filename = resolveExportFilename(filter);

    return new NextResponse(csvBody, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store, private',
        Pragma: 'no-cache',
        Vary: 'Authorization, Cookie',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    console.error(
      'GET /api/exports/ledger-csv failed:',
      err instanceof Error ? err.message : 'unexpected error',
    );
    return jsonNoStore({ error: 'Failed to export ledger CSV.' }, { status: 500 });
  } finally {
    releaseExportSlot(auth.user.id);
  }
}
