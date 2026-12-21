import 'server-only';

import {
  addMonthsYm,
  CategoryKindSchema,
  type FlatMaintenanceGridDto,
  getCurrentIstMonth,
  IsoDateSchema,
  MAX_ADVANCE_MONTHS,
  type MonthlySummaryDto,
  monthEndDate,
  PaymentModeSchema,
  TransactionTypeSchema,
  TransferDirectionSchema,
  UuidSchema,
  YearMonthSchema,
} from '@repo/shared';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type {
  MonthlyStatementAllocationRow,
  MonthlyStatementData,
  MonthlyStatementTransactionRow,
} from '@/lib/exports/monthly-statement-types';
import { parseActiveUserDisplayNames } from '@/lib/member/ledger';
import { parseFlatMaintenanceGrid } from '@/lib/member/maintenance';

export const TRANSACTIONS_PAGE_SIZE = 1000;
export const MAX_STATEMENT_PAGES = 100;
const FALLBACK_CREATOR_NAME = 'Committee Member';

const SafeIntSchema = z.number().int().safe();

export const MonthlySummaryCategoryTotalSchema = z.object({
  category_id: UuidSchema,
  slug: z.string().min(1),
  name: z.string().min(1),
  kind: CategoryKindSchema,
  total_paise: SafeIntSchema,
});

export const MonthlySummaryReconciliationSchema = z.object({
  cash_maintenance_credits_paise: SafeIntSchema,
  cash_maintenance_refunds_paise: SafeIntSchema,
  net_cash_maintenance_paise: SafeIntSchema,
  in_month_for_month_net_paise: SafeIntSchema,
  in_month_for_other_months_net_paise: SafeIntSchema,
  in_month_for_prior_months_net_paise: SafeIntSchema,
  in_month_for_future_months_net_paise: SafeIntSchema,
  other_months_for_month_net_paise: SafeIntSchema,
  prior_months_for_month_net_paise: SafeIntSchema,
  future_months_for_month_net_paise: SafeIntSchema,
  table_net_collected_paise: SafeIntSchema,
});

export const MonthlySummaryDtoSchema = z.object({
  month: YearMonthSchema,
  is_partial_inception: z.boolean(),
  period_start_date: IsoDateSchema,
  period_end_date: IsoDateSchema,
  opening_cash_paise: SafeIntSchema,
  opening_bank_paise: SafeIntSchema,
  opening_total_paise: SafeIntSchema,
  credits_cash_paise: SafeIntSchema,
  credits_bank_paise: SafeIntSchema,
  total_credits_paise: SafeIntSchema,
  debits_cash_paise: SafeIntSchema,
  debits_bank_paise: SafeIntSchema,
  total_debits_paise: SafeIntSchema,
  transfers_cash_to_bank_paise: SafeIntSchema,
  transfers_bank_to_cash_paise: SafeIntSchema,
  closing_cash_paise: SafeIntSchema,
  closing_bank_paise: SafeIntSchema,
  closing_total_paise: SafeIntSchema,
  category_totals: z.array(MonthlySummaryCategoryTotalSchema),
  reconciliation: MonthlySummaryReconciliationSchema,
  post_month_adjustments_detected: z.boolean().nullable(),
});

const AppSettingsExportSchema = z.object({
  opening_balance_date: IsoDateSchema,
  billing_start_month: YearMonthSchema,
});

const JoinedCategorySchema = z.object({
  slug: z.string().min(1),
  name: z.string().min(1),
  kind: CategoryKindSchema,
});

const JoinedFlatSchema = z.object({
  flat_number: z.string().min(1),
});

const RawMaintenanceAllocationRowSchema = z.object({
  flat_id: UuidSchema,
  billing_month: YearMonthSchema,
  amount_paise: SafeIntSchema,
  flat: z.union([JoinedFlatSchema, z.array(JoinedFlatSchema)]).nullable(),
});

const RawTransactionRowSchema = z.object({
  id: UuidSchema,
  transaction_date: IsoDateSchema,
  created_at: z.string().min(1),
  type: TransactionTypeSchema,
  transfer_direction: TransferDirectionSchema.nullable(),
  payment_mode: PaymentModeSchema.nullable(),
  amount_paise: SafeIntSchema,
  description: z.string(),
  is_flagged: z.boolean(),
  created_by: UuidSchema,
  category: z.union([JoinedCategorySchema, z.array(JoinedCategorySchema)]).nullable(),
  maintenance_allocations: z.array(RawMaintenanceAllocationRowSchema).nullable().optional(),
});

export class InvalidMonthError extends Error {
  readonly rawMonth: string | null;

  constructor(rawMonth: string | null, message = 'Invalid or missing month. Expected YYYY-MM.') {
    super(message);
    this.name = 'InvalidMonthError';
    this.rawMonth = rawMonth;
  }
}

export class PreInceptionMonthError extends Error {
  readonly month: string;
  readonly monthEndDate: string;
  readonly openingBalanceDate: string;

  constructor(month: string, endDate: string, openingBalanceDate: string) {
    super(
      `Month ${month} (ending ${endDate}) is prior to opening balance date (${openingBalanceDate}).`,
    );
    this.name = 'PreInceptionMonthError';
    this.month = month;
    this.monthEndDate = endDate;
    this.openingBalanceDate = openingBalanceDate;
  }
}

export class MonthlyStatementTieOutError extends Error {
  readonly discrepancies: readonly string[];

  constructor(discrepancies: readonly string[]) {
    super(
      `Monthly statement tie-out failed (${discrepancies.length}): ${discrepancies.join('; ')}`,
    );
    this.name = 'MonthlyStatementTieOutError';
    this.discrepancies = [...discrepancies];
  }
}

export function parseMonthlySummaryDto(raw: unknown): MonthlySummaryDto {
  const parsed = MonthlySummaryDtoSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid get_monthly_summary() payload: ${parsed.error.message}`);
  }
  return parsed.data;
}

function unwrapSingleJoin<T>(value: T | readonly T[] | null | undefined): T | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (Array.isArray(value)) {
    return value[0] ?? null;
  }
  return value as T;
}

function mapRawTransactionRow(
  raw: z.infer<typeof RawTransactionRowSchema>,
  displayNamesById: ReadonlyMap<string, string>,
): MonthlyStatementTransactionRow {
  const category = unwrapSingleJoin(raw.category);
  const rawAllocations = raw.maintenance_allocations ?? [];
  const allocations: MonthlyStatementAllocationRow[] = rawAllocations.map((allocation) => {
    const flat = unwrapSingleJoin(allocation.flat);
    if (!flat) {
      throw new Error(
        `Missing flat relation for maintenance allocation (flat_id=${allocation.flat_id}) on transaction ${raw.id}.`,
      );
    }
    return {
      flat_id: allocation.flat_id,
      flat_number: flat.flat_number,
      billing_month: allocation.billing_month,
      amount_paise: allocation.amount_paise,
    };
  });

  return {
    id: raw.id,
    transaction_date: raw.transaction_date,
    created_at: raw.created_at,
    type: raw.type,
    transfer_direction: raw.transfer_direction,
    payment_mode: raw.payment_mode,
    amount_paise: raw.amount_paise,
    category_slug: category?.slug ?? null,
    category_name: category?.name ?? null,
    description: raw.description,
    is_flagged: raw.is_flagged,
    created_by_name: displayNamesById.get(raw.created_by) ?? FALLBACK_CREATOR_NAME,
    allocations,
  };
}

export async function fetchActiveTransactionsInPeriod(
  supabase: SupabaseClient,
  periodStartDate: string,
  periodEndDate: string,
  displayNamesById: ReadonlyMap<string, string>,
): Promise<MonthlyStatementTransactionRow[]> {
  const seenIds = new Set<string>();
  const rows: MonthlyStatementTransactionRow[] = [];
  let pageCount = 0;

  while (true) {
    if (pageCount >= MAX_STATEMENT_PAGES) {
      throw new Error(
        `Monthly statement transactions exceeded maximum page limit (${MAX_STATEMENT_PAGES}).`,
      );
    }

    const offset = pageCount * TRANSACTIONS_PAGE_SIZE;
    const { data, error } = await supabase
      .from('transactions')
      .select(
        'id, transaction_date, created_at, type, transfer_direction, payment_mode, amount_paise, description, is_flagged, created_by, category:categories(slug, name, kind), maintenance_allocations(flat_id, billing_month, amount_paise, flat:flats(flat_number))',
      )
      .is('deleted_at', null)
      .gte('transaction_date', periodStartDate)
      .lte('transaction_date', periodEndDate)
      .order('transaction_date', { ascending: true })
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(offset, offset + TRANSACTIONS_PAGE_SIZE - 1);

    if (error) {
      throw new Error(`Failed to fetch monthly transactions at offset ${offset}: ${error.message}`);
    }

    const parsedChunk = z.array(RawTransactionRowSchema).safeParse(data ?? []);
    if (!parsedChunk.success) {
      throw new Error(
        `Invalid transactions payload at offset ${offset}: ${parsedChunk.error.message}`,
      );
    }

    if (parsedChunk.data.length === 0) {
      break;
    }

    let added = 0;
    for (const rawRow of parsedChunk.data) {
      if (!seenIds.has(rawRow.id)) {
        seenIds.add(rawRow.id);
        rows.push(mapRawTransactionRow(rawRow, displayNamesById));
        added += 1;
      }
    }

    if (added === 0) {
      throw new Error(
        `Monthly statement transaction pagination stalled on duplicate page at offset ${offset}.`,
      );
    }

    pageCount += 1;

    if (parsedChunk.data.length < TRANSACTIONS_PAGE_SIZE) {
      break;
    }
  }

  return rows;
}

/**
 * Assembles the complete monthly statement dataset strictly via the caller's RLS-scoped Supabase client.
 */
export async function assembleMonthlyStatementData(
  supabase: SupabaseClient,
  month: string,
  options?: { now?: Date },
): Promise<MonthlyStatementData> {
  const parsedMonth = YearMonthSchema.safeParse(month);
  if (!parsedMonth.success) {
    throw new InvalidMonthError(month);
  }
  const validatedMonth = parsedMonth.data;

  const { data: settingsData, error: settingsError } = await supabase
    .from('app_settings')
    .select('opening_balance_date, billing_start_month')
    .eq('id', 1)
    .single();

  if (settingsError) {
    throw new Error(`Failed to fetch app_settings: ${settingsError.message}`);
  }

  const parsedSettings = AppSettingsExportSchema.safeParse(settingsData);
  if (!parsedSettings.success) {
    throw new Error(`Invalid app_settings payload: ${parsedSettings.error.message}`);
  }

  const { opening_balance_date, billing_start_month } = parsedSettings.data;
  const endDate = monthEndDate(validatedMonth);
  if (endDate < opening_balance_date) {
    throw new PreInceptionMonthError(validatedMonth, endDate, opening_balance_date);
  }

  const now = options?.now ?? new Date();
  const maxAllowedMonth = addMonthsYm(getCurrentIstMonth(now), MAX_ADVANCE_MONTHS);
  const shouldFetchMaintenanceGrid =
    validatedMonth >= billing_start_month && validatedMonth <= maxAllowedMonth;

  const [summaryResult, displayNamesResult, gridResult] = await Promise.all([
    supabase.rpc('get_monthly_summary', { p_month: validatedMonth }),
    supabase.rpc('get_active_user_display_names'),
    shouldFetchMaintenanceGrid
      ? supabase.rpc('get_flat_maintenance_grid', { p_month: validatedMonth })
      : Promise.resolve({ data: null, error: null }),
  ]);

  if (summaryResult.error) {
    throw new Error(`Failed to fetch get_monthly_summary: ${summaryResult.error.message}`);
  }
  const summary = parseMonthlySummaryDto(summaryResult.data);

  if (displayNamesResult.error) {
    throw new Error(
      `Failed to fetch get_active_user_display_names: ${displayNamesResult.error.message}`,
    );
  }
  const displayNames = parseActiveUserDisplayNames(displayNamesResult.data ?? []);
  const displayNamesById = new Map<string, string>(
    displayNames.map((user) => [user.id, user.full_name.trim() || FALLBACK_CREATOR_NAME]),
  );

  let maintenanceGrid: FlatMaintenanceGridDto | null = null;
  if (shouldFetchMaintenanceGrid) {
    if (gridResult.error) {
      throw new Error(`Failed to fetch get_flat_maintenance_grid: ${gridResult.error.message}`);
    }
    maintenanceGrid = parseFlatMaintenanceGrid(gridResult.data);
  }

  const transactions = await fetchActiveTransactionsInPeriod(
    supabase,
    summary.period_start_date,
    summary.period_end_date,
    displayNamesById,
  );

  return {
    month: validatedMonth,
    generated_at_iso: now.toISOString(),
    opening_balance_date,
    billing_start_month,
    summary,
    maintenance_grid: maintenanceGrid,
    transactions,
  };
}

function checkEqual(
  discrepancies: string[],
  label: string,
  actual: number,
  expected: number,
): void {
  if (actual !== expected) {
    discrepancies.push(`${label}: expected ${expected} paise, got ${actual} paise`);
  }
}

/**
 * Fail-closed mathematical tie-out verifier for a MonthlyStatementData payload.
 * Throws `MonthlyStatementTieOutError` listing every discrepancy if any invariant fails.
 */
export function verifyMonthlyStatementTieOut(data: MonthlyStatementData): void {
  const discrepancies: string[] = [];
  const { summary, transactions, maintenance_grid } = data;
  const { reconciliation } = summary;

  // 1. Opening total = opening cash + opening bank
  checkEqual(
    discrepancies,
    'opening_total_paise === opening_cash_paise + opening_bank_paise',
    summary.opening_total_paise,
    summary.opening_cash_paise + summary.opening_bank_paise,
  );

  // 2. Total credits = credits cash + credits bank
  checkEqual(
    discrepancies,
    'total_credits_paise === credits_cash_paise + credits_bank_paise',
    summary.total_credits_paise,
    summary.credits_cash_paise + summary.credits_bank_paise,
  );

  // 3. Total debits = debits cash + debits bank
  checkEqual(
    discrepancies,
    'total_debits_paise === debits_cash_paise + debits_bank_paise',
    summary.total_debits_paise,
    summary.debits_cash_paise + summary.debits_bank_paise,
  );

  // 4. Closing cash balance continuity
  checkEqual(
    discrepancies,
    'closing_cash_paise continuity',
    summary.closing_cash_paise,
    summary.opening_cash_paise +
      summary.credits_cash_paise -
      summary.debits_cash_paise +
      summary.transfers_bank_to_cash_paise -
      summary.transfers_cash_to_bank_paise,
  );

  // 5. Closing bank balance continuity
  checkEqual(
    discrepancies,
    'closing_bank_paise continuity',
    summary.closing_bank_paise,
    summary.opening_bank_paise +
      summary.credits_bank_paise -
      summary.debits_bank_paise +
      summary.transfers_cash_to_bank_paise -
      summary.transfers_bank_to_cash_paise,
  );

  // 6. Closing total = closing cash + closing bank
  checkEqual(
    discrepancies,
    'closing_total_paise === closing_cash_paise + closing_bank_paise',
    summary.closing_total_paise,
    summary.closing_cash_paise + summary.closing_bank_paise,
  );

  // 7. Itemized active transactions recomputation
  let txCreditsCash = 0;
  let txCreditsBank = 0;
  let txDebitsCash = 0;
  let txDebitsBank = 0;
  let txTransfersCashToBank = 0;
  let txTransfersBankToCash = 0;

  for (const tx of transactions) {
    switch (tx.type) {
      case 'credit': {
        if (tx.payment_mode === 'cash') {
          txCreditsCash += tx.amount_paise;
        } else if (tx.payment_mode === 'upi_bank') {
          txCreditsBank += tx.amount_paise;
        } else {
          discrepancies.push(`transaction ${tx.id}: credit missing valid payment_mode`);
        }
        break;
      }
      case 'debit': {
        if (tx.payment_mode === 'cash') {
          txDebitsCash += tx.amount_paise;
        } else if (tx.payment_mode === 'upi_bank') {
          txDebitsBank += tx.amount_paise;
        } else {
          discrepancies.push(`transaction ${tx.id}: debit missing valid payment_mode`);
        }
        break;
      }
      case 'transfer': {
        if (tx.transfer_direction === 'cash_to_bank') {
          txTransfersCashToBank += tx.amount_paise;
        } else if (tx.transfer_direction === 'bank_to_cash') {
          txTransfersBankToCash += tx.amount_paise;
        } else {
          discrepancies.push(`transaction ${tx.id}: transfer missing valid transfer_direction`);
        }
        break;
      }
      default: {
        const exhaustiveCheck: never = tx.type;
        discrepancies.push(`transaction ${tx.id}: unknown type ${String(exhaustiveCheck)}`);
      }
    }
  }

  checkEqual(
    discrepancies,
    'itemized credits_cash_paise',
    txCreditsCash,
    summary.credits_cash_paise,
  );
  checkEqual(
    discrepancies,
    'itemized credits_bank_paise',
    txCreditsBank,
    summary.credits_bank_paise,
  );
  checkEqual(discrepancies, 'itemized debits_cash_paise', txDebitsCash, summary.debits_cash_paise);
  checkEqual(discrepancies, 'itemized debits_bank_paise', txDebitsBank, summary.debits_bank_paise);
  checkEqual(
    discrepancies,
    'itemized transfers_cash_to_bank_paise',
    txTransfersCashToBank,
    summary.transfers_cash_to_bank_paise,
  );
  checkEqual(
    discrepancies,
    'itemized transfers_bank_to_cash_paise',
    txTransfersBankToCash,
    summary.transfers_bank_to_cash_paise,
  );

  // 8. Reconciliation invariants
  checkEqual(
    discrepancies,
    'reconciliation.net_cash_maintenance_paise === cash_maintenance_credits_paise - cash_maintenance_refunds_paise',
    reconciliation.net_cash_maintenance_paise,
    reconciliation.cash_maintenance_credits_paise - reconciliation.cash_maintenance_refunds_paise,
  );

  checkEqual(
    discrepancies,
    'reconciliation.net_cash_maintenance_paise === in_month_for_month_net_paise + in_month_for_other_months_net_paise',
    reconciliation.net_cash_maintenance_paise,
    reconciliation.in_month_for_month_net_paise +
      reconciliation.in_month_for_other_months_net_paise,
  );

  checkEqual(
    discrepancies,
    'reconciliation.in_month_for_other_months_net_paise === in_month_for_prior_months_net_paise + in_month_for_future_months_net_paise',
    reconciliation.in_month_for_other_months_net_paise,
    reconciliation.in_month_for_prior_months_net_paise +
      reconciliation.in_month_for_future_months_net_paise,
  );

  checkEqual(
    discrepancies,
    'reconciliation.other_months_for_month_net_paise === prior_months_for_month_net_paise + future_months_for_month_net_paise',
    reconciliation.other_months_for_month_net_paise,
    reconciliation.prior_months_for_month_net_paise +
      reconciliation.future_months_for_month_net_paise,
  );

  checkEqual(
    discrepancies,
    'reconciliation.table_net_collected_paise === in_month_for_month_net_paise + other_months_for_month_net_paise',
    reconciliation.table_net_collected_paise,
    reconciliation.in_month_for_month_net_paise + reconciliation.other_months_for_month_net_paise,
  );

  checkEqual(
    discrepancies,
    'reconciliation bridge identity',
    reconciliation.net_cash_maintenance_paise -
      reconciliation.in_month_for_other_months_net_paise +
      reconciliation.other_months_for_month_net_paise,
    reconciliation.table_net_collected_paise,
  );

  // 9. Maintenance grid sum tie-out when grid is present
  if (maintenance_grid !== null) {
    const gridNetPaidSum = maintenance_grid.rows.reduce((acc, row) => acc + row.net_paid_paise, 0);
    checkEqual(
      discrepancies,
      'sum(maintenance_grid.rows.net_paid_paise) === reconciliation.table_net_collected_paise',
      gridNetPaidSum,
      reconciliation.table_net_collected_paise,
    );
  }

  if (discrepancies.length > 0) {
    throw new MonthlyStatementTieOutError(discrepancies);
  }
}
