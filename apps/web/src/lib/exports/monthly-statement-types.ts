import type {
  FlatMaintenanceGridDto,
  MonthlySummaryDto,
  PaymentMode,
  TransactionType,
  TransferDirection,
} from '@repo/shared';

export interface MonthlyStatementAllocationRow {
  flat_id: string;
  flat_number: string;
  billing_month: string;
  amount_paise: number;
}

export interface MonthlyStatementTransactionRow {
  id: string;
  transaction_date: string;
  created_at: string;
  type: TransactionType;
  transfer_direction: TransferDirection | null;
  payment_mode: PaymentMode | null;
  amount_paise: number;
  category_slug: string | null;
  category_name: string | null;
  description: string;
  is_flagged: boolean;
  created_by_name: string;
  allocations: MonthlyStatementAllocationRow[];
}

export interface MonthlyStatementData {
  month: string;
  generated_at_iso: string;
  opening_balance_date: string;
  billing_start_month: string;
  summary: MonthlySummaryDto;
  /**
   * Billing-month flat-wise maintenance grid for `month`.
   * May be `null` only when `opening_balance_date` falls in a month strictly prior to
   * `billing_start_month` (where `get_flat_maintenance_grid` is out of range).
   */
  maintenance_grid: FlatMaintenanceGridDto | null;
  /** Active transactions within `[summary.period_start_date, summary.period_end_date]` ordered ASC. */
  transactions: MonthlyStatementTransactionRow[];
}
