import { assertSafePaiseInteger } from '@repo/shared';
import { formatIstTimestamp } from '@/lib/admin/ledger';
import {
  formatPaymentMode,
  formatTransactionType,
  formatTransferDirection,
  type LedgerAllocationDto,
  type LedgerItemDto,
  resolveDisplayName,
} from '@/lib/member/ledger';

export type CsvCellValue = string | number | boolean | null | undefined;

export const UTF8_BOM = '\uFEFF';

export interface BuildLedgerCsvOptions {
  includeDeletedColumns?: boolean;
}

const FORMULA_INJECTION_REGEX = /^\s*[=+\-@]|^[\t\r]/;
const CSV_NEEDS_QUOTES_REGEX = /[",\r\n]/;

const BASE_LEDGER_CSV_HEADERS = [
  'Transaction ID',
  'Date (IST)',
  'Type',
  'Category',
  'Payment Mode',
  'Transfer Direction',
  'Amount (INR)',
  'Description',
  'Maintenance Allocations',
  'Flagged',
  'Flag Note',
  'Has Receipt',
  'Recorded By',
  'Created At (IST)',
] as const;

const DELETED_LEDGER_CSV_HEADERS = ['Deleted At (IST)', 'Delete Reason'] as const;

/**
 * Neutralizes spreadsheet formula injection (CWE-1236) by prefixing a single quote
 * when a cell starts with `=`, `+`, `-`, `@` (including after leading whitespace) or `\t` / `\r`.
 */
export function neutralizeCsvFormula(raw: string): string {
  if (raw.length === 0) {
    return raw;
  }
  return FORMULA_INJECTION_REGEX.test(raw) ? `'${raw}` : raw;
}

/**
 * Serializes a single CSV cell using formula-injection neutralization and RFC 4180 quoting.
 */
export function escapeCsvCell(value: CsvCellValue): string {
  if (value === null || value === undefined) {
    return '';
  }

  let stringValue: string;
  if (typeof value === 'boolean') {
    stringValue = value ? 'true' : 'false';
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return '';
    }
    stringValue = String(value);
  } else {
    stringValue = value;
  }

  const neutralized = neutralizeCsvFormula(stringValue);
  if (CSV_NEEDS_QUOTES_REGEX.test(neutralized)) {
    return `"${neutralized.replaceAll('"', '""')}"`;
  }
  return neutralized;
}

/**
 * Builds an RFC 4180 CSV document (UTF-8 BOM + CRLF line endings) from headers and row tuples.
 */
export function buildCsv(
  headers: readonly string[],
  rows: readonly (readonly CsvCellValue[])[],
): string {
  if (headers.length === 0) {
    throw new Error('CSV headers must contain at least one column.');
  }

  const lines: string[] = [headers.map((header) => escapeCsvCell(header)).join(',')];

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex]!;
    if (row.length !== headers.length) {
      throw new Error(`CSV row ${rowIndex} has ${row.length} columns; expected ${headers.length}.`);
    }
    lines.push(row.map((cell) => escapeCsvCell(cell)).join(','));
  }

  return `${UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

/**
 * Converts integer paise into an exact 2-decimal INR string using pure integer arithmetic.
 */
export function formatPaiseToCsvDecimal(paise: number): string {
  assertSafePaiseInteger(paise, 'paise');

  const isNegative = paise < 0;
  const absBig = isNegative ? -BigInt(paise) : BigInt(paise);
  const whole = absBig / 100n;
  const rem = Number(absBig % 100n);
  return `${isNegative ? '-' : ''}${whole}.${String(rem).padStart(2, '0')}`;
}

/**
 * Formats maintenance allocations into a compact human-readable cell value.
 */
export function formatAllocationsForCsv(allocations: readonly LedgerAllocationDto[]): string {
  if (allocations.length === 0) {
    return '';
  }

  return allocations
    .map(
      (alloc) =>
        `${alloc.flat_number} (${alloc.billing_month}: ${formatPaiseToCsvDecimal(alloc.amount_paise)})`,
    )
    .join('; ');
}

/**
 * Serializes filtered ledger rows into a formula-safe, privacy-safe RFC 4180 CSV string.
 */
export function buildLedgerCsv(
  items: readonly LedgerItemDto[],
  displayNameLookup: Readonly<Record<string, string>>,
  options?: BuildLedgerCsvOptions,
): string {
  const includeDeletedColumns = options?.includeDeletedColumns === true;
  const headers: readonly string[] = includeDeletedColumns
    ? [...BASE_LEDGER_CSV_HEADERS, ...DELETED_LEDGER_CSV_HEADERS]
    : BASE_LEDGER_CSV_HEADERS;

  const rows: CsvCellValue[][] = items.map((item) => {
    const baseRow: CsvCellValue[] = [
      item.id,
      item.transaction_date,
      formatTransactionType(item.type),
      item.category_name ?? '',
      formatPaymentMode(item.payment_mode) ?? '',
      formatTransferDirection(item.transfer_direction) ?? '',
      formatPaiseToCsvDecimal(item.amount_paise),
      item.description,
      formatAllocationsForCsv(item.allocations),
      item.is_flagged ? 'Yes' : 'No',
      item.flag_note ?? '',
      item.receipt_storage_path ? 'Yes' : 'No',
      resolveDisplayName(item.created_by, displayNameLookup),
      formatIstTimestamp(item.created_at),
    ];

    if (!includeDeletedColumns) {
      return baseRow;
    }

    return [
      ...baseRow,
      item.deleted_at ? formatIstTimestamp(item.deleted_at) : '',
      item.delete_reason ?? '',
    ];
  });

  return buildCsv(headers, rows);
}
