import 'server-only';

import type { MonthlyStatementData } from '@/lib/exports/monthly-statement-types';

/**
 * Placeholder stub replaced by API-10 (Pure-JS pdf-lib + bundled Noto Sans TTF renderer).
 */
export async function renderMonthlyStatementPdf(_data: MonthlyStatementData): Promise<Uint8Array> {
  throw new Error('renderMonthlyStatementPdf is not yet implemented (pending API-10)');
}
