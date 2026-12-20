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
  }
}
