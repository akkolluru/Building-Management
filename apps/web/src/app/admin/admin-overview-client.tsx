'use client';

import {
  type FlatMaintenanceGridDto,
  formatPaiseToInr,
  type LiveBalancesDto,
  type MonthlySummaryDto,
} from '@repo/shared';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useId, useMemo, useState } from 'react';
import {
  buildCategoryBreakdown,
  type CategoryBreakdownItem,
  downloadAuthenticatedExport,
  type OverviewMonthOption,
  type SixMonthSeriesPoint,
} from '@/lib/admin/overview';
import { buildNegativeBucketWarnings, formatAsOfDateIst } from '@/lib/member/balances';
import { formatCollectionRate, formatYearMonthLabel } from '@/lib/member/maintenance';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

export interface AdminOverviewClientProps {
  selectedMonth: string;
  openingBalanceDate: string;
  isSelectedPreInception: boolean;
  monthOptions: OverviewMonthOption[];
  liveBalances: LiveBalancesDto;
  selectedSummary: MonthlySummaryDto | null;
  maintenanceGrid: FlatMaintenanceGridDto | null;
  sixMonthSeries: SixMonthSeriesPoint[];
}

function formatCompactAxisInr(paise: number): string {
  if (paise === 0) {
    return '₹0';
  }
  const rupees = Math.round(paise / 100);
  if (rupees >= 100_000) {
    const lakhs = rupees / 100_000;
    return `₹${Number.isInteger(lakhs) ? lakhs : lakhs.toFixed(1)}L`;
  }
  if (rupees >= 1_000) {
    const thousands = rupees / 1_000;
    return `₹${Number.isInteger(thousands) ? thousands : thousands.toFixed(1)}k`;
  }
  return `₹${rupees}`;
}

function CategoryBreakdownPanel({
  title,
  kind,
  items,
  emptyMessage,
}: {
  title: string;
  kind: 'debit' | 'credit';
  items: readonly CategoryBreakdownItem[];
  emptyMessage: string;
}) {
  const totalPaise = items.reduce((sum, item) => sum + item.totalPaise, 0);

  return (
    <div className="overview-category-panel">
      <div className="overview-category-panel-header">
        <h3>{title}</h3>
        <span className="overview-category-total">{formatPaiseToInr(totalPaise)}</span>
      </div>

      {items.length === 0 ? (
        <p className="overview-empty-note">{emptyMessage}</p>
      ) : (
        <ul className="overview-category-list">
          {items.map((item) => {
            const widthPercent = Math.max(2, Math.min(100, item.sharePercent));
            return (
              <li key={item.categoryId} className="overview-category-row">
                <div className="overview-category-row-meta">
                  <span className="overview-category-name">{item.name}</span>
                  <span className="overview-category-amount">
                    {formatPaiseToInr(item.totalPaise)}{' '}
                    <span className="overview-category-share">({item.sharePercent.toFixed(1)}%)</span>
                  </span>
                </div>
                <div className="overview-category-bar-track" aria-hidden="true">
                  <div
                    className={`overview-category-bar-fill overview-category-bar-fill--${kind}`}
                    style={{ width: `${widthPercent}%` }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export function AdminOverviewClient({
  selectedMonth,
  openingBalanceDate,
  isSelectedPreInception,
  monthOptions,
  liveBalances,
  selectedSummary,
  maintenanceGrid,
  sixMonthSeries,
}: AdminOverviewClientProps) {
  const router = useRouter();
  const monthSelectId = useId();
  const chartTitleId = useId();

  const [isDownloadingPdf, setIsDownloadingPdf] = useState(false);
  const [isDownloadingCsv, setIsDownloadingCsv] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportSuccess, setExportSuccess] = useState<string | null>(null);

  const selectedMonthLabel = formatYearMonthLabel(selectedMonth);
  const asOfDateLabel = formatAsOfDateIst(liveBalances.as_of_date);
  const openingDateLabel = formatAsOfDateIst(openingBalanceDate);

  const negativeWarnings = useMemo(
    () => buildNegativeBucketWarnings(liveBalances),
    [liveBalances],
  );

  const hasNegativeBucket =
    liveBalances.has_negative_cash || liveBalances.has_negative_bank || negativeWarnings.length > 0;

  const hasDisabledPreInceptionOptions = useMemo(
    () => monthOptions.some((option) => option.isPreInception),
    [monthOptions],
  );

  const expenseBreakdown = useMemo(
    () => buildCategoryBreakdown(selectedSummary?.category_totals ?? [], 'debit'),
    [selectedSummary],
  );

  const incomeBreakdown = useMemo(
    () => buildCategoryBreakdown(selectedSummary?.category_totals ?? [], 'credit'),
    [selectedSummary],
  );

  const getAccessToken = useCallback(async (): Promise<string | null> => {
    const supabase = getBrowserSupabaseClient();
    const { data, error } = await supabase.auth.getSession();
    if (error) {
      throw new Error(`Unable to retrieve active session: ${error.message}`);
    }
    return data.session?.access_token ?? null;
  }, []);

  const handleMonthChange = (nextMonth: string) => {
    setExportError(null);
    setExportSuccess(null);
    router.push(`/admin?month=${encodeURIComponent(nextMonth)}`);
  };

  const handleDownloadMonthlyPdf = async () => {
    if (isSelectedPreInception || isDownloadingPdf) {
      return;
    }

    setExportError(null);
    setExportSuccess(null);
    setIsDownloadingPdf(true);

    try {
      const result = await downloadAuthenticatedExport({
        url: `/api/exports/monthly-pdf?month=${encodeURIComponent(selectedMonth)}`,
        fallbackFilename: `monthly-statement-${selectedMonth}.pdf`,
        getAccessToken,
      });

      if (!result.ok) {
        setExportError(result.error);
        return;
      }

      setExportSuccess(`Downloaded ${result.filename}`);
    } finally {
      setIsDownloadingPdf(false);
    }
  };

  const handleDownloadLedgerCsv = async () => {
    if (isDownloadingCsv) {
      return;
    }

    setExportError(null);
    setExportSuccess(null);
    setIsDownloadingCsv(true);

    try {
      const result = await downloadAuthenticatedExport({
        url: `/api/exports/ledger-csv?month=${encodeURIComponent(selectedMonth)}`,
        fallbackFilename: `ledger-${selectedMonth}.csv`,
        getAccessToken,
      });

      if (!result.ok) {
        setExportError(result.error);
        return;
      }

      setExportSuccess(`Downloaded ${result.filename}`);
    } finally {
      setIsDownloadingCsv(false);
    }
  };

  // SVG chart geometry for 6-month Income vs Expense grouped bar chart
  const chartWidth = 640;
  const chartHeight = 240;
  const padTop = 20;
  const padRight = 20;
  const padBottom = 42;
  const padLeft = 68;
  const plotWidth = chartWidth - padLeft - padRight;
  const plotHeight = chartHeight - padTop - padBottom;

  const maxSeriesPaise = sixMonthSeries.reduce(
    (max, point) => Math.max(max, point.totalCreditsPaise, point.totalDebitsPaise),
    0,
  );
  const yAxisMaxPaise = maxSeriesPaise > 0 ? maxSeriesPaise : 100_000;
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((ratio) => ({
    ratio,
    valuePaise: Math.round(yAxisMaxPaise * ratio),
    y: padTop + plotHeight * (1 - ratio),
  }));

  const groupSlotWidth = sixMonthSeries.length > 0 ? plotWidth / sixMonthSeries.length : plotWidth;
  const barWidth = Math.min(24, Math.max(12, Math.floor((groupSlotWidth - 20) / 2)));
  const barGap = 6;

  return (
    <div className="overview-analytics-stack">
      {/* 1. Live Balances Strip */}
      <section className="card" aria-labelledby="overview-live-balances-heading">
        <header className="section-header-row">
          <div className="card-header">
            <p className="eyebrow">Live Financial Position</p>
            <h2 id="overview-live-balances-heading">Apartment Cash &amp; Bank Balances</h2>
            <p className="lead">
              Real-time ledger balances as of <strong>{asOfDateLabel}</strong> (IST). Internal
              transfers move money between Cash and Bank without changing Total Balance.
            </p>
          </div>
        </header>

        {hasNegativeBucket ? (
          <div
            className="alert alert-danger"
            role="alert"
            data-testid="overview-negative-bucket-alert"
          >
            <strong>Negative balance bucket detected:</strong>
            <ul className="overview-warning-list">
              {negativeWarnings.map((warning) => (
                <li key={warning.bucket}>{warning.message}</li>
              ))}
            </ul>
          </div>
        ) : null}

        <div className="detail-grid" aria-label="Live apartment balances">
          <div
            className={`detail-tile${liveBalances.has_negative_cash || liveBalances.cash_paise < 0 ? ' overview-tile--danger' : ''}`}
          >
            <span className="detail-tile-label">Cash in Hand</span>
            <span className="detail-tile-value" data-testid="overview-live-cash">
              {formatPaiseToInr(liveBalances.cash_paise)}
            </span>
          </div>

          <div
            className={`detail-tile${liveBalances.has_negative_bank || liveBalances.bank_paise < 0 ? ' overview-tile--danger' : ''}`}
          >
            <span className="detail-tile-label">Bank / UPI Balance</span>
            <span className="detail-tile-value" data-testid="overview-live-bank">
              {formatPaiseToInr(liveBalances.bank_paise)}
            </span>
          </div>

          <div className="detail-tile overview-tile--primary">
            <span className="detail-tile-label">Total Balance</span>
            <span className="detail-tile-value" data-testid="overview-live-total">
              {formatPaiseToInr(liveBalances.total_paise)}
            </span>
          </div>
        </div>
      </section>

      {/* 2. Month Selector, Export Bar & Post-Month Adjustments Banner */}
      <section className="card" aria-labelledby="overview-month-analytics-heading">
        <header className="section-header-row">
          <div className="card-header">
            <p className="eyebrow">Monthly Analytics &amp; Exports</p>
            <h2 id="overview-month-analytics-heading">
              Statement Period: {selectedMonthLabel} ({selectedMonth})
            </h2>
            <p className="lead">
              Inspect monthly collection performance, 6-month income vs. expense trends, category
              breakdowns, and download signed committee statements.
            </p>
          </div>
        </header>

        <div className="overview-toolbar">
          <div className="overview-month-control">
            <label htmlFor={monthSelectId} className="overview-control-label">
              Reporting Month
            </label>
            <select
              id={monthSelectId}
              className="overview-month-select"
              data-testid="overview-month-select"
              value={selectedMonth}
              onChange={(event) => handleMonthChange(event.target.value)}
            >
              {monthOptions.map((option) => (
                <option
                  key={option.value}
                  value={option.value}
                  disabled={option.isPreInception}
                >
                  {option.label} ({option.value})
                  {option.isPreInception ? ' — Pre-inception' : ''}
                </option>
              ))}
            </select>
            {hasDisabledPreInceptionOptions ? (
              <p className="overview-control-hint">
                Months before the opening balance date ({openingDateLabel}) are disabled for
                monthly statements.
              </p>
            ) : null}
          </div>

          <div className="overview-export-actions">
            <button
              type="button"
              className="btn btn-primary"
              data-testid="export-monthly-pdf-btn"
              disabled={isSelectedPreInception || isDownloadingPdf}
              onClick={handleDownloadMonthlyPdf}
            >
              {isDownloadingPdf ? 'Generating PDF…' : 'Download Monthly PDF'}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              data-testid="export-ledger-csv-btn"
              disabled={isDownloadingCsv}
              onClick={handleDownloadLedgerCsv}
            >
              {isDownloadingCsv ? 'Exporting CSV…' : 'Download Month CSV'}
            </button>
          </div>
        </div>

        {isSelectedPreInception ? (
          <div className="alert alert-warning" role="status">
            <strong>Pre-inception month selected ({selectedMonth}):</strong>
            <span>
              This month ends before the apartment opening balance date ({openingDateLabel}).
              Monthly PDF export and summary rollups are unavailable for pre-inception months.
            </span>
          </div>
        ) : null}

        {exportError ? (
          <div className="alert alert-danger" role="alert" data-testid="overview-export-error">
            <strong>Export failed:</strong>
            <span>{exportError}</span>
          </div>
        ) : null}

        {exportSuccess ? (
          <div className="alert alert-success" role="status" data-testid="overview-export-success">
            <strong>Export ready:</strong>
            <span>{exportSuccess}</span>
          </div>
        ) : null}

        {selectedSummary?.post_month_adjustments_detected === true ? (
          <div
            className="alert alert-warning"
            role="alert"
            data-testid="post-month-adjustments-banner"
          >
            <strong>Post-month adjustments detected for {selectedMonthLabel}:</strong>
            <span>
              One or more balance- or due-affecting edits occurred after the 7-day grace window
              closed for this month. Review the full change history in the{' '}
              <Link href="/admin/audit" className="overview-inline-link">
                Audit Log
              </Link>
              .
            </span>
          </div>
        ) : null}

        {/* 3. Collection & Arrears KPI Cards */}
        <div className="detail-grid" aria-label="Monthly maintenance collection metrics">
          <div className="detail-tile">
            <span className="detail-tile-label">Selected Month Collection Rate</span>
            <span className="detail-tile-value" data-testid="overview-collection-rate">
              {maintenanceGrid
                ? formatCollectionRate(maintenanceGrid.collection_rate_percent)
                : 'N/A'}
            </span>
            <span className="overview-tile-subtext">
              {maintenanceGrid
                ? `${formatPaiseToInr(maintenanceGrid.total_collected_paise)} of ${formatPaiseToInr(maintenanceGrid.total_due_paise)} collected`
                : 'Outside configured billing month bounds'}
            </span>
          </div>

          <div className="detail-tile">
            <span className="detail-tile-label">Selected Month Pending Dues</span>
            <span className="detail-tile-value" data-testid="overview-pending-dues">
              {maintenanceGrid ? formatPaiseToInr(maintenanceGrid.total_pending_dues_paise) : 'N/A'}
            </span>
            <span className="overview-tile-subtext">
              Unpaid balance for {selectedMonthLabel}
            </span>
          </div>

          <div className="detail-tile">
            <span className="detail-tile-label">Cumulative Arrears</span>
            <span className="detail-tile-value" data-testid="overview-cumulative-arrears">
              {maintenanceGrid
                ? formatPaiseToInr(maintenanceGrid.total_cumulative_arrears_paise)
                : 'N/A'}
            </span>
            <span className="overview-tile-subtext">
              Total unpaid dues across all flats through {selectedMonthLabel}
            </span>
          </div>
        </div>
      </section>

      {/* 4. Visual Analytics Charts */}
      <div className="overview-charts-grid">
        {/* 6-Month Income vs Expense Bar Chart */}
        <section
          className="card"
          aria-labelledby="income-expense-chart-heading"
          data-testid="income-expense-chart"
        >
          <header className="card-header">
            <p className="eyebrow">6-Month Cash Flow Trend</p>
            <h2 id="income-expense-chart-heading">Income vs. Expense</h2>
            <p className="lead">
              Monthly credits (income) vs. debits (expenses) ending in {selectedMonthLabel}.
              Internal cash/bank transfers are explicitly excluded.
            </p>
          </header>

          <div className="overview-chart-legend" aria-label="Chart legend">
            <span className="overview-legend-item">
              <span className="overview-legend-swatch overview-legend-swatch--credit" />
              Income (Credits)
            </span>
            <span className="overview-legend-item">
              <span className="overview-legend-swatch overview-legend-swatch--debit" />
              Expense (Debits)
            </span>
          </div>

          <div className="overview-svg-wrap">
            <svg
              viewBox={`0 0 ${chartWidth} ${chartHeight}`}
              className="overview-bar-svg"
              role="img"
              aria-labelledby={chartTitleId}
            >
              <title id={chartTitleId}>
                Six-month income versus expense bar chart ending {selectedMonthLabel}, excluding
                internal transfers
              </title>

              {/* Horizontal grid lines & Y-axis labels */}
              {yTicks.map((tick) => (
                <g key={tick.ratio}>
                  <line
                    x1={padLeft}
                    y1={tick.y}
                    x2={chartWidth - padRight}
                    y2={tick.y}
                    className="overview-svg-gridline"
                  />
                  <text
                    x={padLeft - 8}
                    y={tick.y + 4}
                    textAnchor="end"
                    className="overview-svg-axis-label"
                  >
                    {formatCompactAxisInr(tick.valuePaise)}
                  </text>
                </g>
              ))}

              {/* Grouped Bars per Month */}
              {sixMonthSeries.map((point, index) => {
                const slotCenterX = padLeft + groupSlotWidth * index + groupSlotWidth / 2;
                const creditHeight = point.isPreInception
                  ? 0
                  : Math.round((point.totalCreditsPaise / yAxisMaxPaise) * plotHeight);
                const debitHeight = point.isPreInception
                  ? 0
                  : Math.round((point.totalDebitsPaise / yAxisMaxPaise) * plotHeight);

                const creditX = slotCenterX - barWidth - barGap / 2;
                const debitX = slotCenterX + barGap / 2;
                const baselineY = padTop + plotHeight;

                return (
                  <g key={point.month}>
                    {!point.isPreInception ? (
                      <>
                        <rect
                          x={creditX}
                          y={baselineY - creditHeight}
                          width={barWidth}
                          height={Math.max(creditHeight, point.totalCreditsPaise > 0 ? 2 : 0)}
                          rx={3}
                          className="overview-svg-bar-credit"
                        >
                          <title>
                            {point.label} Income: {formatPaiseToInr(point.totalCreditsPaise)}
                          </title>
                        </rect>
                        <rect
                          x={debitX}
                          y={baselineY - debitHeight}
                          width={barWidth}
                          height={Math.max(debitHeight, point.totalDebitsPaise > 0 ? 2 : 0)}
                          rx={3}
                          className="overview-svg-bar-debit"
                        >
                          <title>
                            {point.label} Expense: {formatPaiseToInr(point.totalDebitsPaise)}
                          </title>
                        </rect>
                      </>
                    ) : (
                      <text
                        x={slotCenterX}
                        y={baselineY - 8}
                        textAnchor="middle"
                        className="overview-svg-pre-inception-label"
                      >
                        N/A
                      </text>
                    )}

                    <text
                      x={slotCenterX}
                      y={chartHeight - 16}
                      textAnchor="middle"
                      className={
                        point.month === selectedMonth
                          ? 'overview-svg-axis-label overview-svg-axis-label--selected'
                          : 'overview-svg-axis-label'
                      }
                    >
                      {point.label}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>

          {/* Semantic Exact-Value Table for Accessibility & Auditability */}
          <div className="overview-table-scroll">
            <table className="overview-series-table">
              <thead>
                <tr>
                  <th scope="col">Month</th>
                  <th scope="col">Income (Credits)</th>
                  <th scope="col">Expense (Debits)</th>
                </tr>
              </thead>
              <tbody>
                {sixMonthSeries.map((point) => (
                  <tr
                    key={point.month}
                    className={
                      point.month === selectedMonth ? 'overview-series-row--selected' : undefined
                    }
                  >
                    <td>
                      {point.label}
                      {point.isPreInception ? ' (Pre-inception)' : ''}
                    </td>
                    <td>
                      {point.isPreInception ? '—' : formatPaiseToInr(point.totalCreditsPaise)}
                    </td>
                    <td>
                      {point.isPreInception ? '—' : formatPaiseToInr(point.totalDebitsPaise)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        {/* Category Breakdown Horizontal Bar Chart */}
        <section
          className="card"
          aria-labelledby="category-breakdown-chart-heading"
          data-testid="category-breakdown-chart"
        >
          <header className="card-header">
            <p className="eyebrow">Category Breakdown</p>
            <h2 id="category-breakdown-chart-heading">{selectedMonthLabel} Totals by Category</h2>
            <p className="lead">
              Exact expense and income totals by category for the selected reporting month
              (transfers excluded).
            </p>
          </header>

          {isSelectedPreInception || !selectedSummary ? (
            <p className="overview-empty-note">
              Category totals are unavailable for pre-inception months. Select a month on or after{' '}
              {openingDateLabel}.
            </p>
          ) : (
            <div className="overview-category-sections">
              <CategoryBreakdownPanel
                title="Expenses by Category"
                kind="debit"
                items={expenseBreakdown}
                emptyMessage={`No expenses recorded in ${selectedMonthLabel}.`}
              />
              <CategoryBreakdownPanel
                title="Income by Category"
                kind="credit"
                items={incomeBreakdown}
                emptyMessage={`No income recorded in ${selectedMonthLabel}.`}
              />
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
