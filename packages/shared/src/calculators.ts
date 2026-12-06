import { MAX_ADVANCE_MONTHS, MAX_AMOUNT_PAISE, MIN_AMOUNT_PAISE } from './constants.js';
import {
  addDaysIsoDate,
  addMonthsYm,
  assertValidIsoDate,
  assertValidYearMonth,
  monthEndDate,
  monthStartDate,
} from './dates.js';
import { assertSafePaiseInteger } from './money.js';
import type {
  CategoryRow,
  FlatMaintenanceStatus,
  FlatOpenDueDto,
  LiveBalancesDto,
  MaintenanceAllocationInput,
  MaintenanceAllocationRow,
  MonthlySummaryCategoryTotalDto,
  MonthlySummaryDto,
  TransactionRow,
} from './types.js';

export type CalculatorErrorCode =
  | 'PRE_INCEPTION_MONTH'
  | 'INVALID_ALLOCATION_AMOUNT'
  | 'ADVANCE_HORIZON_EXCEEDED'
  | 'SPOKEN_MONTH_OUT_OF_RANGE'
  | 'ALLOCATION_HORIZON_EXCEEDED'
  | 'MIXED_FLAT_IDS';

/** Error thrown when a deterministic financial or allocation invariant is violated. */
export class CalculatorError extends Error {
  readonly code: CalculatorErrorCode;

  constructor(code: CalculatorErrorCode, message: string) {
    super(message);
    this.name = 'CalculatorError';
    this.code = code;
  }
}

export type BalanceTransactionInput = Pick<
  TransactionRow,
  | 'type'
  | 'transfer_direction'
  | 'payment_mode'
  | 'amount_paise'
  | 'transaction_date'
  | 'deleted_at'
>;

export interface ComputeLiveBalancesInput {
  openingCashPaise: number;
  openingBankPaise: number;
  openingBalanceDate: string;
  asOfDateIst: string;
  transactions: readonly BalanceTransactionInput[];
}

/**
 * Computes exact cash-basis Cash, Bank, and Total balances as of `asOfDateIst`
 * across active transactions in [openingBalanceDate, asOfDateIst].
 */
export function computeLiveBalances(input: ComputeLiveBalancesInput): LiveBalancesDto {
  assertSafePaiseInteger(input.openingCashPaise, 'openingCashPaise');
  assertSafePaiseInteger(input.openingBankPaise, 'openingBankPaise');
  if (input.openingCashPaise < 0 || input.openingBankPaise < 0) {
    throw new CalculatorError(
      'INVALID_ALLOCATION_AMOUNT',
      'Opening cash and bank balances must be non-negative integers.',
    );
  }
  assertValidIsoDate(input.openingBalanceDate, 'openingBalanceDate');
  assertValidIsoDate(input.asOfDateIst, 'asOfDateIst');

  let cashPaise = input.openingCashPaise;
  let bankPaise = input.openingBankPaise;

  for (const tx of input.transactions) {
    if (tx.deleted_at !== null) {
      continue;
    }
    assertValidIsoDate(tx.transaction_date, 'tx.transaction_date');
    if (tx.transaction_date < input.openingBalanceDate || tx.transaction_date > input.asOfDateIst) {
      continue;
    }
    assertSafePaiseInteger(tx.amount_paise, 'tx.amount_paise');

    if (tx.type === 'credit') {
      if (tx.payment_mode === 'cash') {
        cashPaise += tx.amount_paise;
      } else {
        bankPaise += tx.amount_paise;
      }
    } else if (tx.type === 'debit') {
      if (tx.payment_mode === 'cash') {
        cashPaise -= tx.amount_paise;
      } else {
        bankPaise -= tx.amount_paise;
      }
    } else if (tx.transfer_direction === 'cash_to_bank') {
      cashPaise -= tx.amount_paise;
      bankPaise += tx.amount_paise;
    } else {
      bankPaise -= tx.amount_paise;
      cashPaise += tx.amount_paise;
    }
  }

  return {
    cash_paise: cashPaise,
    bank_paise: bankPaise,
    total_paise: cashPaise + bankPaise,
    has_negative_cash: cashPaise < 0,
    has_negative_bank: bankPaise < 0,
    as_of_date: input.asOfDateIst,
  };
}

export interface FlatMaintenanceStatusResult {
  status: FlatMaintenanceStatus;
  is_vacant: boolean;
  is_exempt: boolean;
  flat_collected_paise: number;
  flat_pending_paise: number;
}

/** Computes orthogonal occupancy + payment badge and clamped flat metrics. */
export function computeFlatMaintenanceStatus(input: {
  duePaise: number;
  netPaidPaise: number;
  isVacant: boolean;
}): FlatMaintenanceStatusResult {
  assertSafePaiseInteger(input.duePaise, 'duePaise');
  assertSafePaiseInteger(input.netPaidPaise, 'netPaidPaise');
  if (input.duePaise < 0) {
    throw new CalculatorError('INVALID_ALLOCATION_AMOUNT', 'duePaise cannot be negative.');
  }

  const clampedPaid = Math.max(0, input.netPaidPaise);
  const flatCollected = Math.min(input.duePaise, clampedPaid);
  const flatPending = Math.max(0, input.duePaise - clampedPaid);
  const isExempt = input.duePaise === 0;

  let status: FlatMaintenanceStatus;
  if (isExempt) {
    status = 'Exempt';
  } else if (flatPending === 0) {
    status = 'Paid';
  } else if (flatCollected > 0) {
    status = 'Partial';
  } else {
    status = 'Pending';
  }

  return {
    status,
    is_vacant: input.isVacant,
    is_exempt: isExempt,
    flat_collected_paise: flatCollected,
    flat_pending_paise: flatPending,
  };
}

export interface ClampedCollectionMetricsResult {
  total_due_paise: number;
  total_collected_paise: number;
  total_pending_dues_paise: number;
  collection_rate_percent: number | null;
}

/**
 * Computes clamped monthly collection totals and collection percentage rounded to 1 decimal place
 * using BigInt half-away-from-zero arithmetic matching PostgreSQL ROUND(numeric, 1).
 */
export function computeClampedCollectionMetrics(
  rows: readonly { duePaise: number; netPaidPaise: number }[],
): ClampedCollectionMetricsResult {
  let totalDue = 0;
  let totalCollected = 0;
  let totalPending = 0;

  for (const row of rows) {
    assertSafePaiseInteger(row.duePaise, 'row.duePaise');
    assertSafePaiseInteger(row.netPaidPaise, 'row.netPaidPaise');
    if (row.duePaise < 0) {
      throw new CalculatorError('INVALID_ALLOCATION_AMOUNT', 'row.duePaise cannot be negative.');
    }
    const clampedPaid = Math.max(0, row.netPaidPaise);
    const collected = Math.min(row.duePaise, clampedPaid);
    const pending = Math.max(0, row.duePaise - clampedPaid);
    totalDue += row.duePaise;
    totalCollected += collected;
    totalPending += pending;
  }

  let collectionRatePercent: number | null = null;
  if (totalDue > 0) {
    const tenths = Number(
      (BigInt(totalCollected) * 1000n * 2n + BigInt(totalDue)) / (2n * BigInt(totalDue)),
    );
    collectionRatePercent = tenths / 10;
  }

  return {
    total_due_paise: totalDue,
    total_collected_paise: totalCollected,
    total_pending_dues_paise: totalPending,
    collection_rate_percent: collectionRatePercent,
  };
}

export type SummaryTransactionInput = Pick<
  TransactionRow,
  | 'id'
  | 'type'
  | 'transfer_direction'
  | 'payment_mode'
  | 'amount_paise'
  | 'category_id'
  | 'transaction_date'
  | 'deleted_at'
>;

export type SummaryAllocationInput = Pick<
  MaintenanceAllocationRow,
  'transaction_id' | 'billing_month' | 'amount_paise'
>;

export type SummaryCategoryInput = Pick<
  CategoryRow,
  'id' | 'slug' | 'name' | 'kind' | 'sort_order'
>;

export interface ComputeMonthlySummaryInput {
  month: string;
  openingCashPaise: number;
  openingBankPaise: number;
  openingBalanceDate: string;
  transactions: readonly SummaryTransactionInput[];
  allocations: readonly SummaryAllocationInput[];
  categories: readonly SummaryCategoryInput[];
  postMonthAdjustmentsDetected?: boolean | null;
}

/**
 * Computes exact deterministic monthly statement equations, transfers, category totals,
 * partial-inception flags, and closed cash-basis vs billing-month maintenance reconciliation.
 */
export function computeMonthlySummary(input: ComputeMonthlySummaryInput): MonthlySummaryDto {
  assertValidYearMonth(input.month, 'month');
  assertValidIsoDate(input.openingBalanceDate, 'openingBalanceDate');

  const rawStart = monthStartDate(input.month);
  const rawEnd = monthEndDate(input.month);
  if (rawEnd < input.openingBalanceDate) {
    throw new CalculatorError(
      'PRE_INCEPTION_MONTH',
      `Month ${input.month} ends before opening_balance_date ${input.openingBalanceDate}.`,
    );
  }

  const isPartialInception = rawStart < input.openingBalanceDate;
  const periodStartDate = isPartialInception ? input.openingBalanceDate : rawStart;
  const periodEndDate = rawEnd;

  assertSafePaiseInteger(input.openingCashPaise, 'openingCashPaise');
  assertSafePaiseInteger(input.openingBankPaise, 'openingBankPaise');
  if (input.openingCashPaise < 0) {
    throw new CalculatorError('INVALID_ALLOCATION_AMOUNT', 'openingCashPaise cannot be negative.');
  }
  if (input.openingBankPaise < 0) {
    throw new CalculatorError('INVALID_ALLOCATION_AMOUNT', 'openingBankPaise cannot be negative.');
  }

  const opening =
    isPartialInception || rawStart === input.openingBalanceDate
      ? {
          cash_paise: input.openingCashPaise,
          bank_paise: input.openingBankPaise,
        }
      : computeLiveBalances({
          openingCashPaise: input.openingCashPaise,
          openingBankPaise: input.openingBankPaise,
          openingBalanceDate: input.openingBalanceDate,
          asOfDateIst: addDaysIsoDate(rawStart, -1),
          transactions: input.transactions,
        });

  const categoriesById = new Map<string, SummaryCategoryInput>();
  for (const category of input.categories) {
    categoriesById.set(category.id, category);
  }

  const activeTxById = new Map<string, SummaryTransactionInput>();
  const categoryTotalsMap = new Map<string, number>();

  let creditsCash = 0;
  let creditsBank = 0;
  let debitsCash = 0;
  let debitsBank = 0;
  let transfersCashToBank = 0;
  let transfersBankToCash = 0;
  let cashMaintenanceCredits = 0;
  let cashMaintenanceRefunds = 0;

  for (const tx of input.transactions) {
    if (tx.deleted_at !== null) {
      continue;
    }
    assertValidIsoDate(tx.transaction_date, 'tx.transaction_date');
    if (tx.transaction_date < input.openingBalanceDate) {
      continue;
    }
    assertSafePaiseInteger(tx.amount_paise, 'tx.amount_paise');
    activeTxById.set(tx.id, tx);

    if (tx.transaction_date < periodStartDate || tx.transaction_date > periodEndDate) {
      continue;
    }

    if (tx.type === 'credit') {
      if (tx.payment_mode === 'cash') creditsCash += tx.amount_paise;
      else creditsBank += tx.amount_paise;
    } else if (tx.type === 'debit') {
      if (tx.payment_mode === 'cash') debitsCash += tx.amount_paise;
      else debitsBank += tx.amount_paise;
    } else if (tx.transfer_direction === 'cash_to_bank') {
      transfersCashToBank += tx.amount_paise;
    } else {
      transfersBankToCash += tx.amount_paise;
    }

    if (tx.category_id !== null) {
      categoryTotalsMap.set(
        tx.category_id,
        (categoryTotalsMap.get(tx.category_id) ?? 0) + tx.amount_paise,
      );
      const cat = categoriesById.get(tx.category_id);
      if (cat?.slug === 'monthly_maintenance' && tx.type === 'credit') {
        cashMaintenanceCredits += tx.amount_paise;
      } else if (cat?.slug === 'maintenance_refund' && tx.type === 'debit') {
        cashMaintenanceRefunds += tx.amount_paise;
      }
    }
  }

  let inMonthForMonth = 0;
  let inMonthForPrior = 0;
  let inMonthForFuture = 0;
  let priorMonthsForMonth = 0;
  let futureMonthsForMonth = 0;

  for (const alloc of input.allocations) {
    assertValidYearMonth(alloc.billing_month, 'alloc.billing_month');
    assertSafePaiseInteger(alloc.amount_paise, 'alloc.amount_paise');
    const tx = activeTxById.get(alloc.transaction_id);
    if (!tx) {
      continue;
    }

    const txInMonth =
      tx.transaction_date >= periodStartDate && tx.transaction_date <= periodEndDate;
    if (txInMonth) {
      if (alloc.billing_month === input.month) {
        inMonthForMonth += alloc.amount_paise;
      } else if (alloc.billing_month < input.month) {
        inMonthForPrior += alloc.amount_paise;
      } else {
        inMonthForFuture += alloc.amount_paise;
      }
    } else if (alloc.billing_month === input.month) {
      if (tx.transaction_date < periodStartDate) {
        priorMonthsForMonth += alloc.amount_paise;
      } else {
        futureMonthsForMonth += alloc.amount_paise;
      }
    }
  }

  const sortableCategoryTotals: Array<{
    sortOrder: number;
    dto: MonthlySummaryCategoryTotalDto;
  }> = [];
  for (const [categoryId, totalPaise] of categoryTotalsMap.entries()) {
    const cat = categoriesById.get(categoryId);
    if (!cat) {
      continue;
    }
    sortableCategoryTotals.push({
      sortOrder: cat.sort_order,
      dto: {
        category_id: cat.id,
        slug: cat.slug,
        name: cat.name,
        kind: cat.kind,
        total_paise: totalPaise,
      },
    });
  }
  sortableCategoryTotals.sort(
    (a, b) => a.sortOrder - b.sortOrder || a.dto.slug.localeCompare(b.dto.slug),
  );
  const categoryTotals: MonthlySummaryCategoryTotalDto[] = sortableCategoryTotals.map(
    (entry) => entry.dto,
  );

  const closingCash =
    opening.cash_paise + creditsCash - debitsCash + transfersBankToCash - transfersCashToBank;
  const closingBank =
    opening.bank_paise + creditsBank - debitsBank + transfersCashToBank - transfersBankToCash;

  const inMonthForOther = inMonthForPrior + inMonthForFuture;
  const otherMonthsForMonth = priorMonthsForMonth + futureMonthsForMonth;

  return {
    month: input.month,
    is_partial_inception: isPartialInception,
    period_start_date: periodStartDate,
    period_end_date: periodEndDate,
    opening_cash_paise: opening.cash_paise,
    opening_bank_paise: opening.bank_paise,
    opening_total_paise: opening.cash_paise + opening.bank_paise,
    credits_cash_paise: creditsCash,
    credits_bank_paise: creditsBank,
    total_credits_paise: creditsCash + creditsBank,
    debits_cash_paise: debitsCash,
    debits_bank_paise: debitsBank,
    total_debits_paise: debitsCash + debitsBank,
    transfers_cash_to_bank_paise: transfersCashToBank,
    transfers_bank_to_cash_paise: transfersBankToCash,
    closing_cash_paise: closingCash,
    closing_bank_paise: closingBank,
    closing_total_paise: closingCash + closingBank,
    category_totals: categoryTotals,
    reconciliation: {
      cash_maintenance_credits_paise: cashMaintenanceCredits,
      cash_maintenance_refunds_paise: cashMaintenanceRefunds,
      net_cash_maintenance_paise: cashMaintenanceCredits - cashMaintenanceRefunds,
      in_month_for_month_net_paise: inMonthForMonth,
      in_month_for_other_months_net_paise: inMonthForOther,
      in_month_for_prior_months_net_paise: inMonthForPrior,
      in_month_for_future_months_net_paise: inMonthForFuture,
      other_months_for_month_net_paise: otherMonthsForMonth,
      prior_months_for_month_net_paise: priorMonthsForMonth,
      future_months_for_month_net_paise: futureMonthsForMonth,
      table_net_collected_paise: inMonthForMonth + otherMonthsForMonth,
    },
    post_month_adjustments_detected: input.postMonthAdjustmentsDetected ?? null,
  };
}

export type OpenDueSlotInput = Pick<
  FlatOpenDueDto,
  'flat_id' | 'billing_month' | 'due_paise' | 'net_paid_paise' | 'is_exempt'
>;

export interface SplitMaintenanceAllocationsInput {
  amountPaise: number;
  spokenMonths?: readonly string[];
  openDues: readonly OpenDueSlotInput[];
  currentIstMonth: string;
}

export interface SkippedArrearWarning {
  billing_month: string;
  pending_paise: number;
}

export interface SplitMaintenanceAllocationsResult {
  allocations: MaintenanceAllocationInput[];
  skippedArrearsWarning: SkippedArrearWarning[];
}

/**
 * Deterministically splits a single-flat maintenance credit across monthly dues:
 * 1. Explicit `spokenMonths` in chronological order (each capped at remaining due; skips 0-due)
 * 2. FIFO across unpaid arrears & current month (<= currentIstMonth)
 * 3. Sequential advance overflow up to currentIstMonth + MAX_ADVANCE_MONTHS (12)
 * 4. Throws ALLOCATION_HORIZON_EXCEEDED if unallocated paise remain past +12m
 * 5. Reports unpaid arrears earlier than allocated months when spoken months skipped arrears
 */
export function splitMaintenanceAllocations(
  input: SplitMaintenanceAllocationsInput,
): SplitMaintenanceAllocationsResult {
  assertSafePaiseInteger(input.amountPaise, 'amountPaise');
  if (input.amountPaise < MIN_AMOUNT_PAISE || input.amountPaise > MAX_AMOUNT_PAISE) {
    throw new CalculatorError(
      'INVALID_ALLOCATION_AMOUNT',
      `amountPaise must be between ${MIN_AMOUNT_PAISE} and ${MAX_AMOUNT_PAISE}.`,
    );
  }
  assertValidYearMonth(input.currentIstMonth, 'currentIstMonth');

  const maxAdvanceMonth = addMonthsYm(input.currentIstMonth, MAX_ADVANCE_MONTHS);

  const flatIds = new Set(input.openDues.map((d) => d.flat_id));
  if (flatIds.size > 1) {
    throw new CalculatorError(
      'MIXED_FLAT_IDS',
      'splitMaintenanceAllocations requires all openDues to belong to one flat_id.',
    );
  }

  const slotMap = new Map<
    string,
    { flat_id: string; billing_month: string; remainingPending: number }
  >();
  for (const due of input.openDues) {
    assertValidYearMonth(due.billing_month, 'due.billing_month');
    assertSafePaiseInteger(due.due_paise, 'due.due_paise');
    assertSafePaiseInteger(due.net_paid_paise, 'due.net_paid_paise');
    if (due.billing_month > maxAdvanceMonth) {
      continue;
    }
    const remainingPending =
      due.is_exempt || due.due_paise <= 0
        ? 0
        : Math.max(0, due.due_paise - Math.max(0, due.net_paid_paise));
    slotMap.set(due.billing_month, {
      flat_id: due.flat_id,
      billing_month: due.billing_month,
      remainingPending,
    });
  }

  const sortedSlots = Array.from(slotMap.values()).sort((a, b) =>
    a.billing_month.localeCompare(b.billing_month),
  );

  const uniqueSpokenMonths = Array.from(new Set(input.spokenMonths ?? [])).sort((a, b) =>
    a.localeCompare(b),
  );

  const spokenSlots: Array<{
    flat_id: string;
    billing_month: string;
    remainingPending: number;
  }> = [];
  for (const ym of uniqueSpokenMonths) {
    assertValidYearMonth(ym, 'spokenMonths[]');
    if (ym > maxAdvanceMonth) {
      throw new CalculatorError(
        'ADVANCE_HORIZON_EXCEEDED',
        `Spoken month ${ym} exceeds max advance horizon ${maxAdvanceMonth}.`,
      );
    }
    const slot = slotMap.get(ym);
    if (!slot) {
      throw new CalculatorError(
        'SPOKEN_MONTH_OUT_OF_RANGE',
        `Spoken month ${ym} is outside the flat's open billing range.`,
      );
    }
    spokenSlots.push(slot);
  }

  let remainingToAllocate = input.amountPaise;
  const allocatedByMonth = new Map<string, MaintenanceAllocationInput>();

  const allocateToSlot = (slot: {
    flat_id: string;
    billing_month: string;
    remainingPending: number;
  }): void => {
    if (remainingToAllocate <= 0 || slot.remainingPending <= 0) {
      return;
    }
    const chunk = Math.min(remainingToAllocate, slot.remainingPending);
    slot.remainingPending -= chunk;
    remainingToAllocate -= chunk;
    allocatedByMonth.set(slot.billing_month, {
      flat_id: slot.flat_id,
      billing_month: slot.billing_month,
      amount_paise: chunk,
    });
  };

  for (const slot of spokenSlots) {
    allocateToSlot(slot);
  }

  for (const slot of sortedSlots) {
    if (slot.billing_month <= input.currentIstMonth) {
      allocateToSlot(slot);
    }
  }

  for (const slot of sortedSlots) {
    if (slot.billing_month > input.currentIstMonth) {
      allocateToSlot(slot);
    }
  }

  if (remainingToAllocate > 0) {
    throw new CalculatorError(
      'ALLOCATION_HORIZON_EXCEEDED',
      `Unable to allocate remaining ${remainingToAllocate} paise within +${MAX_ADVANCE_MONTHS} months (${maxAdvanceMonth}).`,
    );
  }

  const allocations = Array.from(allocatedByMonth.values()).sort((a, b) =>
    a.billing_month.localeCompare(b.billing_month),
  );

  const latestAllocatedMonth = allocations[allocations.length - 1]?.billing_month;
  const skippedArrearsWarning: SkippedArrearWarning[] = [];
  if (latestAllocatedMonth !== undefined) {
    for (const slot of sortedSlots) {
      if (
        slot.billing_month <= input.currentIstMonth &&
        slot.billing_month < latestAllocatedMonth &&
        slot.remainingPending > 0
      ) {
        skippedArrearsWarning.push({
          billing_month: slot.billing_month,
          pending_paise: slot.remainingPending,
        });
      }
    }
  }

  return {
    allocations,
    skippedArrearsWarning,
  };
}
