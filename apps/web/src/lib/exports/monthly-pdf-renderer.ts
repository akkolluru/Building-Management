import 'server-only';

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import fontkit from '@pdf-lib/fontkit';
import {
  ACCOUNTING_TIMEZONE,
  formatPaiseToInr,
  type FlatMaintenanceGridDto,
  type MonthlySummaryCategoryTotalDto,
} from '@repo/shared';
import { PDFDocument, rgb, type PDFFont, type PDFPage, type RGB } from 'pdf-lib';

import type {
  MonthlyStatementData,
  MonthlyStatementTransactionRow,
} from '@/lib/exports/monthly-statement-types';

const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const MARGIN_X = 36;
const MARGIN_TOP = 36;
const FOOTER_HEIGHT = 44;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_X * 2;
const BOTTOM_LIMIT = FOOTER_HEIGHT + 14;

const COLORS = {
  inkPrimary: rgb(0.09, 0.11, 0.15),
  inkSecondary: rgb(0.31, 0.36, 0.43),
  inkMuted: rgb(0.46, 0.51, 0.58),
  brand: rgb(0.1, 0.22, 0.42),
  brandLight: rgb(0.93, 0.95, 0.98),
  tableHeaderBg: rgb(0.14, 0.23, 0.37),
  tableHeaderText: rgb(1, 1, 1),
  zebraBg: rgb(0.975, 0.98, 0.99),
  cardBg: rgb(0.965, 0.975, 0.988),
  border: rgb(0.81, 0.85, 0.89),
  borderStrong: rgb(0.62, 0.68, 0.76),
  positive: rgb(0.07, 0.44, 0.22),
  negative: rgb(0.72, 0.12, 0.12),
  warningBg: rgb(1.0, 0.96, 0.86),
  warningBorder: rgb(0.84, 0.56, 0.08),
  warningText: rgb(0.52, 0.3, 0.02),
  alertBg: rgb(0.99, 0.92, 0.92),
  alertBorder: rgb(0.78, 0.18, 0.18),
  alertText: rgb(0.6, 0.09, 0.09),
  white: rgb(1, 1, 1),
} as const;

const MONTH_ABBREVS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

interface BundledFontBytes {
  regular: Uint8Array;
  bold: Uint8Array;
}

let cachedFontBytesPromise: Promise<BundledFontBytes> | null = null;

function resolveFontCandidatePaths(filename: string): string[] {
  const candidates: string[] = [];

  try {
    const moduleDir = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(path.resolve(moduleDir, '../../assets/fonts', filename));
  } catch {
    // Ignore if import.meta.url cannot be converted to a file path in a bundled runtime.
  }

  candidates.push(path.resolve(process.cwd(), 'src/assets/fonts', filename));
  candidates.push(path.resolve(process.cwd(), 'apps/web/src/assets/fonts', filename));

  return Array.from(new Set(candidates));
}

async function readBundledFontFile(filename: string): Promise<Uint8Array> {
  const candidates = resolveFontCandidatePaths(filename);
  const errors: string[] = [];

  for (const candidate of candidates) {
    try {
      const buf = await readFile(candidate);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String(error.code) : 'ERR';
      errors.push(`${candidate} (${code})`);
    }
  }

  throw new Error(`Unable to load bundled font "${filename}". Tried: ${errors.join(', ')}`);
}

/**
 * Loads and caches bundled NotoSans Regular & Bold TTF bytes from disk.
 * Never performs any network fetch.
 */
export async function loadBundledNotoSansFonts(): Promise<BundledFontBytes> {
  if (cachedFontBytesPromise !== null) {
    return cachedFontBytesPromise;
  }

  cachedFontBytesPromise = Promise.all([
    readBundledFontFile('NotoSans-Regular.ttf'),
    readBundledFontFile('NotoSans-Bold.ttf'),
  ])
    .then(([regular, bold]) => ({ regular, bold }))
    .catch((error: unknown) => {
      cachedFontBytesPromise = null;
      throw error;
    });

  return cachedFontBytesPromise;
}

/**
 * Sanitizes arbitrary text so every code point is encodable by the embedded font.
 * Preserves ₹ (U+20B9), ASCII, Latin, and supported punctuation; replaces unsupported
 * characters (such as rare emoji) with '?' and control chars with space.
 */
export function sanitizePdfText(text: string, supportedCodePoints: ReadonlySet<number>): string {
  if (text.length === 0) {
    return '';
  }

  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) {
      continue;
    }

    if (cp === 0x09 || cp === 0x0a || cp === 0x0d) {
      out += ' ';
      continue;
    }

    if (cp < 0x20 || cp === 0x7f) {
      continue;
    }

    if (supportedCodePoints.size > 0) {
      out += supportedCodePoints.has(cp) ? ch : '?';
    } else {
      const isFallbackSafe =
        (cp >= 0x20 && cp <= 0x7e) ||
        cp === 0x20b9 ||
        (cp >= 0xa0 && cp <= 0xff) ||
        (cp >= 0x2013 && cp <= 0x2026);
      out += isFallbackSafe ? ch : '?';
    }
  }

  return out;
}

/** Formats YYYY-MM (e.g. "2026-03") into "Mar 2026". */
export function formatStatementMonth(ym: string): string {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(ym);
  if (!match) {
    return ym;
  }
  const year = match[1]!;
  const monthIdx = Number(match[2]!) - 1;
  const label = MONTH_ABBREVS[monthIdx] ?? match[2]!;
  return `${label} ${year}`;
}

/**
 * Formats an ISO timestamp into "DD MMM YYYY, HH:MM IST" in Asia/Kolkata timezone.
 */
export function formatGeneratedAtIst(isoTimestamp: string): string {
  const parsed = new Date(isoTimestamp);
  if (Number.isNaN(parsed.getTime())) {
    return `${isoTimestamp} IST`;
  }

  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: ACCOUNTING_TIMEZONE,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  const parts = formatter.formatToParts(parsed);
  let day = '';
  let month = '';
  let year = '';
  let hour = '';
  let minute = '';

  for (const part of parts) {
    if (part.type === 'day') day = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'year') year = part.value;
    else if (part.type === 'hour') hour = part.value === '24' ? '00' : part.value;
    else if (part.type === 'minute') minute = part.value;
  }

  return `${day} ${month} ${year}, ${hour}:${minute} IST`;
}

function formatSignedInr(paise: number): string {
  if (paise > 0) {
    return `+${formatPaiseToInr(paise)}`;
  }
  return formatPaiseToInr(paise);
}

type TextAlign = 'left' | 'right' | 'center';

class PdfLayoutContext {
  readonly doc: PDFDocument;
  readonly fontRegular: PDFFont;
  readonly fontBold: PDFFont;
  readonly supportedCodePoints: ReadonlySet<number>;
  page: PDFPage;
  y: number;

  constructor(
    doc: PDFDocument,
    fontRegular: PDFFont,
    fontBold: PDFFont,
    supportedCodePoints: ReadonlySet<number>,
  ) {
    this.doc = doc;
    this.fontRegular = fontRegular;
    this.fontBold = fontBold;
    this.supportedCodePoints = supportedCodePoints;
    this.page = this.doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    this.y = PAGE_HEIGHT - MARGIN_TOP;
  }

  clean(text: string): string {
    return sanitizePdfText(text, this.supportedCodePoints);
  }

  addPage(): void {
    this.page = this.doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    this.y = PAGE_HEIGHT - MARGIN_TOP;
  }

  ensureSpace(requiredHeight: number, onNewPage?: () => void): void {
    if (this.y - requiredHeight < BOTTOM_LIMIT) {
      this.addPage();
      if (onNewPage) {
        onNewPage();
      }
    }
  }

  wrapText(rawText: string, font: PDFFont, fontSize: number, maxWidth: number): string[] {
    const cleaned = this.clean(rawText).trim();
    if (cleaned.length === 0) {
      return [''];
    }

    const words = cleaned.split(/\s+/);
    const lines: string[] = [];
    let current = '';

    const pushHardWrappedWord = (word: string): void => {
      let chunk = '';
      for (const ch of word) {
        const candidate = chunk + ch;
        if (chunk.length > 0 && font.widthOfTextAtSize(candidate, fontSize) > maxWidth) {
          lines.push(chunk);
          chunk = ch;
        } else {
          chunk = candidate;
        }
      }
      if (chunk.length > 0) {
        current = chunk;
      }
    };

    for (const word of words) {
      if (current.length === 0) {
        if (font.widthOfTextAtSize(word, fontSize) <= maxWidth) {
          current = word;
        } else {
          pushHardWrappedWord(word);
        }
        continue;
      }

      const candidate = `${current} ${word}`;
      if (font.widthOfTextAtSize(candidate, fontSize) <= maxWidth) {
        current = candidate;
      } else {
        lines.push(current);
        current = '';
        if (font.widthOfTextAtSize(word, fontSize) <= maxWidth) {
          current = word;
        } else {
          pushHardWrappedWord(word);
        }
      }
    }

    if (current.length > 0) {
      lines.push(current);
    }

    return lines.length > 0 ? lines : [''];
  }

  drawText(
    rawText: string,
    x: number,
    y: number,
    options: {
      font?: PDFFont;
      size: number;
      color?: RGB;
      maxWidth?: number;
      align?: TextAlign;
    },
  ): void {
    const font = options.font ?? this.fontRegular;
    const color = options.color ?? COLORS.inkPrimary;
    const align = options.align ?? 'left';
    const text = this.clean(rawText);
    let drawX = x;

    if (options.maxWidth !== undefined && align !== 'left') {
      const textWidth = font.widthOfTextAtSize(text, options.size);
      if (align === 'right') {
        drawX = x + options.maxWidth - textWidth;
      } else if (align === 'center') {
        drawX = x + (options.maxWidth - textWidth) / 2;
      }
    }

    this.page.drawText(text, {
      x: drawX,
      y,
      size: options.size,
      font,
      color,
    });
  }

  drawDivider(y: number, color: RGB = COLORS.border, thickness = 0.75): void {
    this.page.drawLine({
      start: { x: MARGIN_X, y },
      end: { x: MARGIN_X + CONTENT_WIDTH, y },
      thickness,
      color,
    });
  }

  drawSectionHeader(sectionNumber: number, title: string, minContentAfter = 48): void {
    const headerHeight = 22;
    this.ensureSpace(headerHeight + minContentAfter);

    const topY = this.y;
    const rectY = topY - headerHeight;

    this.page.drawRectangle({
      x: MARGIN_X,
      y: rectY,
      width: CONTENT_WIDTH,
      height: headerHeight,
      color: COLORS.brandLight,
      borderColor: COLORS.border,
      borderWidth: 0.6,
    });

    this.page.drawRectangle({
      x: MARGIN_X,
      y: rectY,
      width: 3.5,
      height: headerHeight,
      color: COLORS.brand,
    });

    this.drawText(`${sectionNumber}. ${title}`, MARGIN_X + 10, rectY + 6.5, {
      font: this.fontBold,
      size: 10,
      color: COLORS.brand,
    });

    this.y = rectY - 8;
  }
}

function drawTopAlertStrip(ctx: PdfLayoutContext): void {
  const message =
    'Post-Month Adjustments Detected: One or more transactions in this period were added, edited, or removed after month-end.';
  const lines = ctx.wrapText(message, ctx.fontBold, 8.5, CONTENT_WIDTH - 20);
  const boxHeight = lines.length * 11 + 12;

  ctx.ensureSpace(boxHeight + 8);
  const boxY = ctx.y - boxHeight;

  ctx.page.drawRectangle({
    x: MARGIN_X,
    y: boxY,
    width: CONTENT_WIDTH,
    height: boxHeight,
    color: COLORS.alertBg,
    borderColor: COLORS.alertBorder,
    borderWidth: 1,
  });

  let textY = ctx.y - 14;
  for (const line of lines) {
    ctx.drawText(line, MARGIN_X + 10, textY, {
      font: ctx.fontBold,
      size: 8.5,
      color: COLORS.alertText,
    });
    textY -= 11;
  }

  ctx.y = boxY - 10;
}

function drawBalanceCards(
  ctx: PdfLayoutContext,
  cards: ReadonlyArray<{ label: string; amountPaise: number; note?: string; highlight?: boolean }>,
): void {
  const gap = 8;
  const cardWidth = (CONTENT_WIDTH - gap * (cards.length - 1)) / cards.length;
  const cardHeight = 46;

  ctx.ensureSpace(cardHeight + 8);
  const cardY = ctx.y - cardHeight;

  cards.forEach((card, idx) => {
    const x = MARGIN_X + idx * (cardWidth + gap);
    const isNegative = card.amountPaise < 0;

    ctx.page.drawRectangle({
      x,
      y: cardY,
      width: cardWidth,
      height: cardHeight,
      color: card.highlight ? COLORS.brandLight : COLORS.cardBg,
      borderColor: isNegative ? COLORS.alertBorder : card.highlight ? COLORS.brand : COLORS.border,
      borderWidth: card.highlight || isNegative ? 1 : 0.7,
    });

    ctx.drawText(card.label, x + 8, cardY + cardHeight - 13, {
      font: ctx.fontBold,
      size: 8,
      color: COLORS.inkSecondary,
    });

    ctx.drawText(formatPaiseToInr(card.amountPaise), x + 8, cardY + 14, {
      font: ctx.fontBold,
      size: 12,
      color: isNegative ? COLORS.negative : card.highlight ? COLORS.brand : COLORS.inkPrimary,
    });

    if (card.note) {
      ctx.drawText(card.note, x + 8, cardY + 4, {
        font: ctx.fontBold,
        size: 7,
        color: isNegative ? COLORS.negative : COLORS.inkMuted,
      });
    }
  });

  ctx.y = cardY - 12;
}

function renderSection1HeaderAndOpening(ctx: PdfLayoutContext, data: MonthlyStatementData): void {
  const { summary } = data;
  const monthLabel = formatStatementMonth(data.month);

  if (summary.post_month_adjustments_detected === true) {
    drawTopAlertStrip(ctx);
  }

  // Title Block
  ctx.drawText('Building Maintenance & Cash Ledger', MARGIN_X, ctx.y - 16, {
    font: ctx.fontBold,
    size: 16,
    color: COLORS.brand,
  });

  ctx.drawText(`Monthly Statement — ${monthLabel}`, MARGIN_X, ctx.y - 31, {
    font: ctx.fontBold,
    size: 11,
    color: COLORS.inkPrimary,
  });

  ctx.drawText(
    `Period: ${summary.period_start_date} to ${summary.period_end_date}`,
    MARGIN_X,
    ctx.y - 44,
    {
      font: ctx.fontRegular,
      size: 8.5,
      color: COLORS.inkSecondary,
    },
  );

  // Right-aligned statement month badge
  const badgeW = 92;
  const badgeH = 26;
  const badgeX = MARGIN_X + CONTENT_WIDTH - badgeW;
  const badgeY = ctx.y - 28;
  ctx.page.drawRectangle({
    x: badgeX,
    y: badgeY,
    width: badgeW,
    height: badgeH,
    color: COLORS.brand,
  });
  ctx.drawText(monthLabel, badgeX, badgeY + 9, {
    font: ctx.fontBold,
    size: 10,
    color: COLORS.white,
    maxWidth: badgeW,
    align: 'center',
  });

  ctx.y -= 54;
  ctx.drawDivider(ctx.y, COLORS.brand, 1.2);
  ctx.y -= 10;

  if (summary.is_partial_inception) {
    const noteText = `Partial Inception Month: Ledger inception begins on ${data.opening_balance_date}. Figures cover ${summary.period_start_date} through ${summary.period_end_date}.`;
    const lines = ctx.wrapText(noteText, ctx.fontBold, 8.2, CONTENT_WIDTH - 20);
    const boxH = lines.length * 11 + 12;
    ctx.ensureSpace(boxH + 8);
    const boxY = ctx.y - boxH;

    ctx.page.drawRectangle({
      x: MARGIN_X,
      y: boxY,
      width: CONTENT_WIDTH,
      height: boxH,
      color: COLORS.warningBg,
      borderColor: COLORS.warningBorder,
      borderWidth: 0.9,
    });

    let lineY = ctx.y - 13.5;
    for (const line of lines) {
      ctx.drawText(line, MARGIN_X + 10, lineY, {
        font: ctx.fontBold,
        size: 8.2,
        color: COLORS.warningText,
      });
      lineY -= 11;
    }

    ctx.y = boxY - 10;
  }

  ctx.drawSectionHeader(1, 'Opening Balances', 56);
  drawBalanceCards(ctx, [
    {
      label: 'Opening Cash Balance',
      amountPaise: summary.opening_cash_paise,
      ...(summary.opening_cash_paise < 0 ? { note: 'Negative bucket' } : {}),
    },
    {
      label: 'Opening Bank / UPI Balance',
      amountPaise: summary.opening_bank_paise,
      ...(summary.opening_bank_paise < 0 ? { note: 'Negative bucket' } : {}),
    },
    {
      label: 'Opening Total Balance',
      amountPaise: summary.opening_total_paise,
      highlight: true,
    },
  ]);
}

function renderSection2IncomeExpenseAndCategories(
  ctx: PdfLayoutContext,
  data: MonthlyStatementData,
): void {
  const { summary } = data;
  ctx.drawSectionHeader(2, 'Cash-Basis Income & Expense Summary + Category Breakdown', 90);

  const colMetric = 179.28;
  const colCash = 114;
  const colBank = 114;
  const colTotal = 116;
  const rowH = 19;

  // Table header
  ctx.ensureSpace(rowH * 4 + 12);
  let rowY = ctx.y - rowH;
  ctx.page.drawRectangle({
    x: MARGIN_X,
    y: rowY,
    width: CONTENT_WIDTH,
    height: rowH,
    color: COLORS.tableHeaderBg,
  });

  ctx.drawText('Summary Metric', MARGIN_X + 6, rowY + 6, {
    font: ctx.fontBold,
    size: 8.5,
    color: COLORS.tableHeaderText,
  });
  ctx.drawText('Cash', MARGIN_X + colMetric, rowY + 6, {
    font: ctx.fontBold,
    size: 8.5,
    color: COLORS.tableHeaderText,
    maxWidth: colCash - 6,
    align: 'right',
  });
  ctx.drawText('Bank / UPI', MARGIN_X + colMetric + colCash, rowY + 6, {
    font: ctx.fontBold,
    size: 8.5,
    color: COLORS.tableHeaderText,
    maxWidth: colBank - 6,
    align: 'right',
  });
  ctx.drawText('Total', MARGIN_X + colMetric + colCash + colBank, rowY + 6, {
    font: ctx.fontBold,
    size: 8.5,
    color: COLORS.tableHeaderText,
    maxWidth: colTotal - 6,
    align: 'right',
  });

  const netCash = summary.credits_cash_paise - summary.debits_cash_paise;
  const netBank = summary.credits_bank_paise - summary.debits_bank_paise;
  const netTotal = summary.total_credits_paise - summary.total_debits_paise;

  const summaryRows: ReadonlyArray<{
    label: string;
    cash: number;
    bank: number;
    total: number;
    isNet?: boolean;
    tone: 'positive' | 'negative' | 'net';
  }> = [
    {
      label: 'Credits (Income)',
      cash: summary.credits_cash_paise,
      bank: summary.credits_bank_paise,
      total: summary.total_credits_paise,
      tone: 'positive',
    },
    {
      label: 'Debits (Expenses)',
      cash: summary.debits_cash_paise,
      bank: summary.debits_bank_paise,
      total: summary.total_debits_paise,
      tone: 'negative',
    },
    {
      label: netTotal >= 0 ? 'Net Surplus' : 'Net Deficit',
      cash: netCash,
      bank: netBank,
      total: netTotal,
      isNet: true,
      tone: 'net',
    },
  ];

  summaryRows.forEach((row, idx) => {
    rowY -= rowH;
    ctx.page.drawRectangle({
      x: MARGIN_X,
      y: rowY,
      width: CONTENT_WIDTH,
      height: rowH,
      color: row.isNet ? COLORS.brandLight : idx % 2 === 1 ? COLORS.zebraBg : COLORS.white,
      borderColor: COLORS.border,
      borderWidth: 0.4,
    });

    const font = row.isNet ? ctx.fontBold : ctx.fontRegular;
    const totalColor =
      row.tone === 'positive'
        ? COLORS.positive
        : row.tone === 'negative'
          ? COLORS.negative
          : row.total >= 0
            ? COLORS.positive
            : COLORS.negative;

    ctx.drawText(row.label, MARGIN_X + 6, rowY + 6, {
      font: row.isNet ? ctx.fontBold : ctx.fontRegular,
      size: 8.5,
      color: COLORS.inkPrimary,
    });

    ctx.drawText(
      row.isNet ? formatSignedInr(row.cash) : formatPaiseToInr(row.cash),
      MARGIN_X + colMetric,
      rowY + 6,
      { font, size: 8.5, color: COLORS.inkPrimary, maxWidth: colCash - 6, align: 'right' },
    );

    ctx.drawText(
      row.isNet ? formatSignedInr(row.bank) : formatPaiseToInr(row.bank),
      MARGIN_X + colMetric + colCash,
      rowY + 6,
      { font, size: 8.5, color: COLORS.inkPrimary, maxWidth: colBank - 6, align: 'right' },
    );

    ctx.drawText(
      row.isNet ? formatSignedInr(row.total) : formatPaiseToInr(row.total),
      MARGIN_X + colMetric + colCash + colBank,
      rowY + 6,
      {
        font: ctx.fontBold,
        size: 8.5,
        color: totalColor,
        maxWidth: colTotal - 6,
        align: 'right',
      },
    );
  });

  ctx.y = rowY - 10;

  // Category Breakdown
  const sortedCategories: MonthlySummaryCategoryTotalDto[] = [...summary.category_totals].sort(
    (a, b) => {
      if (a.kind !== b.kind) {
        return a.kind === 'credit' ? -1 : 1;
      }
      return b.total_paise - a.total_paise;
    },
  );

  ctx.ensureSpace(36);
  ctx.drawText('Category Breakdown', MARGIN_X, ctx.y - 10, {
    font: ctx.fontBold,
    size: 9,
    color: COLORS.inkPrimary,
  });
  ctx.y -= 15;

  if (sortedCategories.length === 0) {
    ctx.drawText(
      'No categorized income or expense transactions in this period.',
      MARGIN_X,
      ctx.y - 10,
      {
        font: ctx.fontRegular,
        size: 8.5,
        color: COLORS.inkMuted,
      },
    );
    ctx.y -= 20;
    return;
  }

  const catColName = 313.28;
  const catColKind = 90;
  const catColTotal = 120;
  const catRowH = 17;

  const drawCategoryHeader = (): void => {
    const hy = ctx.y - catRowH;
    ctx.page.drawRectangle({
      x: MARGIN_X,
      y: hy,
      width: CONTENT_WIDTH,
      height: catRowH,
      color: COLORS.tableHeaderBg,
    });
    ctx.drawText('Category', MARGIN_X + 6, hy + 5, {
      font: ctx.fontBold,
      size: 8,
      color: COLORS.tableHeaderText,
    });
    ctx.drawText('Kind', MARGIN_X + catColName, hy + 5, {
      font: ctx.fontBold,
      size: 8,
      color: COLORS.tableHeaderText,
      maxWidth: catColKind,
      align: 'center',
    });
    ctx.drawText('Amount', MARGIN_X + catColName + catColKind, hy + 5, {
      font: ctx.fontBold,
      size: 8,
      color: COLORS.tableHeaderText,
      maxWidth: catColTotal - 6,
      align: 'right',
    });
    ctx.y = hy;
  };

  ctx.ensureSpace(catRowH * 2);
  drawCategoryHeader();

  const catFontSize = 8;
  const catLineH = 10;

  sortedCategories.forEach((cat, idx) => {
    const nameLines = ctx.wrapText(cat.name, ctx.fontRegular, catFontSize, catColName - 12);
    const rowH = Math.max(catRowH, nameLines.length * catLineH + 7);

    ctx.ensureSpace(rowH, drawCategoryHeader);
    const ry = ctx.y - rowH;
    ctx.page.drawRectangle({
      x: MARGIN_X,
      y: ry,
      width: CONTENT_WIDTH,
      height: rowH,
      color: idx % 2 === 1 ? COLORS.zebraBg : COLORS.white,
      borderColor: COLORS.border,
      borderWidth: 0.35,
    });

    const firstLineY = ctx.y - 12;
    const isCredit = cat.kind === 'credit';
    nameLines.forEach((line, lIdx) => {
      ctx.drawText(line, MARGIN_X + 6, firstLineY - lIdx * catLineH, {
        font: ctx.fontRegular,
        size: catFontSize,
        color: COLORS.inkPrimary,
      });
    });
    ctx.drawText(isCredit ? 'Credit' : 'Debit', MARGIN_X + catColName, firstLineY, {
      font: ctx.fontBold,
      size: catFontSize,
      color: isCredit ? COLORS.positive : COLORS.negative,
      maxWidth: catColKind,
      align: 'center',
    });
    ctx.drawText(
      formatPaiseToInr(cat.total_paise),
      MARGIN_X + catColName + catColKind,
      firstLineY,
      {
        font: ctx.fontBold,
        size: catFontSize,
        color: isCredit ? COLORS.positive : COLORS.negative,
        maxWidth: catColTotal - 6,
        align: 'right',
      },
    );

    ctx.y = ry;
  });

  ctx.y -= 12;
}

function renderSection3InternalTransfers(ctx: PdfLayoutContext, data: MonthlyStatementData): void {
  const { summary } = data;
  ctx.drawSectionHeader(3, 'Internal Transfers', 54);

  const cashToBank = summary.transfers_cash_to_bank_paise;
  const bankToCash = summary.transfers_bank_to_cash_paise;
  const netShift = cashToBank - bankToCash;

  const colW = CONTENT_WIDTH / 3;
  const boxH = 42;
  ctx.ensureSpace(boxH + 8);
  const boxY = ctx.y - boxH;

  const items: ReadonlyArray<{ label: string; value: string; sub: string }> = [
    {
      label: 'Cash -> Bank / UPI',
      value: formatPaiseToInr(cashToBank),
      sub: 'Deposited into bank',
    },
    {
      label: 'Bank / UPI -> Cash',
      value: formatPaiseToInr(bankToCash),
      sub: 'Withdrawn to cash',
    },
    {
      label: 'Net Bucket Shift (Cash -> Bank)',
      value: formatSignedInr(netShift),
      sub: netShift > 0 ? 'Net moved to bank' : netShift < 0 ? 'Net moved to cash' : 'Balanced',
    },
  ];

  items.forEach((item, idx) => {
    const x = MARGIN_X + idx * colW;
    ctx.page.drawRectangle({
      x,
      y: boxY,
      width: colW,
      height: boxH,
      color: idx === 2 ? COLORS.brandLight : COLORS.cardBg,
      borderColor: COLORS.border,
      borderWidth: 0.6,
    });

    ctx.drawText(item.label, x + 8, boxY + boxH - 12, {
      font: ctx.fontBold,
      size: 7.8,
      color: COLORS.inkSecondary,
    });
    ctx.drawText(item.value, x + 8, boxY + 13, {
      font: ctx.fontBold,
      size: 10.5,
      color: COLORS.inkPrimary,
    });
    ctx.drawText(item.sub, x + 8, boxY + 4, {
      font: ctx.fontRegular,
      size: 7,
      color: COLORS.inkMuted,
    });
  });

  ctx.y = boxY - 12;
}

function renderSection4ClosingBalances(ctx: PdfLayoutContext, data: MonthlyStatementData): void {
  const { summary } = data;
  ctx.drawSectionHeader(4, 'Closing Balances (Exact Tie-Out)', 56);

  drawBalanceCards(ctx, [
    {
      label: 'Closing Cash Balance',
      amountPaise: summary.closing_cash_paise,
      ...(summary.closing_cash_paise < 0 ? { note: 'Negative Cash Bucket' } : {}),
    },
    {
      label: 'Closing Bank / UPI Balance',
      amountPaise: summary.closing_bank_paise,
      ...(summary.closing_bank_paise < 0 ? { note: 'Negative Bank Bucket' } : {}),
    },
    {
      label: 'Closing Total Balance',
      amountPaise: summary.closing_total_paise,
      highlight: true,
      ...(summary.closing_total_paise < 0 ? { note: 'Negative Total Balance' } : {}),
    },
  ]);
}

function renderMaintenanceGridTable(ctx: PdfLayoutContext, grid: FlatMaintenanceGridDto): void {
  const cols = {
    flat: 38,
    resident: 124,
    status: 78,
    due: 68,
    paid: 68,
    pending: 68,
    arrears: 79.28,
  } as const;

  const headerH = 19;

  const drawGridHeader = (): void => {
    const hy = ctx.y - headerH;
    ctx.page.drawRectangle({
      x: MARGIN_X,
      y: hy,
      width: CONTENT_WIDTH,
      height: headerH,
      color: COLORS.tableHeaderBg,
    });

    let x = MARGIN_X;
    ctx.drawText('Flat', x + 4, hy + 6, {
      font: ctx.fontBold,
      size: 7.8,
      color: COLORS.tableHeaderText,
    });
    x += cols.flat;

    ctx.drawText('Resident', x + 4, hy + 6, {
      font: ctx.fontBold,
      size: 7.8,
      color: COLORS.tableHeaderText,
    });
    x += cols.resident;

    ctx.drawText('Status', x + 4, hy + 6, {
      font: ctx.fontBold,
      size: 7.8,
      color: COLORS.tableHeaderText,
    });
    x += cols.status;

    ctx.drawText('Due', x, hy + 6, {
      font: ctx.fontBold,
      size: 7.8,
      color: COLORS.tableHeaderText,
      maxWidth: cols.due - 4,
      align: 'right',
    });
    x += cols.due;

    ctx.drawText('Net Paid', x, hy + 6, {
      font: ctx.fontBold,
      size: 7.8,
      color: COLORS.tableHeaderText,
      maxWidth: cols.paid - 4,
      align: 'right',
    });
    x += cols.paid;

    ctx.drawText('Pending', x, hy + 6, {
      font: ctx.fontBold,
      size: 7.8,
      color: COLORS.tableHeaderText,
      maxWidth: cols.pending - 4,
      align: 'right',
    });
    x += cols.pending;

    ctx.drawText('Cum. Arrears', x, hy + 6, {
      font: ctx.fontBold,
      size: 7.8,
      color: COLORS.tableHeaderText,
      maxWidth: cols.arrears - 4,
      align: 'right',
    });

    ctx.y = hy;
  };

  ctx.ensureSpace(headerH + 20);
  drawGridHeader();

  const fontSize = 7.6;
  const lineHeight = 9.5;

  grid.rows.forEach((row, idx) => {
    const flatLines = ctx.wrapText(row.flat_number, ctx.fontBold, fontSize, cols.flat - 8);
    const residentLines = ctx.wrapText(
      row.resident_name_snapshot,
      ctx.fontRegular,
      fontSize,
      cols.resident - 8,
    );
    const statusLabel = row.is_vacant ? `${row.status} (Vacant)` : row.status;
    const statusLines = ctx.wrapText(statusLabel, ctx.fontBold, fontSize, cols.status - 6);
    const lineCount = Math.max(flatLines.length, residentLines.length, statusLines.length, 1);
    const rowH = Math.max(16, lineCount * lineHeight + 6);

    ctx.ensureSpace(rowH, drawGridHeader);
    const ry = ctx.y - rowH;

    ctx.page.drawRectangle({
      x: MARGIN_X,
      y: ry,
      width: CONTENT_WIDTH,
      height: rowH,
      color: idx % 2 === 1 ? COLORS.zebraBg : COLORS.white,
      borderColor: COLORS.border,
      borderWidth: 0.35,
    });

    const firstLineY = ctx.y - 10.5;
    let x = MARGIN_X;

    flatLines.forEach((line, lIdx) => {
      ctx.drawText(line, x + 4, firstLineY - lIdx * lineHeight, {
        font: ctx.fontBold,
        size: fontSize,
        color: COLORS.inkPrimary,
      });
    });
    x += cols.flat;

    residentLines.forEach((line, lIdx) => {
      ctx.drawText(line, x + 4, firstLineY - lIdx * lineHeight, {
        font: ctx.fontRegular,
        size: fontSize,
        color: COLORS.inkPrimary,
      });
    });
    x += cols.resident;

    const statusColor =
      row.status === 'Paid'
        ? COLORS.positive
        : row.status === 'Pending'
          ? COLORS.negative
          : row.status === 'Partial'
            ? COLORS.warningText
            : COLORS.inkMuted;

    statusLines.forEach((line, lIdx) => {
      ctx.drawText(line, x + 4, firstLineY - lIdx * lineHeight, {
        font: ctx.fontBold,
        size: fontSize,
        color: statusColor,
      });
    });
    x += cols.status;

    ctx.drawText(formatPaiseToInr(row.due_paise), x, firstLineY, {
      font: ctx.fontRegular,
      size: fontSize,
      color: COLORS.inkPrimary,
      maxWidth: cols.due - 4,
      align: 'right',
    });
    x += cols.due;

    ctx.drawText(formatPaiseToInr(row.net_paid_paise), x, firstLineY, {
      font: ctx.fontRegular,
      size: fontSize,
      color: row.net_paid_paise > 0 ? COLORS.positive : COLORS.inkPrimary,
      maxWidth: cols.paid - 4,
      align: 'right',
    });
    x += cols.paid;

    ctx.drawText(formatPaiseToInr(row.flat_pending_paise), x, firstLineY, {
      font: ctx.fontRegular,
      size: fontSize,
      color: row.flat_pending_paise > 0 ? COLORS.negative : COLORS.inkMuted,
      maxWidth: cols.pending - 4,
      align: 'right',
    });
    x += cols.pending;

    ctx.drawText(formatPaiseToInr(row.cumulative_arrears_paise), x, firstLineY, {
      font: row.cumulative_arrears_paise > 0 ? ctx.fontBold : ctx.fontRegular,
      size: fontSize,
      color: row.cumulative_arrears_paise > 0 ? COLORS.negative : COLORS.inkMuted,
      maxWidth: cols.arrears - 4,
      align: 'right',
    });

    ctx.y = ry;
  });

  // Totals row
  const totalsH = 20;
  ctx.ensureSpace(totalsH, drawGridHeader);
  const ty = ctx.y - totalsH;
  ctx.page.drawRectangle({
    x: MARGIN_X,
    y: ty,
    width: CONTENT_WIDTH,
    height: totalsH,
    color: COLORS.brandLight,
    borderColor: COLORS.brand,
    borderWidth: 0.7,
  });

  const rateText =
    grid.collection_rate_percent !== null
      ? `Collection Rate: ${grid.collection_rate_percent.toFixed(1)}%`
      : 'Collection Rate: N/A';

  let x = MARGIN_X;
  ctx.drawText('Totals', x + 4, ty + 6.5, {
    font: ctx.fontBold,
    size: 8,
    color: COLORS.brand,
  });
  x += cols.flat;

  ctx.drawText(rateText, x + 4, ty + 6.5, {
    font: ctx.fontBold,
    size: 7.8,
    color: COLORS.brand,
  });
  x += cols.resident + cols.status;

  ctx.drawText(formatPaiseToInr(grid.total_due_paise), x, ty + 6.5, {
    font: ctx.fontBold,
    size: 7.8,
    color: COLORS.inkPrimary,
    maxWidth: cols.due - 4,
    align: 'right',
  });
  x += cols.due;

  ctx.drawText(formatPaiseToInr(grid.total_collected_paise), x, ty + 6.5, {
    font: ctx.fontBold,
    size: 7.8,
    color: COLORS.positive,
    maxWidth: cols.paid - 4,
    align: 'right',
  });
  x += cols.paid;

  ctx.drawText(formatPaiseToInr(grid.total_pending_dues_paise), x, ty + 6.5, {
    font: ctx.fontBold,
    size: 7.8,
    color: grid.total_pending_dues_paise > 0 ? COLORS.negative : COLORS.inkPrimary,
    maxWidth: cols.pending - 4,
    align: 'right',
  });
  x += cols.pending;

  ctx.drawText(formatPaiseToInr(grid.total_cumulative_arrears_paise), x, ty + 6.5, {
    font: ctx.fontBold,
    size: 7.8,
    color: grid.total_cumulative_arrears_paise > 0 ? COLORS.negative : COLORS.inkPrimary,
    maxWidth: cols.arrears - 4,
    align: 'right',
  });

  ctx.y = ty - 10;
}

function renderReconciliationFootnote(ctx: PdfLayoutContext, data: MonthlyStatementData): void {
  const rec = data.summary.reconciliation;
  const monthLabel = formatStatementMonth(data.month);

  const lines: ReadonlyArray<{
    label: string;
    value: string;
    bold?: boolean;
    highlight?: boolean;
  }> = [
    {
      label: 'Cash Maintenance Credits',
      value: formatPaiseToInr(rec.cash_maintenance_credits_paise),
    },
    {
      label: 'Less: Maintenance Refunds',
      value: formatPaiseToInr(rec.cash_maintenance_refunds_paise),
    },
    {
      label: '= Net Cash Maintenance',
      value: formatPaiseToInr(rec.net_cash_maintenance_paise),
      bold: true,
    },
    {
      label: `Minus: Net Arrears/Advances in ${monthLabel} for Other Months (Prior: ${formatPaiseToInr(rec.in_month_for_prior_months_net_paise)}, Future: ${formatPaiseToInr(rec.in_month_for_future_months_net_paise)})`,
      value: formatPaiseToInr(rec.in_month_for_other_months_net_paise),
    },
    {
      label: `Plus: Net Prior/Subsequent-Month Payments/Refunds for ${monthLabel} (Prior: ${formatPaiseToInr(rec.prior_months_for_month_net_paise)}, Future: ${formatPaiseToInr(rec.future_months_for_month_net_paise)})`,
      value: formatPaiseToInr(rec.other_months_for_month_net_paise),
    },
    {
      label: `= Table Net Collected for ${monthLabel}`,
      value: formatPaiseToInr(rec.table_net_collected_paise),
      bold: true,
      highlight: true,
    },
  ];

  const labelMaxW = CONTENT_WIDTH - 122;
  const wrappedEntries = lines.map((entry) => ({
    ...entry,
    wrappedLabel: ctx.wrapText(
      entry.label,
      entry.bold ? ctx.fontBold : ctx.fontRegular,
      7.8,
      labelMaxW,
    ),
  }));

  const titleH = 16;
  const lineH = 10;
  const rowsHeight = wrappedEntries.reduce(
    (sum, item) => sum + item.wrappedLabel.length * lineH + 4,
    0,
  );
  const boxH = titleH + rowsHeight + 10;

  ctx.ensureSpace(boxH + 8);
  const boxY = ctx.y - boxH;

  ctx.page.drawRectangle({
    x: MARGIN_X,
    y: boxY,
    width: CONTENT_WIDTH,
    height: boxH,
    color: COLORS.cardBg,
    borderColor: COLORS.borderStrong,
    borderWidth: 0.8,
  });

  let cursorY = ctx.y - 13;
  ctx.drawText('Closed Basis Reconciliation Footnote', MARGIN_X + 8, cursorY, {
    font: ctx.fontBold,
    size: 8.5,
    color: COLORS.brand,
  });
  cursorY -= 6;
  ctx.page.drawLine({
    start: { x: MARGIN_X + 8, y: cursorY },
    end: { x: MARGIN_X + CONTENT_WIDTH - 8, y: cursorY },
    thickness: 0.5,
    color: COLORS.border,
  });
  cursorY -= 11;

  for (const entry of wrappedEntries) {
    const font = entry.bold ? ctx.fontBold : ctx.fontRegular;
    const color = entry.highlight ? COLORS.brand : COLORS.inkPrimary;

    entry.wrappedLabel.forEach((l, idx) => {
      ctx.drawText(l, MARGIN_X + 8, cursorY - idx * lineH, {
        font,
        size: 7.8,
        color,
      });
    });

    ctx.drawText(entry.value, MARGIN_X + CONTENT_WIDTH - 108, cursorY, {
      font: entry.bold ? ctx.fontBold : ctx.fontRegular,
      size: 7.8,
      color,
      maxWidth: 100,
      align: 'right',
    });

    cursorY -= entry.wrappedLabel.length * lineH + 4;
  }

  ctx.y = boxY - 12;
}

function renderSection5MaintenanceAndReconciliation(
  ctx: PdfLayoutContext,
  data: MonthlyStatementData,
): void {
  const monthLabel = formatStatementMonth(data.month);
  ctx.drawSectionHeader(5, `Flat-Wise Maintenance Table (${monthLabel}) & Reconciliation`, 64);

  if (data.maintenance_grid !== null) {
    renderMaintenanceGridTable(ctx, data.maintenance_grid);
  } else {
    const note = `Maintenance billing grid is not applicable for ${monthLabel} (prior to billing start month ${data.billing_start_month}).`;
    const wrapped = ctx.wrapText(note, ctx.fontRegular, 8.5, CONTENT_WIDTH - 16);
    const boxH = wrapped.length * 11 + 12;
    ctx.ensureSpace(boxH + 8);
    const boxY = ctx.y - boxH;
    ctx.page.drawRectangle({
      x: MARGIN_X,
      y: boxY,
      width: CONTENT_WIDTH,
      height: boxH,
      color: COLORS.cardBg,
      borderColor: COLORS.border,
      borderWidth: 0.6,
    });
    let lineY = ctx.y - 14;
    for (const line of wrapped) {
      ctx.drawText(line, MARGIN_X + 8, lineY, {
        font: ctx.fontRegular,
        size: 8.5,
        color: COLORS.inkSecondary,
      });
      lineY -= 11;
    }
    ctx.y = boxY - 10;
  }

  renderReconciliationFootnote(ctx, data);
}

function formatTransactionTypeMode(tx: MonthlyStatementTransactionRow): string[] {
  if (tx.type === 'transfer') {
    const dir =
      tx.transfer_direction === 'cash_to_bank'
        ? 'Cash -> Bank'
        : tx.transfer_direction === 'bank_to_cash'
          ? 'Bank -> Cash'
          : 'Transfer';
    return ['Transfer', dir];
  }

  const typeLabel = tx.type === 'credit' ? 'Credit' : 'Debit';
  const modeLabel =
    tx.payment_mode === 'cash' ? 'Cash' : tx.payment_mode === 'upi_bank' ? 'Bank / UPI' : '—';
  return [typeLabel, modeLabel];
}

function formatTransactionCategoryFlats(tx: MonthlyStatementTransactionRow): string {
  const base = tx.type === 'transfer' ? 'Internal Transfer' : (tx.category_name ?? 'Uncategorized');
  if (tx.allocations.length === 0) {
    return base;
  }

  const uniqueFlats = Array.from(new Set(tx.allocations.map((a) => a.flat_number)));
  const flatSuffix =
    uniqueFlats.length === 1 ? `Flat ${uniqueFlats[0]!}` : `Flats: ${uniqueFlats.join(', ')}`;
  return `${base} (${flatSuffix})`;
}

function renderSection6Transactions(ctx: PdfLayoutContext, data: MonthlyStatementData): void {
  ctx.drawSectionHeader(6, `Itemized Active Transactions (${data.transactions.length})`, 52);

  if (data.transactions.length === 0) {
    ctx.ensureSpace(22);
    ctx.drawText('No active transactions recorded in this period.', MARGIN_X, ctx.y - 11, {
      font: ctx.fontRegular,
      size: 8.5,
      color: COLORS.inkMuted,
    });
    ctx.y -= 22;
    return;
  }

  const cols = {
    date: 56,
    typeMode: 72,
    category: 96,
    description: 157.28,
    amount: 72,
    recordedBy: 70,
  } as const;

  const headerH = 19;

  const drawTxHeader = (): void => {
    const hy = ctx.y - headerH;
    ctx.page.drawRectangle({
      x: MARGIN_X,
      y: hy,
      width: CONTENT_WIDTH,
      height: headerH,
      color: COLORS.tableHeaderBg,
    });

    let x = MARGIN_X;
    ctx.drawText('Date', x + 4, hy + 6, {
      font: ctx.fontBold,
      size: 7.8,
      color: COLORS.tableHeaderText,
    });
    x += cols.date;

    ctx.drawText('Type / Mode', x + 4, hy + 6, {
      font: ctx.fontBold,
      size: 7.8,
      color: COLORS.tableHeaderText,
    });
    x += cols.typeMode;

    ctx.drawText('Category / Flats', x + 4, hy + 6, {
      font: ctx.fontBold,
      size: 7.8,
      color: COLORS.tableHeaderText,
    });
    x += cols.category;

    ctx.drawText('Description', x + 4, hy + 6, {
      font: ctx.fontBold,
      size: 7.8,
      color: COLORS.tableHeaderText,
    });
    x += cols.description;

    ctx.drawText('Amount', x, hy + 6, {
      font: ctx.fontBold,
      size: 7.8,
      color: COLORS.tableHeaderText,
      maxWidth: cols.amount - 4,
      align: 'right',
    });
    x += cols.amount;

    ctx.drawText('Recorded By', x + 4, hy + 6, {
      font: ctx.fontBold,
      size: 7.8,
      color: COLORS.tableHeaderText,
    });

    ctx.y = hy;
  };

  ctx.ensureSpace(headerH + 22);
  drawTxHeader();

  const fontSize = 7.4;
  const lineH = 9.2;

  data.transactions.forEach((tx, idx) => {
    const typeModeLines = formatTransactionTypeMode(tx);
    const catLines = ctx.wrapText(
      formatTransactionCategoryFlats(tx),
      ctx.fontRegular,
      fontSize,
      cols.category - 8,
    );
    const descPrefix = tx.is_flagged ? '[FLAGGED] ' : '';
    const descLines = ctx.wrapText(
      `${descPrefix}${tx.description}`,
      ctx.fontRegular,
      fontSize,
      cols.description - 8,
    );
    const byLines = ctx.wrapText(
      tx.created_by_name,
      ctx.fontRegular,
      fontSize,
      cols.recordedBy - 8,
    );

    const maxLines = Math.max(
      typeModeLines.length,
      catLines.length,
      descLines.length,
      byLines.length,
      1,
    );
    const rowH = Math.max(18, maxLines * lineH + 7);

    ctx.ensureSpace(rowH, drawTxHeader);
    const ry = ctx.y - rowH;

    ctx.page.drawRectangle({
      x: MARGIN_X,
      y: ry,
      width: CONTENT_WIDTH,
      height: rowH,
      color: idx % 2 === 1 ? COLORS.zebraBg : COLORS.white,
      borderColor: COLORS.border,
      borderWidth: 0.35,
    });

    const firstLineY = ctx.y - 10.5;
    let x = MARGIN_X;

    ctx.drawText(tx.transaction_date, x + 4, firstLineY, {
      font: ctx.fontRegular,
      size: fontSize,
      color: COLORS.inkPrimary,
    });
    x += cols.date;

    const typeColor =
      tx.type === 'credit' ? COLORS.positive : tx.type === 'debit' ? COLORS.negative : COLORS.brand;

    typeModeLines.forEach((line, lIdx) => {
      ctx.drawText(line, x + 4, firstLineY - lIdx * lineH, {
        font: lIdx === 0 ? ctx.fontBold : ctx.fontRegular,
        size: fontSize,
        color: lIdx === 0 ? typeColor : COLORS.inkSecondary,
      });
    });
    x += cols.typeMode;

    catLines.forEach((line, lIdx) => {
      ctx.drawText(line, x + 4, firstLineY - lIdx * lineH, {
        font: ctx.fontRegular,
        size: fontSize,
        color: COLORS.inkPrimary,
      });
    });
    x += cols.category;

    descLines.forEach((line, lIdx) => {
      ctx.drawText(line, x + 4, firstLineY - lIdx * lineH, {
        font: ctx.fontRegular,
        size: fontSize,
        color: tx.is_flagged && lIdx === 0 ? COLORS.warningText : COLORS.inkPrimary,
      });
    });
    x += cols.description;

    ctx.drawText(formatPaiseToInr(tx.amount_paise), x, firstLineY, {
      font: ctx.fontBold,
      size: fontSize,
      color: typeColor,
      maxWidth: cols.amount - 4,
      align: 'right',
    });
    x += cols.amount;

    byLines.forEach((line, lIdx) => {
      ctx.drawText(line, x + 4, firstLineY - lIdx * lineH, {
        font: ctx.fontRegular,
        size: fontSize,
        color: COLORS.inkSecondary,
      });
    });

    ctx.y = ry;
  });

  ctx.y -= 8;
}

function stampFootersOnAllPages(ctx: PdfLayoutContext, data: MonthlyStatementData): void {
  const pages = ctx.doc.getPages();
  const totalPages = pages.length;
  const generatedLabel = `Generated at ${formatGeneratedAtIst(data.generated_at_iso)}`;
  const showPostMonthWarning = data.summary.post_month_adjustments_detected === true;

  pages.forEach((page, index) => {
    const pageNumber = index + 1;
    const dividerY = FOOTER_HEIGHT;

    page.drawLine({
      start: { x: MARGIN_X, y: dividerY },
      end: { x: MARGIN_X + CONTENT_WIDTH, y: dividerY },
      thickness: 0.6,
      color: COLORS.border,
    });

    const footerLineY = showPostMonthWarning ? 29 : 22;

    page.drawText(ctx.clean(generatedLabel), {
      x: MARGIN_X,
      y: footerLineY,
      size: 7.5,
      font: ctx.fontRegular,
      color: COLORS.inkMuted,
    });

    const pageText = ctx.clean(`Page ${pageNumber} of ${totalPages}`);
    const pageTextWidth = ctx.fontBold.widthOfTextAtSize(pageText, 7.5);
    page.drawText(pageText, {
      x: MARGIN_X + CONTENT_WIDTH - pageTextWidth,
      y: footerLineY,
      size: 7.5,
      font: ctx.fontBold,
      color: COLORS.inkSecondary,
    });

    if (showPostMonthWarning) {
      page.drawText(ctx.clean('Post-Month Adjustments Detected'), {
        x: MARGIN_X,
        y: 16,
        size: 7.5,
        font: ctx.fontBold,
        color: COLORS.alertText,
      });
    }
  });
}

/**
 * Pure-JS A4 Portrait monthly statement PDF renderer using `pdf-lib` and bundled Noto Sans TTF fonts.
 * Performs zero network fetches and requires zero headless browser / Chromium dependencies.
 */
export async function renderMonthlyStatementPdf(data: MonthlyStatementData): Promise<Uint8Array> {
  const fontBytes = await loadBundledNotoSansFonts();

  const pdfDoc = await PDFDocument.create();
  pdfDoc.registerFontkit(fontkit);

  const generatedDate = new Date(data.generated_at_iso);
  if (!Number.isNaN(generatedDate.getTime())) {
    pdfDoc.setCreationDate(generatedDate);
    pdfDoc.setModificationDate(generatedDate);
  }
  pdfDoc.setTitle(`Monthly Statement - ${formatStatementMonth(data.month)}`);
  pdfDoc.setSubject(`Building Maintenance & Cash Ledger (${data.month})`);
  pdfDoc.setCreator('Building Maintenance Ledger');
  pdfDoc.setProducer('pdf-lib + Noto Sans');

  const [fontRegular, fontBold] = await Promise.all([
    pdfDoc.embedFont(fontBytes.regular, { subset: true }),
    pdfDoc.embedFont(fontBytes.bold, { subset: true }),
  ]);

  const regularSet = new Set<number>(fontRegular.getCharacterSet());
  const boldSet = new Set<number>(fontBold.getCharacterSet());
  const supportedCodePoints = new Set<number>();
  for (const cp of regularSet) {
    if (boldSet.has(cp)) {
      supportedCodePoints.add(cp);
    }
  }

  const ctx = new PdfLayoutContext(pdfDoc, fontRegular, fontBold, supportedCodePoints);

  renderSection1HeaderAndOpening(ctx, data);
  renderSection2IncomeExpenseAndCategories(ctx, data);
  renderSection3InternalTransfers(ctx, data);
  renderSection4ClosingBalances(ctx, data);
  renderSection5MaintenanceAndReconciliation(ctx, data);
  renderSection6Transactions(ctx, data);
  stampFootersOnAllPages(ctx, data);

  return pdfDoc.save();
}
