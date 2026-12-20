import { inflateSync } from 'node:zlib';

import fontkit from '@pdf-lib/fontkit';
import type { FlatMaintenanceGridDto, FlatMaintenanceGridRowDto } from '@repo/shared';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  formatGeneratedAtIst,
  formatStatementMonth,
  loadBundledNotoSansFonts,
  renderMonthlyStatementPdf,
  sanitizePdfText,
} from '@/lib/exports/monthly-pdf-renderer';
import type {
  MonthlyStatementData,
  MonthlyStatementTransactionRow,
} from '@/lib/exports/monthly-statement-types';

/**
 * Extracts Unicode text drawn on each page of a pdf-lib generated PDF by decoding
 * embedded font /ToUnicode CMaps and inflating page content streams.
 */
async function extractPdfPageTexts(pdfBytes: Uint8Array): Promise<string[]> {
  const doc = await PDFDocument.load(pdfBytes);
  const ctx = doc.context;

  // Build map from font resource name -> (4-hex-digit GID -> Unicode string)
  const decodeStreamBytes = (stream: PDFRawStream): string => {
    const filter = stream.dict.get(PDFName.of('Filter'));
    const raw = stream.contents;
    if (filter && filter.toString() === '/FlateDecode') {
      return inflateSync(Buffer.from(raw)).toString('latin1');
    }
    return Buffer.from(raw).toString('latin1');
  };

  const parseToUnicodeCMap = (cmapText: string): Map<string, string> => {
    const map = new Map<string, string>();
    const bfcharBlocks = cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g);
    for (const block of bfcharBlocks) {
      const body = block[1] ?? '';
      const entries = body.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g);
      for (const entry of entries) {
        const gid = (entry[1] ?? '').toUpperCase().padStart(4, '0');
        const uniHex = entry[2] ?? '';
        const codeUnits: number[] = [];
        for (let i = 0; i < uniHex.length; i += 4) {
          codeUnits.push(Number.parseInt(uniHex.slice(i, i + 4), 16));
        }
        map.set(gid, String.fromCharCode(...codeUnits));
      }
    }

    const bfrangeBlocks = cmapText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g);
    for (const block of bfrangeBlocks) {
      const body = block[1] ?? '';
      const entries = body.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g);
      for (const entry of entries) {
        const start = Number.parseInt(entry[1] ?? '0', 16);
        const end = Number.parseInt(entry[2] ?? '0', 16);
        let dst = Number.parseInt(entry[3] ?? '0', 16);
        for (let code = start; code <= end; code += 1) {
          const gid = code.toString(16).toUpperCase().padStart(4, '0');
          map.set(gid, String.fromCodePoint(dst));
          dst += 1;
        }
      }
    }

    return map;
  };

  const pageTexts: string[] = [];

  for (const page of doc.getPages()) {
    const resources = page.node.Resources();
    const fontMaps = new Map<string, Map<string, string>>();

    if (resources) {
      const fontsObj = resources.get(PDFName.of('Font'));
      const fontsDict = fontsObj ? ctx.lookup(fontsObj) : undefined;
      if (fontsDict instanceof PDFDict) {
        for (const [key, ref] of fontsDict.entries()) {
          const fontDict = ctx.lookup(ref);
          if (!(fontDict instanceof PDFDict)) continue;
          const toUnicodeRef = fontDict.get(PDFName.of('ToUnicode'));
          if (!toUnicodeRef) continue;
          const toUnicodeStream = ctx.lookup(toUnicodeRef);
          if (!(toUnicodeStream instanceof PDFRawStream)) continue;
          const cmap = parseToUnicodeCMap(decodeStreamBytes(toUnicodeStream));
          fontMaps.set(key.asString(), cmap);
        }
      }
    }

    const contentsObj = page.node.Contents();
    if (!contentsObj) {
      pageTexts.push('');
      continue;
    }

    const resolved = ctx.lookup(contentsObj);
    let contentText = '';
    if (resolved instanceof PDFRawStream) {
      contentText = decodeStreamBytes(resolved);
    } else if (resolved instanceof PDFArray) {
      const chunks: string[] = [];
      for (let idx = 0; idx < resolved.size(); idx += 1) {
        const item = ctx.lookup(resolved.get(idx));
        if (item instanceof PDFRawStream) {
          chunks.push(decodeStreamBytes(item));
        }
      }
      contentText = chunks.join('\n');
    }

    let currentFont = '';
    const pieces: string[] = [];
    const tokenRegex = /(\/[A-Za-z0-9_+-]+)\s+[\d.]+\s+Tf|<([0-9A-Fa-f]+)>\s*Tj/g;
    for (const match of contentText.matchAll(tokenRegex)) {
      if (match[1]) {
        currentFont = match[1];
        continue;
      }
      const hex = match[2];
      if (!hex) continue;
      const cmap = fontMaps.get(currentFont) ?? fontMaps.get(currentFont.slice(1));
      if (!cmap) continue;
      let decoded = '';
      for (let i = 0; i < hex.length; i += 4) {
        const gid = hex.slice(i, i + 4).toUpperCase();
        decoded += cmap.get(gid) ?? '';
      }
      pieces.push(decoded);
    }

    pageTexts.push(pieces.join('\n'));
  }

  return pageTexts;
}

function makeTwentyFlatsGrid(billingMonth = '2026-03'): FlatMaintenanceGridDto {
  const rows: FlatMaintenanceGridRowDto[] = Array.from({ length: 20 }, (_, i) => {
    const floor = Math.floor(i / 4) + 1;
    const unit = (i % 4) + 1;
    const flatNumber = `${floor}0${unit}`;
    const isVacant = i === 3 || i === 11;
    const isExempt = i === 19;
    const due = isExempt ? 0 : 250000; // ₹2,500
    const netPaid = isExempt ? 0 : i < 14 ? 250000 : i < 17 ? 100000 : 0;
    const pending = Math.max(0, due - netPaid);
    const status: FlatMaintenanceGridRowDto['status'] = isExempt
      ? 'Exempt'
      : pending === 0
        ? 'Paid'
        : netPaid > 0
          ? 'Partial'
          : 'Pending';

    return {
      flat_id: `flat-${flatNumber}`,
      flat_number: flatNumber,
      sort_order: i + 1,
      resident_name_snapshot: isVacant ? `Owner ${flatNumber}` : `Resident ${flatNumber}`,
      is_vacant: isVacant,
      due_paise: due,
      net_paid_paise: netPaid,
      flat_collected_paise: netPaid,
      flat_pending_paise: pending,
      is_exempt: isExempt,
      status,
      cumulative_arrears_paise: pending + (i === 17 ? 250000 : 0),
    };
  });

  const totalDue = rows.reduce((s, r) => s + r.due_paise, 0);
  const totalCollected = rows.reduce((s, r) => s + r.flat_collected_paise, 0);
  const totalPending = rows.reduce((s, r) => s + r.flat_pending_paise, 0);
  const totalArrears = rows.reduce((s, r) => s + r.cumulative_arrears_paise, 0);

  return {
    billing_month: billingMonth,
    rows,
    total_due_paise: totalDue,
    total_collected_paise: totalCollected,
    total_pending_dues_paise: totalPending,
    collection_rate_percent: totalDue > 0 ? (totalCollected / totalDue) * 100 : null,
    total_cumulative_arrears_paise: totalArrears,
  };
}

function makeSampleStatement(overrides?: Partial<MonthlyStatementData>): MonthlyStatementData {
  const baseTransactions: MonthlyStatementTransactionRow[] = [
    {
      id: 'tx-1',
      transaction_date: '2026-03-02',
      created_at: '2026-03-02T06:00:00.000Z',
      type: 'credit',
      transfer_direction: null,
      payment_mode: 'upi_bank',
      amount_paise: 250000,
      category_slug: 'monthly-maintenance',
      category_name: 'Monthly Maintenance',
      description: 'Flat 101 March maintenance via UPI',
      is_flagged: false,
      created_by_name: 'Asha Treasurer',
      allocations: [
        {
          flat_id: 'flat-101',
          flat_number: '101',
          billing_month: '2026-03',
          amount_paise: 250000,
        },
      ],
    },
    {
      id: 'tx-2',
      transaction_date: '2026-03-05',
      created_at: '2026-03-05T09:15:00.000Z',
      type: 'debit',
      transfer_direction: null,
      payment_mode: 'cash',
      amount_paise: 120050,
      category_slug: 'repairs',
      category_name: 'Repairs & Plumbing',
      description: 'Main overhead tank valve replacement & plumber labour charges',
      is_flagged: true,
      created_by_name: 'Asha Treasurer',
      allocations: [],
    },
    {
      id: 'tx-3',
      transaction_date: '2026-03-10',
      created_at: '2026-03-10T11:30:00.000Z',
      type: 'transfer',
      transfer_direction: 'cash_to_bank',
      payment_mode: null,
      amount_paise: 1000000,
      category_slug: null,
      category_name: null,
      description: 'Deposited collected maintenance cash into SBI building account',
      is_flagged: false,
      created_by_name: 'Ramesh Admin',
      allocations: [],
    },
  ];

  const base: MonthlyStatementData = {
    month: '2026-03',
    generated_at_iso: '2026-04-02T04:45:00.000Z', // 02 Apr 2026, 10:15 IST
    opening_balance_date: '2026-01-01',
    billing_start_month: '2026-01',
    summary: {
      month: '2026-03',
      is_partial_inception: false,
      period_start_date: '2026-03-01',
      period_end_date: '2026-03-31',
      opening_cash_paise: 1500000,
      opening_bank_paise: 4250050,
      opening_total_paise: 5750050,
      credits_cash_paise: 1200000,
      credits_bank_paise: 2800000,
      total_credits_paise: 4000000,
      debits_cash_paise: 450050,
      debits_bank_paise: 1850000,
      total_debits_paise: 2300050,
      transfers_cash_to_bank_paise: 1000000,
      transfers_bank_to_cash_paise: 200000,
      closing_cash_paise: 1449950,
      closing_bank_paise: 6000050,
      closing_total_paise: 7450000,
      category_totals: [
        {
          category_id: 'cat-1',
          slug: 'monthly-maintenance',
          name: 'Monthly Maintenance',
          kind: 'credit',
          total_paise: 3800000,
        },
        {
          category_id: 'cat-2',
          slug: 'parking-fees',
          name: 'Parking Fees',
          kind: 'credit',
          total_paise: 200000,
        },
        {
          category_id: 'cat-3',
          slug: 'electricity',
          name: 'Common Area Electricity',
          kind: 'debit',
          total_paise: 1850000,
        },
        {
          category_id: 'cat-4',
          slug: 'repairs',
          name: 'Repairs & Plumbing',
          kind: 'debit',
          total_paise: 450050,
        },
      ],
      reconciliation: {
        cash_maintenance_credits_paise: 3800000,
        cash_maintenance_refunds_paise: 100000,
        net_cash_maintenance_paise: 3700000,
        in_month_for_month_net_paise: 3300000,
        in_month_for_other_months_net_paise: 400000,
        in_month_for_prior_months_net_paise: 250000,
        in_month_for_future_months_net_paise: 150000,
        other_months_for_month_net_paise: 500000,
        prior_months_for_month_net_paise: 350000,
        future_months_for_month_net_paise: 150000,
        table_net_collected_paise: 3800000,
      },
      post_month_adjustments_detected: false,
    },
    maintenance_grid: makeTwentyFlatsGrid('2026-03'),
    transactions: baseTransactions,
  };

  return {
    ...base,
    ...overrides,
  };
}

describe('monthly-pdf-renderer (API-10)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('performs zero outbound network fetches and produces a valid A4 Portrait PDF', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Outbound network fetch is forbidden during PDF rendering');
    });

    const data = makeSampleStatement();
    const bytes = await renderMonthlyStatementPdf(data);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(bytes.slice(0, 5)).toString('ascii')).toBe('%PDF-');

    const loaded = await PDFDocument.load(bytes);
    expect(loaded.getPageCount()).toBeGreaterThanOrEqual(1);

    for (const page of loaded.getPages()) {
      const { width, height } = page.getSize();
      expect(width).toBeCloseTo(595.28, 1);
      expect(height).toBeCloseTo(841.89, 1);
    }

    const pageTexts = await extractPdfPageTexts(bytes);
    const fullText = pageTexts.join('\n');

    expect(fullText).toContain('Building Maintenance & Cash Ledger');
    expect(fullText).toContain('Mar 2026');
    expect(fullText).toContain('₹15,000');
    expect(fullText).toContain('₹42,500.50');
    expect(fullText).toContain('Cash -> Bank / UPI');
    expect(fullText).toContain('Bank / UPI -> Cash');
    expect(fullText).toContain('Closed Basis Reconciliation Footnote');
    expect(fullText).toContain('Cash Maintenance Credits');
    expect(fullText).toContain('Less: Maintenance Refunds');
    expect(fullText).toContain('= Net Cash Maintenance');
    expect(fullText).toContain('= Table Net Collected for Mar 2026');
    expect(fullText).toContain('Collection Rate:');
    expect(fullText).toContain('(Vacant)');
    expect(fullText).toContain('101');
    expect(fullText).toContain('504');
    expect(fullText).toContain('Generated at 02 Apr 2026, 10:15 IST');
    expect(fullText).toContain(`Page 1 of ${loaded.getPageCount()}`);
  });

  it('verifies bundled NotoSans Regular & Bold TTF fonts include the ₹ (U+20B9) glyph', async () => {
    const { regular, bold } = await loadBundledNotoSansFonts();
    expect(regular.byteLength).toBeGreaterThan(100_000);
    expect(bold.byteLength).toBeGreaterThan(100_000);

    const doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    const regularFont = await doc.embedFont(regular, { subset: true });
    const boldFont = await doc.embedFont(bold, { subset: true });

    expect(regularFont.getCharacterSet()).toContain(0x20b9);
    expect(boldFont.getCharacterSet()).toContain(0x20b9);
  });

  it('renders Partial Inception Month badge only when is_partial_inception is true', async () => {
    const fullMonthData = makeSampleStatement();
    const partialData = makeSampleStatement({
      opening_balance_date: '2026-03-14',
      summary: {
        ...fullMonthData.summary,
        is_partial_inception: true,
        period_start_date: '2026-03-14',
      },
    });

    const [fullBytes, partialBytes] = await Promise.all([
      renderMonthlyStatementPdf(fullMonthData),
      renderMonthlyStatementPdf(partialData),
    ]);

    const fullText = (await extractPdfPageTexts(fullBytes)).join('\n');
    const partialText = (await extractPdfPageTexts(partialBytes)).join('\n');

    expect(fullText).not.toContain('Partial Inception Month');
    expect(partialText).toContain('Partial Inception Month');
    expect(partialText).toContain('2026-03-14');
  });

  it('renders Post-Month Adjustments Detected notice strictly when post_month_adjustments_detected === true', async () => {
    const base = makeSampleStatement();
    const trueData = makeSampleStatement({
      summary: { ...base.summary, post_month_adjustments_detected: true },
    });
    const falseData = makeSampleStatement({
      summary: { ...base.summary, post_month_adjustments_detected: false },
    });
    const nullData = makeSampleStatement({
      summary: { ...base.summary, post_month_adjustments_detected: null },
    });

    const [trueBytes, falseBytes, nullBytes] = await Promise.all([
      renderMonthlyStatementPdf(trueData),
      renderMonthlyStatementPdf(falseData),
      renderMonthlyStatementPdf(nullData),
    ]);

    const truePages = await extractPdfPageTexts(trueBytes);
    const falseText = (await extractPdfPageTexts(falseBytes)).join('\n');
    const nullText = (await extractPdfPageTexts(nullBytes)).join('\n');

    for (const pageText of truePages) {
      expect(pageText).toContain('Post-Month Adjustments Detected');
    }
    expect(falseText).not.toContain('Post-Month Adjustments Detected');
    expect(nullText).not.toContain('Post-Month Adjustments Detected');

    // Deterministic output for false vs null (both omit warning)
    expect(Buffer.compare(Buffer.from(falseBytes), Buffer.from(nullBytes))).toBe(0);
  });

  it('paginates cleanly across multiple pages with 65 transactions and repeats column headers', async () => {
    const manyTransactions: MonthlyStatementTransactionRow[] = Array.from(
      { length: 65 },
      (_, idx) => {
        const day = String((idx % 28) + 1).padStart(2, '0');
        return {
          id: `tx-bulk-${idx + 1}`,
          transaction_date: `2026-03-${day}`,
          created_at: `2026-03-${day}T08:00:00.000Z`,
          type: idx % 5 === 0 ? 'debit' : 'credit',
          transfer_direction: null,
          payment_mode: idx % 2 === 0 ? 'upi_bank' : 'cash',
          amount_paise: 125000 + idx * 100,
          category_slug: idx % 5 === 0 ? 'repairs' : 'monthly-maintenance',
          category_name: idx % 5 === 0 ? 'Repairs & Plumbing' : 'Monthly Maintenance',
          description: `Transaction #${idx + 1} with a moderately long description to exercise clean multi-line text wrapping in A4 portrait layout`,
          is_flagged: idx % 17 === 0,
          created_by_name: idx % 2 === 0 ? 'Asha Treasurer' : 'Ramesh Admin',
          allocations:
            idx % 5 === 0
              ? []
              : [
                  {
                    flat_id: `flat-10${(idx % 4) + 1}`,
                    flat_number: `10${(idx % 4) + 1}`,
                    billing_month: '2026-03',
                    amount_paise: 125000 + idx * 100,
                  },
                ],
        };
      },
    );

    const data = makeSampleStatement({ transactions: manyTransactions });
    const bytes = await renderMonthlyStatementPdf(data);
    const loaded = await PDFDocument.load(bytes);
    const pageCount = loaded.getPageCount();

    expect(pageCount).toBeGreaterThanOrEqual(2);

    const pageTexts = await extractPdfPageTexts(bytes);
    expect(pageTexts.length).toBe(pageCount);

    pageTexts.forEach((text, idx) => {
      expect(text).toContain(`Page ${idx + 1} of ${pageCount}`);
      expect(text).toContain('Generated at 02 Apr 2026, 10:15 IST');
    });

    // Continued transaction pages repeat the table column headers
    const pagesWithTxHeaders = pageTexts.filter(
      (t) => t.includes('Type / Mode') && t.includes('Recorded By'),
    );
    expect(pagesWithTxHeaders.length).toBeGreaterThanOrEqual(2);
  });

  it('handles maintenance_grid === null, negative closing buckets, and emoji/unusual Unicode safely', async () => {
    const base = makeSampleStatement();
    const edgeData = makeSampleStatement({
      month: '2025-12',
      billing_start_month: '2026-01',
      maintenance_grid: null,
      summary: {
        ...base.summary,
        month: '2025-12',
        period_start_date: '2025-12-01',
        period_end_date: '2025-12-31',
        closing_cash_paise: -50000,
        closing_bank_paise: 100000,
        closing_total_paise: 50000,
        category_totals: [],
      },
      transactions: [
        {
          id: 'tx-emoji',
          transaction_date: '2025-12-15',
          created_at: '2025-12-15T10:00:00.000Z',
          type: 'debit',
          transfer_direction: null,
          payment_mode: 'cash',
          amount_paise: 50000,
          category_slug: 'misc',
          category_name: 'Misc 🧹✨',
          description: 'Water tanker 🚰🔥 ₹500 paid\nwith newline\tand rare emoji 🏡🎉',
          is_flagged: false,
          created_by_name: 'Treasurer 🚀',
          allocations: [],
        },
      ],
    });

    const bytes = await renderMonthlyStatementPdf(edgeData);
    expect(Buffer.from(bytes.slice(0, 5)).toString('ascii')).toBe('%PDF-');

    const pageTexts = await extractPdfPageTexts(bytes);
    const fullText = pageTexts.join('\n');

    expect(fullText).toContain('Negative Cash Bucket');
    expect(fullText).toContain('Maintenance billing grid is not applicable');
    expect(fullText).toContain('Closed Basis Reconciliation Footnote');
    expect(fullText).toContain('₹500');
  });

  it('exposes accurate pure formatting & sanitization helpers', () => {
    expect(formatStatementMonth('2026-03')).toBe('Mar 2026');
    expect(formatStatementMonth('2025-12')).toBe('Dec 2025');
    expect(formatGeneratedAtIst('2026-04-02T04:45:00.000Z')).toBe('02 Apr 2026, 10:15 IST');

    const supported = new Set<number>([0x20, 0x41, 0x20b9, 0x35, 0x30]); // ' ', 'A', '₹', '5', '0'
    expect(sanitizePdfText('A ₹50 🚀\n', supported)).toBe('A ₹50 ? ');
  });
});
