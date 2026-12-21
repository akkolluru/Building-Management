import { YearMonthSchema } from '@repo/shared';
import { NextResponse } from 'next/server';
import { jsonNoStore, requireApiRole } from '@/lib/api-auth';
import { renderMonthlyStatementPdf } from '@/lib/exports/monthly-pdf-renderer';
import {
  assembleMonthlyStatementData,
  InvalidMonthError,
  MonthlyStatementTieOutError,
  PreInceptionMonthError,
  verifyMonthlyStatementTieOut,
} from '@/lib/exports/monthly-statement';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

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
      { error: 'Too many PDF export requests. Please wait before trying again.' },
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
          'Too many concurrent PDF export requests. Please wait for an active export to finish.',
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

export async function GET(request: Request): Promise<NextResponse> {
  const auth = await requireApiRole(request, ['admin']);
  if (!auth.ok) {
    return auth.response;
  }

  let rawMonth: string | null;
  try {
    rawMonth = new URL(request.url).searchParams.get('month');
  } catch {
    return jsonNoStore({ error: 'Invalid request URL.' }, { status: 400 });
  }

  const parsedMonth = YearMonthSchema.safeParse(rawMonth);
  if (!parsedMonth.success) {
    return jsonNoStore(
      { error: 'Invalid or missing month query parameter. Expected YYYY-MM.' },
      { status: 400 },
    );
  }

  const month = parsedMonth.data;
  const rateLimitResponse = acquireExportSlot(auth.user.id);
  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  try {
    const statementData = await assembleMonthlyStatementData(auth.supabase, month);
    verifyMonthlyStatementTieOut(statementData);
    const pdfBytes = await renderMonthlyStatementPdf(statementData);

    return new NextResponse(Buffer.from(pdfBytes), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="statement-${month}.pdf"`,
        'Cache-Control': 'no-store, private',
        Pragma: 'no-cache',
        Vary: 'Authorization, Cookie',
      },
    });
  } catch (error) {
    if (error instanceof InvalidMonthError || error instanceof PreInceptionMonthError) {
      return jsonNoStore({ error: error.message }, { status: 400 });
    }

    if (error instanceof MonthlyStatementTieOutError) {
      return jsonNoStore(
        { error: 'Monthly statement failed mathematical tie-out verification.' },
        { status: 500 },
      );
    }

    return jsonNoStore({ error: 'Failed to generate monthly statement PDF.' }, { status: 500 });
  } finally {
    releaseExportSlot(auth.user.id);
  }
}
