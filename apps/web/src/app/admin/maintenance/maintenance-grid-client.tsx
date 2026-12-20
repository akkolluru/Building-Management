'use client';

import {
  type FlatMaintenanceGridDto,
  type FlatMaintenanceGridRowDto,
  formatPaiseToInr,
  paiseToDecimalString,
} from '@repo/shared';
import { type FormEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  MaintenanceRefundDialog,
  type MaintenanceRefundSuccessPayload,
} from '@/components/maintenance-refund-dialog';
import {
  applyZeroExemptionToggle,
  buildMaintenanceMonthOptions,
  canToggleZeroExemption,
  clampBillingMonth,
  computeAdminMaintenanceSummary,
  createDueOverrideFormValues,
  type DueOverrideFieldErrors,
  type DueOverrideFieldName,
  type DueOverrideFormValues,
  filterMaintenanceRows,
  formatCollectionRate,
  formatYearMonthLabel,
  getNetActiveAllocatedFloorPaise,
  getPaymentStatusMeta,
  isClosedBillingMonth,
  MAX_DUE_OVERRIDE_REASON_LENGTH,
  type MaintenanceOccupancyFilter,
  type MaintenanceStatusFilter,
  mapMonthlyDueRpcError,
  type OverrideReasonRow,
  parseFlatMaintenanceGrid,
  parseOverrideReasonMap,
  stepMonth,
  validateAndBuildDueOverridePayload,
  validateDueOverrideField,
} from '@/lib/admin/maintenance';
import type { LedgerFlatOption } from '@/lib/member/ledger';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

interface MaintenanceGridClientProps {
  initialGrid: FlatMaintenanceGridDto;
  initialOverrideReasons: Record<string, string>;
  minMonth: string;
  maxMonth: string;
  currentIstMonth: string;
  defaultMonthlyFeePaise: number;
  openingBalanceDate: string;
  highAmountWarningPaise: number;
}

export function MaintenanceGridClient({
  initialGrid,
  initialOverrideReasons,
  minMonth,
  maxMonth,
  currentIstMonth,
  defaultMonthlyFeePaise,
  openingBalanceDate,
  highAmountWarningPaise,
}: MaintenanceGridClientProps) {
  const idPrefix = useId();

  const [selectedMonth, setSelectedMonth] = useState<string>(initialGrid.billing_month);
  const [grid, setGrid] = useState<FlatMaintenanceGridDto>(initialGrid);
  const [overrideReasons, setOverrideReasons] =
    useState<Record<string, string>>(initialOverrideReasons);
  const [isLoadingGrid, setIsLoadingGrid] = useState(false);
  const [gridError, setGridError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [pageSuccess, setPageSuccess] = useState<string | null>(null);

  // Filters
  const [statusFilter, setStatusFilter] = useState<MaintenanceStatusFilter>('all');
  const [occupancyFilter, setOccupancyFilter] = useState<MaintenanceOccupancyFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');

  // Override Modal State
  const [editingRow, setEditingRow] = useState<FlatMaintenanceGridRowDto | null>(null);
  const [values, setValues] = useState<DueOverrideFormValues | null>(null);
  const [fieldErrors, setFieldErrors] = useState<DueOverrideFieldErrors>({});
  const [modalError, setModalError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Refund Modal State
  const [isRefundDialogOpen, setIsRefundDialogOpen] = useState(false);
  const [refundInitialFlatId, setRefundInitialFlatId] = useState<string | undefined>(undefined);

  const flatOptions = useMemo<LedgerFlatOption[]>(
    () =>
      grid.rows.map((row) => ({
        id: row.flat_id,
        flat_number: row.flat_number,
        resident_name: row.resident_name_snapshot,
      })),
    [grid.rows],
  );

  const requestSeqRef = useRef(0);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const fieldRefs = useRef<
    Partial<Record<DueOverrideFieldName, HTMLInputElement | HTMLTextAreaElement | null>>
  >({});

  const monthOptions = useMemo(
    () => buildMaintenanceMonthOptions(minMonth, maxMonth),
    [minMonth, maxMonth],
  );

  const summary = useMemo(
    () => computeAdminMaintenanceSummary(grid.rows, overrideReasons),
    [grid.rows, overrideReasons],
  );

  const filteredRows = useMemo(
    () =>
      filterMaintenanceRows(grid.rows, {
        status: statusFilter,
        occupancy: occupancyFilter,
        search: searchQuery,
      }),
    [grid.rows, statusFilter, occupancyFilter, searchQuery],
  );

  const hasActiveFilters =
    statusFilter !== 'all' || occupancyFilter !== 'all' || searchQuery.trim().length > 0;

  const isSelectedMonthClosed = isClosedBillingMonth(selectedMonth, currentIstMonth);
  const isAtMinMonth = selectedMonth <= minMonth;
  const isAtMaxMonth = selectedMonth >= maxMonth;

  const loadMonthData = useCallback(
    async (targetMonth: string, announce: boolean) => {
      const clamped = clampBillingMonth(targetMonth, minMonth, maxMonth);
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;

      setSelectedMonth(clamped);
      setIsLoadingGrid(true);
      setGridError(null);

      try {
        const supabase = getBrowserSupabaseClient();
        const [gridResult, overridesResult] = await Promise.all([
          supabase.rpc('get_flat_maintenance_grid', { p_month: clamped }),
          supabase
            .from('maintenance_monthly_dues')
            .select('flat_id, override_reason')
            .eq('billing_month', clamped)
            .not('override_reason', 'is', null)
            .returns<OverrideReasonRow[]>(),
        ]);

        if (gridResult.error) {
          throw new Error(gridResult.error.message);
        }
        if (overridesResult.error) {
          throw new Error(overridesResult.error.message);
        }

        const parsedGrid = parseFlatMaintenanceGrid(gridResult.data);
        const parsedOverrides = parseOverrideReasonMap(overridesResult.data);

        if (seq !== requestSeqRef.current) {
          return;
        }

        setGrid(parsedGrid);
        setOverrideReasons(parsedOverrides);
        if (announce) {
          setStatusMessage(
            `Loaded 20-flat maintenance grid for ${formatYearMonthLabel(parsedGrid.billing_month)}.`,
          );
        }
      } catch (err) {
        if (seq !== requestSeqRef.current) {
          return;
        }
        setGridError(
          err instanceof Error
            ? `Could not load maintenance grid: ${err.message}`
            : 'Could not load maintenance grid. Showing last loaded values.',
        );
      } finally {
        if (seq === requestSeqRef.current) {
          setIsLoadingGrid(false);
        }
      }
    },
    [minMonth, maxMonth],
  );

  useEffect(() => {
    const dialog = dialogRef.current;
    if (editingRow && dialog && !dialog.open) {
      dialog.returnValue = '';
      dialog.showModal();
      const firstTarget = values?.isExempt ? fieldRefs.current.reason : fieldRefs.current.dueInr;
      firstTarget?.focus();
    }
  }, [editingRow, values?.isExempt]);

  const setFieldRef =
    (field: DueOverrideFieldName) => (el: HTMLInputElement | HTMLTextAreaElement | null) => {
      fieldRefs.current[field] = el;
    };

  const handleStepMonth = (delta: -1 | 1) => {
    const next = stepMonth(selectedMonth, delta, minMonth, maxMonth);
    if (next === selectedMonth) {
      return;
    }
    setPageSuccess(null);
    void loadMonthData(next, true);
  };

  const handleClearFilters = () => {
    setStatusFilter('all');
    setOccupancyFilter('all');
    setSearchQuery('');
  };

  const openOverrideDialog = (row: FlatMaintenanceGridRowDto) => {
    setEditingRow(row);
    setValues(createDueOverrideFormValues(row));
    setFieldErrors({});
    setModalError(null);
    setPageSuccess(null);
  };

  const openRefundDialog = (flatId?: string) => {
    setPageSuccess(null);
    setRefundInitialFlatId(flatId);
    setIsRefundDialogOpen(true);
  };

  const handleRefundSuccess = async (result: MaintenanceRefundSuccessPayload) => {
    setIsRefundDialogOpen(false);
    setRefundInitialFlatId(undefined);
    await loadMonthData(selectedMonth, false);
    const flatLabel = result.flatNumber ? `Flat ${result.flatNumber}` : 'selected flat';
    setPageSuccess(
      result.isDuplicate
        ? `Maintenance refund for ${flatLabel} was already recorded (duplicate prevented).`
        : `Recorded maintenance refund of ${formatPaiseToInr(result.totalRefundPaise)} for ${flatLabel} and logged in the audit trail.`,
    );
  };

  const closeOverrideDialog = () => {
    if (isSubmitting) {
      return;
    }
    const dialog = dialogRef.current;
    if (dialog?.open) {
      dialog.close();
      dialog.returnValue = '';
    }
    setEditingRow(null);
    setValues(null);
    setFieldErrors({});
    setModalError(null);
  };

  const editingFloorPaise = editingRow ? getNetActiveAllocatedFloorPaise(editingRow) : 0;
  const isExemptToggleAllowed = canToggleZeroExemption(editingFloorPaise);

  const handleTextChange = (field: DueOverrideFieldName, nextValue: string) => {
    if (!values) {
      return;
    }
    const nextValues: DueOverrideFormValues = { ...values, [field]: nextValue };
    setValues(nextValues);
    setModalError(null);

    if (fieldErrors[field]) {
      const nextErr = validateDueOverrideField(field, nextValues, editingFloorPaise);
      if (nextErr === null) {
        setFieldErrors((prev) => {
          const copy = { ...prev };
          delete copy[field];
          return copy;
        });
      }
    }
  };

  const handleFieldBlur = (field: DueOverrideFieldName) => {
    if (!values) {
      return;
    }
    const err = validateDueOverrideField(field, values, editingFloorPaise);
    setFieldErrors((prev) => {
      if (err === null) {
        if (!prev[field]) {
          return prev;
        }
        const copy = { ...prev };
        delete copy[field];
        return copy;
      }
      return { ...prev, [field]: err };
    });
  };

  const handleExemptToggle = (nextChecked: boolean) => {
    if (!values || !editingRow) {
      return;
    }
    const fallbackDueInr =
      editingRow.due_paise > 0
        ? paiseToDecimalString(editingRow.due_paise)
        : paiseToDecimalString(defaultMonthlyFeePaise);
    const nextValues = applyZeroExemptionToggle(
      values,
      nextChecked,
      editingFloorPaise,
      fallbackDueInr,
    );
    setValues(nextValues);
    setModalError(null);

    if (fieldErrors.dueInr) {
      const nextErr = validateDueOverrideField('dueInr', nextValues, editingFloorPaise);
      setFieldErrors((prev) => {
        if (nextErr === null) {
          const copy = { ...prev };
          delete copy.dueInr;
          return copy;
        }
        return { ...prev, dueInr: nextErr };
      });
    }
  };

  const handleSubmitOverride = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!editingRow || !values || isSubmitting) {
      return;
    }

    setModalError(null);

    const validation = validateAndBuildDueOverridePayload(values, {
      flatId: editingRow.flat_id,
      billingMonth: selectedMonth,
      netActiveAllocatedPaise: editingFloorPaise,
    });

    if (!validation.ok) {
      setFieldErrors(validation.fieldErrors);
      setModalError(validation.summaryError);
      if (validation.firstInvalidField) {
        fieldRefs.current[validation.firstInvalidField]?.focus();
      }
      return;
    }

    setFieldErrors({});
    setIsSubmitting(true);

    try {
      const supabase = getBrowserSupabaseClient();
      const { error } = await supabase.rpc('admin_update_monthly_due', validation.payload);

      if (error) {
        setModalError(mapMonthlyDueRpcError(error));
        return;
      }

      const targetFlatNumber = editingRow.flat_number;
      const targetDuePaise = validation.payload.p_due_paise;
      const targetIsExempt = validation.payload.p_is_exempt;
      const targetIsVacant = validation.payload.p_is_vacant;

      const dialog = dialogRef.current;
      if (dialog?.open) {
        dialog.close();
        dialog.returnValue = '';
      }
      setEditingRow(null);
      setValues(null);
      setFieldErrors({});
      setModalError(null);

      await loadMonthData(selectedMonth, false);

      setPageSuccess(
        `Flat ${targetFlatNumber} for ${formatYearMonthLabel(selectedMonth)} updated to ${
          targetIsExempt ? '₹0 (Exempt)' : formatPaiseToInr(targetDuePaise)
        } (${targetIsVacant ? 'Vacant' : 'Occupied'}) and recorded in the audit log.`,
      );
    } catch (err) {
      setModalError(
        err instanceof Error
          ? err.message
          : 'Unexpected network error while saving monthly due override. Please try again.',
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const headingId = `${idPrefix}-heading`;
  const tableCaptionId = `${idPrefix}-table-caption`;
  const dialogTitleId = `${idPrefix}-dialog-title`;
  const monthSelectId = `${idPrefix}-month-select`;
  const statusFilterId = `${idPrefix}-status-filter`;
  const occupancyFilterId = `${idPrefix}-occupancy-filter`;
  const searchInputId = `${idPrefix}-search-input`;

  const fieldId = (name: string) => `${idPrefix}-${name}`;
  const hintId = (name: string) => `${idPrefix}-${name}-hint`;
  const errorId = (name: string) => `${idPrefix}-${name}-error`;

  const describedBy = (name: DueOverrideFieldName) => {
    const ids = [hintId(name)];
    if (fieldErrors[name]) {
      ids.push(errorId(name));
    }
    return ids.join(' ');
  };

  const monthLabel = formatYearMonthLabel(grid.billing_month);
  const collectionRateLabel = formatCollectionRate(summary.collectionRatePercent);

  return (
    <div className="admin-page-stack">
      <section className="card" aria-labelledby={headingId}>
        <header className="card-header">
          <div className="admin-maintenance-header-row">
            <div>
              <p className="eyebrow">Maintenance Governance</p>
              <h1 id={headingId}>20-Flat Maintenance Grid</h1>
            </div>
            <div className="admin-maintenance-header-actions">
              {isSelectedMonthClosed ? (
                <span className="config-badge config-badge--vacant" data-testid="closed-month-pill">
                  Closed Month
                </span>
              ) : selectedMonth > currentIstMonth ? (
                <span
                  className="config-badge config-badge--override"
                  data-testid="advance-month-pill"
                >
                  Advance Month
                </span>
              ) : (
                <span
                  className="config-badge config-badge--credit"
                  data-testid="current-month-pill"
                >
                  Current IST Month
                </span>
              )}
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => openRefundDialog()}
                data-testid="admin-maintenance-issue-refund-button"
              >
                Issue Refund
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void loadMonthData(selectedMonth, true)}
                disabled={isLoadingGrid}
              >
                {isLoadingGrid ? 'Refreshing…' : 'Refresh'}
              </button>
            </div>
          </div>
          <p className="lead">
            Review monthly dues, clamped collections, and cumulative arrears across all 20 flats, or
            override an individual flat&apos;s due amount, ₹0 exemption, and occupancy snapshot with
            a mandatory audit reason.
          </p>
        </header>

        {/* Clamped Month Picker [billing_start_month .. current_ist_month + 12] */}
        <div className="month-picker-bar" role="group" aria-label="Billing month selector">
          <button
            type="button"
            className="btn btn-secondary btn-sm month-step-btn"
            aria-label="Previous billing month"
            disabled={isAtMinMonth || isLoadingGrid}
            onClick={() => handleStepMonth(-1)}
            data-testid="admin-month-prev"
          >
            ‹ Prev
          </button>

          <div className="month-select-wrap">
            <label htmlFor={monthSelectId} className="visually-hidden">
              Billing month
            </label>
            <select
              id={monthSelectId}
              className="field-input month-select"
              value={selectedMonth}
              disabled={isLoadingGrid}
              onChange={(event) => {
                setPageSuccess(null);
                void loadMonthData(event.target.value, true);
              }}
              data-testid="admin-month-select"
            >
              {monthOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label} ({opt.value})
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            className="btn btn-secondary btn-sm month-step-btn"
            aria-label="Next billing month"
            disabled={isAtMaxMonth || isLoadingGrid}
            onClick={() => handleStepMonth(1)}
            data-testid="admin-month-next"
          >
            Next ›
          </button>
        </div>

        {statusMessage ? (
          <p className="visually-hidden" role="status">
            {statusMessage}
          </p>
        ) : null}

        {pageSuccess ? (
          <div
            className="alert alert-success"
            role="status"
            data-testid="admin-maintenance-success"
          >
            {pageSuccess}
          </div>
        ) : null}

        {gridError ? (
          <div className="alert alert-error" role="alert" data-testid="admin-maintenance-error">
            {gridError}
          </div>
        ) : null}

        {/* Clamped Collection KPI Strip */}
        <div
          className="maintenance-summary-grid"
          aria-label={`Maintenance summary KPIs for ${monthLabel}`}
        >
          <div className="maintenance-summary-tile">
            <span className="detail-tile-label">Total Due</span>
            <p className="maintenance-summary-value" data-testid="kpi-total-due">
              {formatPaiseToInr(summary.totalDuePaise)}
            </p>
            <p className="maintenance-summary-caption">{monthLabel}</p>
          </div>

          <div className="maintenance-summary-tile">
            <span className="detail-tile-label">Clamped Collected</span>
            <p className="maintenance-summary-value" data-testid="kpi-total-collected">
              {formatPaiseToInr(summary.totalCollectedPaise)}
            </p>
            <p className="maintenance-summary-caption">Capped at each flat&apos;s due</p>
          </div>

          <div className="maintenance-summary-tile">
            <span className="detail-tile-label">Month Pending</span>
            <p className="maintenance-summary-value" data-testid="kpi-total-pending">
              {formatPaiseToInr(summary.totalPendingPaise)}
            </p>
            <p className="maintenance-summary-caption">Unpaid for {monthLabel}</p>
          </div>

          <div className="maintenance-summary-tile">
            <span className="detail-tile-label">Collection %</span>
            <p className="maintenance-summary-value" data-testid="kpi-collection-rate">
              {collectionRateLabel}
            </p>
            <p className="maintenance-summary-caption">
              Arrears: {formatPaiseToInr(summary.totalCumulativeArrearsPaise)}
            </p>
          </div>
        </div>

        {/* Status Breakdown Counts */}
        <div className="kpi-counts-strip" aria-label="Flat status breakdown">
          <span className="status-badge status-badge--paid" data-testid="kpi-count-paid">
            <span aria-hidden="true">✓</span> Paid: {summary.paidCount}
          </span>
          <span className="status-badge status-badge--partial" data-testid="kpi-count-partial">
            <span aria-hidden="true">◐</span> Partial: {summary.partialCount}
          </span>
          <span className="status-badge status-badge--pending" data-testid="kpi-count-pending">
            <span aria-hidden="true">!</span> Pending: {summary.pendingCount}
          </span>
          <span className="status-badge status-badge--exempt" data-testid="kpi-count-exempt">
            <span aria-hidden="true">—</span> Exempt: {summary.exemptCount}
          </span>
          <span className="occupancy-tag-vacant" data-testid="kpi-count-vacant">
            Vacant: {summary.vacantCount}
          </span>
          {summary.overriddenCount > 0 ? (
            <span className="config-badge config-badge--override" data-testid="kpi-count-overrides">
              Manual Overrides: {summary.overriddenCount}
            </span>
          ) : null}
        </div>

        {/* Filters (<search> landmark) */}
        <search aria-label="Filter maintenance grid">
          <div className="maintenance-filter-bar">
            <div className="field">
              <label className="field-label" htmlFor={statusFilterId}>
                Payment Status
              </label>
              <select
                id={statusFilterId}
                className="field-input"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as MaintenanceStatusFilter)}
                data-testid="filter-status"
              >
                <option value="all">All Statuses</option>
                <option value="paid">Paid</option>
                <option value="partial">Partial</option>
                <option value="pending">Pending</option>
                <option value="exempt">Exempt</option>
              </select>
            </div>

            <div className="field">
              <label className="field-label" htmlFor={occupancyFilterId}>
                Occupancy
              </label>
              <select
                id={occupancyFilterId}
                className="field-input"
                value={occupancyFilter}
                onChange={(e) => setOccupancyFilter(e.target.value as MaintenanceOccupancyFilter)}
                data-testid="filter-occupancy"
              >
                <option value="all">All Flats</option>
                <option value="occupied">Occupied</option>
                <option value="vacant">Vacant</option>
              </select>
            </div>

            <div className="field maintenance-filter-search">
              <label className="field-label" htmlFor={searchInputId}>
                Search Flat or Resident
              </label>
              <input
                id={searchInputId}
                type="search"
                className="field-input"
                placeholder="e.g., 101 or Sharma"
                value={searchQuery}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                onChange={(e) => setSearchQuery(e.target.value)}
                data-testid="filter-search"
              />
            </div>

            <div className="maintenance-filter-meta">
              <span className="field-hint" data-testid="filtered-row-count">
                Showing {filteredRows.length} of {grid.rows.length} flats
              </span>
              {hasActiveFilters ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleClearFilters}
                  data-testid="filter-clear-button"
                >
                  Clear Filters
                </button>
              ) : null}
            </div>
          </div>
        </search>

        {/* Accessible Keyboard-Scrollable 20-Flat Table */}
        <div tabIndex={0} role="region" aria-labelledby={tableCaptionId} className="table-wrapper">
          <table
            className="maintenance-table admin-maintenance-table"
            data-testid="admin-maintenance-grid"
          >
            <caption id={tableCaptionId} className="visually-hidden">
              Admin 20-flat maintenance grid for {monthLabel}
            </caption>
            <thead>
              <tr>
                <th scope="col">Flat &amp; Resident</th>
                <th scope="col">Due</th>
                <th scope="col">Paid</th>
                <th scope="col">Pending</th>
                <th scope="col">Cumulative Arrears</th>
                <th scope="col">Status &amp; Override</th>
                <th scope="col">Action</th>
              </tr>
            </thead>
            <tbody>
              {filteredRows.length === 0 ? (
                <tr>
                  <td colSpan={7} className="admin-empty-table-cell">
                    No flats match the current filter criteria.
                  </td>
                </tr>
              ) : (
                filteredRows.map((row) => {
                  const statusMeta = getPaymentStatusMeta(row.status);
                  const overrideReason = overrideReasons[row.flat_id] ?? null;

                  return (
                    <tr
                      key={row.flat_id}
                      className="maintenance-row"
                      data-testid={`admin-flat-row-${row.flat_number}`}
                    >
                      <th scope="row" className="maintenance-flat-cell">
                        <div className="maintenance-flat-header">
                          <span className="maintenance-flat-number">Flat {row.flat_number}</span>
                          {row.is_vacant ? (
                            <span
                              className="occupancy-tag-vacant"
                              data-testid={`admin-flat-vacant-${row.flat_number}`}
                            >
                              Vacant
                            </span>
                          ) : null}
                        </div>
                        <span className="maintenance-resident-name">
                          {row.resident_name_snapshot}
                        </span>
                      </th>

                      <td
                        data-label="Due"
                        className="tabular-amount"
                        data-testid={`admin-flat-due-${row.flat_number}`}
                      >
                        {formatPaiseToInr(row.due_paise)}
                      </td>

                      <td
                        data-label="Paid"
                        className="tabular-amount"
                        data-testid={`admin-flat-paid-${row.flat_number}`}
                      >
                        {formatPaiseToInr(row.flat_collected_paise)}
                      </td>

                      <td
                        data-label="Pending"
                        className="tabular-amount"
                        data-testid={`admin-flat-pending-${row.flat_number}`}
                      >
                        {formatPaiseToInr(row.flat_pending_paise)}
                      </td>

                      <td
                        data-label="Cumulative Arrears"
                        className={`tabular-amount${
                          row.cumulative_arrears_paise > 0 ? ' maintenance-arrears-due' : ''
                        }`}
                        data-testid={`admin-flat-arrears-${row.flat_number}`}
                      >
                        {formatPaiseToInr(row.cumulative_arrears_paise)}
                      </td>

                      <td data-label="Status">
                        <div className="admin-status-override-cell">
                          <div className="maintenance-badges-row">
                            <span
                              className={`status-badge ${statusMeta.toneClass}`}
                              data-testid={`admin-flat-status-${row.flat_number}`}
                            >
                              <span aria-hidden="true">{statusMeta.symbol}</span>
                              <span>{statusMeta.label}</span>
                            </span>

                            {overrideReason ? (
                              <span
                                className="config-badge config-badge--override"
                                data-testid={`admin-flat-override-badge-${row.flat_number}`}
                              >
                                Manual Override
                              </span>
                            ) : null}
                          </div>

                          {overrideReason ? (
                            <p
                              className="override-reason-note"
                              data-testid={`admin-flat-override-reason-${row.flat_number}`}
                            >
                              {overrideReason}
                            </p>
                          ) : null}
                        </div>
                      </td>

                      <td data-label="Action">
                        <div className="table-actions">
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => openOverrideDialog(row)}
                            data-testid={`override-due-${row.flat_number}`}
                          >
                            Override Due
                          </button>
                          {row.net_paid_paise > 0 ? (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => openRefundDialog(row.flat_id)}
                              data-testid={`refund-flat-${row.flat_number}`}
                            >
                              Refund
                            </button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Native <dialog> Per-Month Due Override Modal */}
      <dialog
        ref={dialogRef}
        className="admin-dialog admin-dialog--wide"
        aria-labelledby={dialogTitleId}
        data-testid="due-override-dialog"
        onCancel={(event) => {
          if (isSubmitting) {
            event.preventDefault();
            return;
          }
          event.preventDefault();
          closeOverrideDialog();
        }}
      >
        {editingRow && values ? (
          <div className="admin-dialog-panel">
            <header className="admin-dialog-header">
              <p className="eyebrow">
                Per-Month Due Override · {formatYearMonthLabel(selectedMonth)} ({selectedMonth})
              </p>
              <h1 id={dialogTitleId} className="admin-dialog-title">
                Override Due — Flat {editingRow.flat_number} ({editingRow.resident_name_snapshot})
              </h1>
            </header>

            {isSelectedMonthClosed ? (
              <div className="alert alert-warning" role="alert" data-testid="closed-month-warning">
                <strong>Closed Month Warning:</strong> Overriding{' '}
                {formatYearMonthLabel(selectedMonth)} ({selectedMonth}) alters historical
                maintenance figures and triggers the Post-Month Adjustments indicator on monthly
                statements.
              </div>
            ) : null}

            <div className="allocation-floor-box" data-testid="override-allocation-floor">
              <div className="allocation-floor-row">
                <span className="detail-tile-label">Net Active Allocated Floor (Paid)</span>
                <strong className="tabular-amount">{formatPaiseToInr(editingFloorPaise)}</strong>
              </div>
              <p className="field-hint">
                The monthly due cannot be lowered below existing net payments allocated to Flat{' '}
                {editingRow.flat_number} for {formatYearMonthLabel(selectedMonth)}.
              </p>
            </div>

            {modalError ? (
              <div
                className="alert alert-error"
                role="alert"
                data-testid="due-override-error-banner"
              >
                {modalError}
              </div>
            ) : null}

            <form
              className="form-stack"
              method="post"
              noValidate
              aria-labelledby={dialogTitleId}
              onSubmit={handleSubmitOverride}
            >
              {/* ₹0 Exemption Toggle */}
              <div className="propagation-box">
                <div className="switch-row">
                  <input
                    id={fieldId('isExempt')}
                    name="is_exempt"
                    type="checkbox"
                    {...({ switch: '' } as Record<string, string>)}
                    className="settings-switch"
                    checked={values.isExempt}
                    disabled={!isExemptToggleAllowed || isSubmitting}
                    aria-describedby={hintId('isExempt')}
                    onChange={(e) => handleExemptToggle(e.target.checked)}
                    data-testid="override-exempt-switch"
                  />
                  <label className="switch-label" htmlFor={fieldId('isExempt')}>
                    ₹0 Exemption (Waive maintenance due for this month)
                  </label>
                </div>

                {!isExemptToggleAllowed ? (
                  <p
                    id={hintId('isExempt')}
                    className="field-hint allocation-floor-warning"
                    data-testid="exempt-blocked-hint"
                  >
                    Disabled because {formatPaiseToInr(editingFloorPaise)} is already allocated to
                    this month. Refund or edit existing transactions first before applying a ₹0
                    exemption.
                  </p>
                ) : (
                  <p id={hintId('isExempt')} className="field-hint">
                    Sets due amount to ₹0 and marks this flat Exempt for{' '}
                    {formatYearMonthLabel(selectedMonth)}.
                  </p>
                )}
              </div>

              {/* Monthly Due Amount (INR) */}
              <div className="field">
                <label className="field-label" htmlFor={fieldId('dueInr')}>
                  Monthly Due Amount (₹) <span aria-hidden="true">*</span>
                </label>
                <span id={hintId('dueInr')} className="field-hint">
                  Decimal INR (e.g., 2500 or 1850.50). Minimum allowed:{' '}
                  {formatPaiseToInr(editingFloorPaise)}.
                </span>
                <input
                  ref={setFieldRef('dueInr')}
                  id={fieldId('dueInr')}
                  name="due_inr"
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                  disabled={values.isExempt || isSubmitting}
                  className="field-input tabular-amount"
                  value={values.dueInr}
                  aria-invalid={fieldErrors.dueInr ? 'true' : 'false'}
                  aria-describedby={describedBy('dueInr')}
                  onChange={(e) => handleTextChange('dueInr', e.target.value)}
                  onBlur={() => handleFieldBlur('dueInr')}
                  data-testid="override-due-input"
                />
                {fieldErrors.dueInr ? (
                  <p
                    id={errorId('dueInr')}
                    className="field-error"
                    data-testid="override-due-error"
                  >
                    Error: {fieldErrors.dueInr}
                  </p>
                ) : null}
              </div>

              {/* Occupancy Snapshot Toggle */}
              <div className="switch-row">
                <input
                  id={fieldId('isVacant')}
                  name="is_vacant"
                  type="checkbox"
                  {...({ switch: '' } as Record<string, string>)}
                  className="settings-switch"
                  checked={values.isVacant}
                  disabled={isSubmitting}
                  onChange={(e) => {
                    setValues((prev) => (prev ? { ...prev, isVacant: e.target.checked } : prev));
                    setModalError(null);
                  }}
                  data-testid="override-vacant-switch"
                />
                <label className="switch-label" htmlFor={fieldId('isVacant')}>
                  Mark flat as Vacant for {formatYearMonthLabel(selectedMonth)} snapshot
                </label>
              </div>

              {/* Mandatory Audit Reason */}
              <div className="field">
                <label className="field-label" htmlFor={fieldId('reason')}>
                  Audit Reason <span aria-hidden="true">*</span>
                </label>
                <span id={hintId('reason')} className="field-hint">
                  Required (1–{MAX_DUE_OVERRIDE_REASON_LENGTH} characters). Displayed as the manual
                  override note and stored permanently in the audit log.
                </span>
                <textarea
                  ref={setFieldRef('reason')}
                  id={fieldId('reason')}
                  name="reason"
                  rows={3}
                  maxLength={MAX_DUE_OVERRIDE_REASON_LENGTH}
                  required
                  disabled={isSubmitting}
                  className="field-input field-textarea"
                  placeholder="e.g., Committee approved ₹0 waiver while flat undergoes plumbing renovation"
                  value={values.reason}
                  aria-invalid={fieldErrors.reason ? 'true' : 'false'}
                  aria-describedby={describedBy('reason')}
                  onChange={(e) => handleTextChange('reason', e.target.value)}
                  onBlur={() => handleFieldBlur('reason')}
                  data-testid="override-reason-input"
                />
                {fieldErrors.reason ? (
                  <p
                    id={errorId('reason')}
                    className="field-error"
                    data-testid="override-reason-error"
                  >
                    Error: {fieldErrors.reason}
                  </p>
                ) : null}
              </div>

              <div className="admin-dialog-footer">
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={isSubmitting}
                  onClick={closeOverrideDialog}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={isSubmitting}
                  data-testid="override-save-button"
                >
                  {isSubmitting ? 'Saving Override…' : 'Save Monthly Override'}
                </button>
              </div>
            </form>
          </div>
        ) : null}
      </dialog>

      {/* Reusable Maintenance Refund Modal (<dialog>) */}
      <MaintenanceRefundDialog
        open={isRefundDialogOpen}
        onClose={() => {
          setIsRefundDialogOpen(false);
          setRefundInitialFlatId(undefined);
        }}
        flats={flatOptions}
        initialFlatId={refundInitialFlatId}
        openingBalanceDate={openingBalanceDate}
        highAmountWarningPaise={highAmountWarningPaise}
        onSuccess={handleRefundSuccess}
      />
    </div>
  );
}
