'use client';

import { type FlatMaintenanceGridDto, formatPaiseToInr } from '@repo/shared';
import { type TouchEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatUpdatedTimeIst } from '@/lib/member/balances';
import {
  buildMaintenanceMonthOptions,
  clampBillingMonth,
  formatCollectionRate,
  formatYearMonthLabel,
  getPaymentStatusMeta,
  isOwnFlatRow,
  parseFlatMaintenanceGrid,
  stepMonth,
} from '@/lib/member/maintenance';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

interface MaintenanceClientProps {
  initialGrid: FlatMaintenanceGridDto;
  minMonth: string;
  maxMonth: string;
  userFlatId: string | null;
  initialFetchedAtIso: string;
}

const PULL_THRESHOLD_PX = 64;
const PULL_MAX_PX = 96;
const FOCUS_REFRESH_DEBOUNCE_MS = 1500;

export function MaintenanceClient({
  initialGrid,
  minMonth,
  maxMonth,
  userFlatId,
  initialFetchedAtIso,
}: MaintenanceClientProps) {
  const [selectedMonth, setSelectedMonth] = useState<string>(initialGrid.billing_month);
  const [grid, setGrid] = useState<FlatMaintenanceGridDto>(initialGrid);
  const [updatedAtIso, setUpdatedAtIso] = useState<string>(initialFetchedAtIso);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [pullDistancePx, setPullDistancePx] = useState(0);

  const selectedMonthRef = useRef(selectedMonth);
  const requestSeqRef = useRef(0);
  const lastFocusRefreshRef = useRef(0);
  const touchStartYRef = useRef<number | null>(null);

  useEffect(() => {
    selectedMonthRef.current = selectedMonth;
  }, [selectedMonth]);

  const monthOptions = useMemo(
    () => buildMaintenanceMonthOptions(minMonth, maxMonth),
    [minMonth, maxMonth],
  );

  const loadMonthGrid = useCallback(
    async (targetMonth: string, source: 'month-change' | 'manual' | 'pull' | 'auto') => {
      const clamped = clampBillingMonth(targetMonth, minMonth, maxMonth);
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;

      setSelectedMonth(clamped);
      selectedMonthRef.current = clamped;
      setIsLoading(true);
      setErrorMessage(null);

      try {
        const supabase = getBrowserSupabaseClient();
        const { data, error } = await supabase.rpc('get_flat_maintenance_grid', {
          p_month: clamped,
        });

        if (error) {
          throw new Error(error.message);
        }

        const parsed = parseFlatMaintenanceGrid(data);
        if (seq !== requestSeqRef.current) {
          return;
        }

        const now = new Date();
        setGrid(parsed);
        setUpdatedAtIso(now.toISOString());

        if (source !== 'auto') {
          setStatusMessage(
            `Loaded maintenance status for ${formatYearMonthLabel(parsed.billing_month)}.`,
          );
        }
      } catch {
        if (seq !== requestSeqRef.current) {
          return;
        }
        setErrorMessage('Could not load flat maintenance data. Showing the last loaded values.');
      } finally {
        if (seq === requestSeqRef.current) {
          setIsLoading(false);
        }
      }
    },
    [minMonth, maxMonth],
  );

  // Debounced window-focus & visibility refresh (strictly network-only, read-only RPC).
  useEffect(() => {
    const triggerDebouncedRefresh = () => {
      const now = Date.now();
      if (now - lastFocusRefreshRef.current < FOCUS_REFRESH_DEBOUNCE_MS) {
        return;
      }
      lastFocusRefreshRef.current = now;
      void loadMonthGrid(selectedMonthRef.current, 'auto');
    };

    const handleFocus = () => triggerDebouncedRefresh();
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        triggerDebouncedRefresh();
      }
    };

    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [loadMonthGrid]);

  function handleStepMonth(delta: -1 | 1) {
    const next = stepMonth(selectedMonth, delta, minMonth, maxMonth);
    if (next === selectedMonth) {
      return;
    }
    void loadMonthGrid(next, 'month-change');
  }

  function handleTouchStart(event: TouchEvent<HTMLDivElement>) {
    if (window.scrollY > 0 || isLoading) {
      touchStartYRef.current = null;
      return;
    }
    const firstTouch = event.touches[0];
    touchStartYRef.current = firstTouch ? firstTouch.clientY : null;
  }

  function handleTouchMove(event: TouchEvent<HTMLDivElement>) {
    if (touchStartYRef.current === null || window.scrollY > 0) {
      return;
    }
    const firstTouch = event.touches[0];
    if (!firstTouch) {
      return;
    }
    const delta = firstTouch.clientY - touchStartYRef.current;
    if (delta > 0) {
      setPullDistancePx(Math.min(delta, PULL_MAX_PX));
    } else {
      setPullDistancePx(0);
    }
  }

  function handleTouchEnd() {
    if (touchStartYRef.current === null) {
      return;
    }
    const shouldRefresh = pullDistancePx >= PULL_THRESHOLD_PX;
    touchStartYRef.current = null;
    setPullDistancePx(0);
    if (shouldRefresh) {
      void loadMonthGrid(selectedMonthRef.current, 'pull');
    }
  }

  const isAtMinMonth = selectedMonth <= minMonth;
  const isAtMaxMonth = selectedMonth >= maxMonth;
  const updatedLabel = formatUpdatedTimeIst(new Date(updatedAtIso));
  const collectionRateLabel = formatCollectionRate(grid.collection_rate_percent);

  return (
    <div
      className="member-page-stack"
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchEnd}
    >
      {pullDistancePx > 12 ? (
        <div className="pull-indicator" aria-hidden="true">
          {pullDistancePx >= PULL_THRESHOLD_PX
            ? 'Release to refresh maintenance grid'
            : 'Pull to refresh'}
        </div>
      ) : null}

      <div className="balances-header-row">
        <div className="balances-header-meta">
          <h1>20-Flat Maintenance</h1>
          <p className="balances-updated" data-testid="maintenance-updated-at">
            Updated {updatedLabel}
          </p>
        </div>

        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void loadMonthGrid(selectedMonth, 'manual')}
          disabled={isLoading}
        >
          {isLoading ? 'Refreshing...' : 'Refresh'}
        </button>
      </div>

      {/* Clamped Month Picker */}
      <section className="month-picker-bar" aria-label="Billing month selector">
        <button
          type="button"
          className="btn btn-secondary btn-sm month-step-btn"
          aria-label="Previous month"
          disabled={isAtMinMonth || isLoading}
          onClick={() => handleStepMonth(-1)}
          data-testid="month-prev-button"
        >
          ‹ Prev
        </button>

        <div className="month-select-wrap">
          <label htmlFor="maintenance-month-select" className="visually-hidden">
            Billing month
          </label>
          <select
            id="maintenance-month-select"
            className="field-input month-select"
            value={selectedMonth}
            disabled={isLoading}
            onChange={(event) => void loadMonthGrid(event.target.value, 'month-change')}
            data-testid="month-select"
          >
            {monthOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <button
          type="button"
          className="btn btn-secondary btn-sm month-step-btn"
          aria-label="Next month"
          disabled={isAtMaxMonth || isLoading}
          onClick={() => handleStepMonth(1)}
          data-testid="month-next-button"
        >
          Next ›
        </button>
      </section>

      {statusMessage ? (
        <p className="visually-hidden" role="status">
          {statusMessage}
        </p>
      ) : null}

      {errorMessage ? (
        <div className="alert alert-error" role="alert">
          {errorMessage}
        </div>
      ) : null}

      {/* Summary Strip */}
      <section
        className="maintenance-summary-grid"
        aria-label={`Maintenance summary for ${formatYearMonthLabel(grid.billing_month)}`}
      >
        <div className="maintenance-summary-tile">
          <span className="detail-tile-label">Collection Rate</span>
          <p className="maintenance-summary-value" data-testid="summary-collection-rate">
            {collectionRateLabel}
          </p>
          <p className="maintenance-summary-caption">{formatYearMonthLabel(grid.billing_month)}</p>
        </div>

        <div className="maintenance-summary-tile">
          <span className="detail-tile-label">Collected / Due</span>
          <p className="maintenance-summary-value" data-testid="summary-collected-due">
            {formatPaiseToInr(grid.total_collected_paise)} /{' '}
            {formatPaiseToInr(grid.total_due_paise)}
          </p>
          <p className="maintenance-summary-caption">Clamped monthly collection</p>
        </div>

        <div className="maintenance-summary-tile">
          <span className="detail-tile-label">Month Pending</span>
          <p className="maintenance-summary-value" data-testid="summary-month-pending">
            {formatPaiseToInr(grid.total_pending_dues_paise)}
          </p>
          <p className="maintenance-summary-caption">
            Unpaid for {formatYearMonthLabel(grid.billing_month)}
          </p>
        </div>

        <div className="maintenance-summary-tile">
          <span className="detail-tile-label">Building Arrears</span>
          <p className="maintenance-summary-value" data-testid="summary-cumulative-arrears">
            {formatPaiseToInr(grid.total_cumulative_arrears_paise)}
          </p>
          <p className="maintenance-summary-caption">Cumulative through current month</p>
        </div>
      </section>

      {/* Responsive 20-Flat Table / Stacked Cards */}
      <div
        tabIndex={0}
        role="region"
        aria-labelledby="maintenance-grid-caption"
        className="table-wrapper"
      >
        <table className="maintenance-table" data-testid="maintenance-grid">
          <caption id="maintenance-grid-caption" className="visually-hidden">
            20-Flat maintenance status for {formatYearMonthLabel(grid.billing_month)}
          </caption>
          <thead>
            <tr>
              <th scope="col">Flat</th>
              <th scope="col">Status</th>
              <th scope="col">Due</th>
              <th scope="col">Paid</th>
              <th scope="col">Pending</th>
              <th scope="col">Cumulative Arrears</th>
            </tr>
          </thead>
          <tbody>
            {grid.rows.map((row) => {
              const isOwn = isOwnFlatRow(row, userFlatId);
              const statusMeta = getPaymentStatusMeta(row.status);

              return (
                <tr
                  key={row.flat_id}
                  className={isOwn ? 'maintenance-row maintenance-row--own' : 'maintenance-row'}
                  data-testid={`flat-row-${row.flat_number}`}
                >
                  <th scope="row" className="maintenance-flat-cell">
                    <div className="maintenance-flat-header">
                      <span className="maintenance-flat-number">Flat {row.flat_number}</span>
                      {isOwn ? (
                        <span
                          className="own-flat-badge"
                          data-testid={`your-flat-badge-${row.flat_number}`}
                        >
                          Your Flat
                        </span>
                      ) : null}
                    </div>
                    <span className="maintenance-resident-name">{row.resident_name_snapshot}</span>
                  </th>

                  <td data-label="Status">
                    <div className="maintenance-badges-row">
                      <span
                        className={`status-badge ${statusMeta.toneClass}`}
                        data-testid={`flat-status-${row.flat_number}`}
                      >
                        <span aria-hidden="true">{statusMeta.symbol}</span>
                        <span>{statusMeta.label}</span>
                      </span>

                      {row.is_vacant ? (
                        <span
                          className="occupancy-tag-vacant"
                          data-testid={`flat-vacant-${row.flat_number}`}
                        >
                          Vacant
                        </span>
                      ) : null}
                    </div>
                  </td>

                  <td data-label="Due" className="tabular-amount">
                    {formatPaiseToInr(row.due_paise)}
                  </td>

                  <td data-label="Paid" className="tabular-amount">
                    {formatPaiseToInr(row.flat_collected_paise)}
                  </td>

                  <td data-label="Pending" className="tabular-amount">
                    {formatPaiseToInr(row.flat_pending_paise)}
                  </td>

                  <td
                    data-label="Cumulative Arrears"
                    className={`tabular-amount${
                      row.cumulative_arrears_paise > 0 ? ' maintenance-arrears-due' : ''
                    }`}
                    data-testid={`flat-arrears-${row.flat_number}`}
                  >
                    {formatPaiseToInr(row.cumulative_arrears_paise)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
