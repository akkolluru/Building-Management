import {
  getTodayIst,
  type LedgerCursor,
  type LedgerFilter,
  LedgerFilterSchema,
} from '@repo/shared';
import { NextResponse } from 'next/server';
import { jsonNoStore, requireApiRole } from '@/lib/api-auth';
import { buildLedgerCsv } from '@/lib/exports/csv';
import {
  buildDisplayNameLookup,
  type LedgerItemDto,
  mergeLedgerItems,
  parseActiveUserDisplayNames,
  parseLedgerPage,
} from '@/lib/member/ledger';

export const dynamic = 'force-dynamic';

const EXPORT_PAGE_SIZE = 100;
const MAX_EXPORT_PAGES = 500;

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

function isSameCursor(a: LedgerCursor | null, b: LedgerCursor | null): boolean {
  if (!a || !b) {
    return false;
  }
  return (
    a.id === b.id && a.transaction_date === b.transaction_date && a.created_at === b.created_at
  );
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

function mapLedgerRpcError(error: { code?: string | null; message?: string | null }): NextResponse {
  if (error.code === '42501') {
    return jsonNoStore({ error: 'Forbidden: insufficient permissions.' }, { status: 403 });
  }
  if (error.code === '22023') {
    return jsonNoStore(
      { error: error.message?.trim() || 'Invalid ledger filter parameters.' },
      { status: 400 },
    );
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

  try {
    const [firstPageRes, displayNamesRes] = await Promise.all([
      auth.supabase.rpc('get_ledger_page', {
        p_filters: filter,
        p_cursor: null,
        p_limit: EXPORT_PAGE_SIZE,
      }),
      auth.supabase.rpc('get_active_user_display_names'),
    ]);

    if (firstPageRes.error) {
      return mapLedgerRpcError(firstPageRes.error);
    }
    if (displayNamesRes.error) {
      return mapLedgerRpcError(displayNamesRes.error);
    }

    const displayNameLookup = buildDisplayNameLookup(
      parseActiveUserDisplayNames(displayNamesRes.data),
    );

    let currentPage = parseLedgerPage(firstPageRes.data);
    let allItems: LedgerItemDto[] = mergeLedgerItems([], currentPage.items);
    let prevCursor: LedgerCursor | null = null;
    let pageCount = 1;

    while (currentPage.has_more && currentPage.next_cursor !== null) {
      if (isSameCursor(prevCursor, currentPage.next_cursor)) {
        return jsonNoStore(
          { error: 'Ledger export pagination stalled on duplicate cursor.' },
          { status: 500 },
        );
      }
      if (pageCount >= MAX_EXPORT_PAGES) {
        return jsonNoStore(
          { error: 'Ledger export exceeded maximum page limit.' },
          { status: 500 },
        );
      }

      prevCursor = currentPage.next_cursor;
      const nextPageRes = await auth.supabase.rpc('get_ledger_page', {
        p_filters: filter,
        p_cursor: currentPage.next_cursor,
        p_limit: EXPORT_PAGE_SIZE,
      });

      if (nextPageRes.error) {
        return mapLedgerRpcError(nextPageRes.error);
      }

      currentPage = parseLedgerPage(nextPageRes.data);
      allItems = mergeLedgerItems(allItems, currentPage.items);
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
  }
}
