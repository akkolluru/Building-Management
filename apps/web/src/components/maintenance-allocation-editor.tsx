'use client';

import {
  CalculatorError,
  type FlatOpenDueDto,
  formatPaiseToInr,
  MAX_ADVANCE_MONTHS,
  type MaintenanceAllocationInput,
  type SkippedArrearWarning,
  splitMaintenanceAllocations,
} from '@repo/shared';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { parseFlatOpenDues } from '@/lib/admin/manual-entry';
import { creditBackTransactionAllocationsToOpenDues } from '@/lib/admin/transaction-mutations';
import { formatAllocationMonthLabel, type LedgerFlatOption } from '@/lib/member/ledger';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

export interface MaintenanceAllocationEditorState {
  allocations: MaintenanceAllocationInput[];
  isValid: boolean;
  isLoading: boolean;
  error: string | null;
  skippedArrearsWarning: SkippedArrearWarning[];
}

export interface MaintenanceAllocationEditorProps {
  flats: readonly LedgerFlatOption[];
  selectedFlatId: string;
  amountPaise: number | null;
  currentIstMonth: string;
  initialSpokenMonths?: readonly string[];
  /**
   * Optional existing allocations of the transaction currently being edited.
   * Credited back into `get_flat_open_dues` results for `selectedFlatId` so editing
   * does not trigger false over-allocation errors.
   */
  creditBackAllocations?: readonly Pick<
    MaintenanceAllocationInput,
    'flat_id' | 'billing_month' | 'amount_paise'
  >[];
  disabled?: boolean;
  onFlatChange: (flatId: string) => void;
  onAllocationsChange: (state: MaintenanceAllocationEditorState) => void;
}

export function MaintenanceAllocationEditor({
  flats,
  selectedFlatId,
  amountPaise,
  currentIstMonth,
  initialSpokenMonths,
  creditBackAllocations,
  disabled = false,
  onFlatChange,
  onAllocationsChange,
}: MaintenanceAllocationEditorProps) {
  const flatSelectId = useId();
  const flatErrorId = useId();

  const [openDues, setOpenDues] = useState<FlatOpenDueDto[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [spokenMonths, setSpokenMonths] = useState<string[]>(() =>
    initialSpokenMonths ? [...initialSpokenMonths] : [],
  );

  const prevFlatIdRef = useRef<string>(selectedFlatId);
  const onAllocationsChangeRef = useRef(onAllocationsChange);
  onAllocationsChangeRef.current = onAllocationsChange;

  useEffect(() => {
    if (prevFlatIdRef.current !== selectedFlatId) {
      prevFlatIdRef.current = selectedFlatId;
      setSpokenMonths([]);
    }
  }, [selectedFlatId]);

  useEffect(() => {
    if (!selectedFlatId) {
      setOpenDues([]);
      setLoadError(null);
      setIsLoading(false);
      return;
    }

    let cancelled = false;
    setIsLoading(true);
    setLoadError(null);

    const supabase = getBrowserSupabaseClient();
    void (async () => {
      try {
        const { data, error } = await supabase.rpc('get_flat_open_dues', {
          p_flat_id: selectedFlatId,
        });
        if (cancelled) {
          return;
        }
        if (error) {
          throw new Error(error.message);
        }
        const parsed = parseFlatOpenDues(data);
        setOpenDues(parsed);
      } catch (err) {
        if (cancelled) {
          return;
        }
        setOpenDues([]);
        setLoadError(
          err instanceof Error && err.message.trim().length > 0
            ? `Could not load open dues for this flat: ${err.message}`
            : 'Could not load open dues for this flat. Please try again.',
        );
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [selectedFlatId]);

  const effectiveOpenDues = useMemo(
    () =>
      creditBackTransactionAllocationsToOpenDues(
        openDues,
        creditBackAllocations ?? [],
        selectedFlatId,
      ),
    [creditBackAllocations, openDues, selectedFlatId],
  );

  const duesByMonth = useMemo(() => {
    const map = new Map<string, FlatOpenDueDto>();
    for (const due of effectiveOpenDues) {
      map.set(due.billing_month, due);
    }
    return map;
  }, [effectiveOpenDues]);

  const selectableOpenMonths = useMemo(
    () => effectiveOpenDues.filter((due) => !due.is_exempt && due.pending_paise > 0),
    [effectiveOpenDues],
  );

  // Filter any stale spokenMonths that are not in the newly loaded flat's open dues.
  const effectiveSpokenMonths = useMemo(() => {
    if (spokenMonths.length === 0 || effectiveOpenDues.length === 0) {
      return [];
    }
    return spokenMonths.filter((ym) => duesByMonth.has(ym));
  }, [duesByMonth, effectiveOpenDues.length, spokenMonths]);

  const computed = useMemo<MaintenanceAllocationEditorState>(() => {
    if (!selectedFlatId) {
      return {
        allocations: [],
        isValid: false,
        isLoading: false,
        error: null,
        skippedArrearsWarning: [],
      };
    }

    if (isLoading) {
      return {
        allocations: [],
        isValid: false,
        isLoading: true,
        error: null,
        skippedArrearsWarning: [],
      };
    }

    if (loadError) {
      return {
        allocations: [],
        isValid: false,
        isLoading: false,
        error: loadError,
        skippedArrearsWarning: [],
      };
    }

    if (amountPaise === null || amountPaise <= 0) {
      return {
        allocations: [],
        isValid: false,
        isLoading: false,
        error: null,
        skippedArrearsWarning: [],
      };
    }

    try {
      const split = splitMaintenanceAllocations({
        amountPaise,
        spokenMonths: effectiveSpokenMonths,
        openDues: effectiveOpenDues,
        currentIstMonth,
      });

      return {
        allocations: split.allocations,
        isValid: split.allocations.length > 0,
        isLoading: false,
        error: null,
        skippedArrearsWarning: split.skippedArrearsWarning,
      };
    } catch (err) {
      if (err instanceof CalculatorError) {
        if (err.code === 'ALLOCATION_HORIZON_EXCEEDED') {
          return {
            allocations: [],
            isValid: false,
            isLoading: false,
            error: `Amount exceeds remaining open maintenance dues through +${MAX_ADVANCE_MONTHS} months for this flat (or this flat is exempt). Reduce the amount or select another flat.`,
            skippedArrearsWarning: [],
          };
        }
        return {
          allocations: [],
          isValid: false,
          isLoading: false,
          error: err.message,
          skippedArrearsWarning: [],
        };
      }
      return {
        allocations: [],
        isValid: false,
        isLoading: false,
        error: 'Could not compute maintenance allocations for this amount.',
        skippedArrearsWarning: [],
      };
    }
  }, [
    amountPaise,
    currentIstMonth,
    effectiveOpenDues,
    effectiveSpokenMonths,
    isLoading,
    loadError,
    selectedFlatId,
  ]);

  useEffect(() => {
    onAllocationsChangeRef.current(computed);
  }, [computed]);

  function toggleSpokenMonth(billingMonth: string) {
    setSpokenMonths((prev) => {
      if (prev.includes(billingMonth)) {
        return prev.filter((ym) => ym !== billingMonth);
      }
      return [...prev, billingMonth].sort((a, b) => a.localeCompare(b));
    });
  }

  return (
    <section
      className="allocation-editor-box"
      aria-label="Maintenance allocation editor"
      data-testid="maintenance-allocation-editor"
    >
      <div className="allocation-editor-header">
        <div>
          <h2 className="detail-section-heading">Maintenance Allocation</h2>
          <p className="field-hint">
            Automatically allocates oldest unpaid dues first (FIFO), or select specific preferred
            months below.
          </p>
        </div>
      </div>

      <div className="field">
        <label htmlFor={flatSelectId} className="field-label">
          Flat <span aria-hidden="true">*</span>
        </label>
        <select
          id={flatSelectId}
          name="allocation_flat_id"
          className="field-input"
          value={selectedFlatId}
          onChange={(event) => onFlatChange(event.target.value)}
          disabled={disabled}
          required
          aria-invalid={computed.error !== null}
          aria-describedby={computed.error ? flatErrorId : undefined}
          data-testid="allocation-flat-select"
        >
          <option value="">Select a flat...</option>
          {flats.map((flat) => (
            <option key={flat.id} value={flat.id}>
              Flat {flat.flat_number} — {flat.resident_name}
            </option>
          ))}
        </select>
      </div>

      {isLoading ? (
        <p className="field-hint" role="status" data-testid="allocation-loading">
          Loading open maintenance dues...
        </p>
      ) : null}

      {selectedFlatId && !isLoading && !loadError ? (
        <>
          {selectableOpenMonths.length > 0 ? (
            <fieldset className="allocation-months-fieldset" disabled={disabled}>
              <legend className="field-label">
                Preferred Months (Optional — defaults to Auto FIFO)
              </legend>
              <div className="allocation-months-toolbar">
                <span className="field-hint">
                  {effectiveSpokenMonths.length === 0
                    ? 'Mode: Auto FIFO (oldest unpaid first)'
                    : `Mode: ${effectiveSpokenMonths.length} preferred ${
                        effectiveSpokenMonths.length === 1 ? 'month' : 'months'
                      } first, then FIFO`}
                </span>
                {effectiveSpokenMonths.length > 0 ? (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setSpokenMonths([])}
                    disabled={disabled}
                    data-testid="allocation-reset-fifo"
                  >
                    Use Auto FIFO
                  </button>
                ) : null}
              </div>

              <div className="allocation-month-chips">
                {selectableOpenMonths.slice(0, 18).map((due) => {
                  const isChecked = effectiveSpokenMonths.includes(due.billing_month);
                  return (
                    <label
                      key={due.billing_month}
                      className={`allocation-month-chip${
                        isChecked ? ' allocation-month-chip--selected' : ''
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => toggleSpokenMonth(due.billing_month)}
                        disabled={disabled}
                        data-testid={`allocation-month-checkbox-${due.billing_month}`}
                      />
                      <span>
                        {formatAllocationMonthLabel(due.billing_month)}{' '}
                        <small>({formatPaiseToInr(due.pending_paise)} due)</small>
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          ) : (
            <p className="field-hint" data-testid="allocation-no-open-dues">
              No open unpaid dues remain for this flat within the +{MAX_ADVANCE_MONTHS}-month
              horizon.
            </p>
          )}
        </>
      ) : null}

      {computed.error ? (
        <div
          id={flatErrorId}
          className="alert alert-error"
          role="alert"
          data-testid="allocation-blocking-error"
        >
          {computed.error}
        </div>
      ) : null}

      {computed.skippedArrearsWarning.length > 0 ? (
        <div className="alert alert-warning" role="status" data-testid="allocation-arrears-warning">
          <strong>Older unpaid arrears skipped:</strong>{' '}
          {computed.skippedArrearsWarning
            .map(
              (item) =>
                `${formatAllocationMonthLabel(item.billing_month)} (${formatPaiseToInr(item.pending_paise)} pending)`,
            )
            .join(', ')}
          . You may still proceed if the resident requested these specific months.
        </div>
      ) : null}

      {selectedFlatId && !isLoading && !computed.error && amountPaise === null ? (
        <p className="field-hint" data-testid="allocation-enter-amount-hint">
          Enter a valid rupee amount above to preview the monthly allocation split.
        </p>
      ) : null}

      {computed.allocations.length > 0 ? (
        <div className="allocation-preview-wrap">
          <p className="field-label">
            Allocation Preview ({computed.allocations.length}{' '}
            {computed.allocations.length === 1 ? 'month' : 'months'})
          </p>
          <div className="table-wrapper">
            <table
              className="admin-table allocation-preview-table"
              data-testid="allocation-preview-table"
            >
              <thead>
                <tr>
                  <th scope="col">Month</th>
                  <th scope="col">Due</th>
                  <th scope="col">Paid</th>
                  <th scope="col">Pending</th>
                  <th scope="col">Allocated</th>
                </tr>
              </thead>
              <tbody>
                {computed.allocations.map((alloc) => {
                  const due = duesByMonth.get(alloc.billing_month);
                  return (
                    <tr
                      key={alloc.billing_month}
                      data-testid={`allocation-preview-row-${alloc.billing_month}`}
                    >
                      <th scope="row">{formatAllocationMonthLabel(alloc.billing_month)}</th>
                      <td className="tabular-amount">
                        {due ? formatPaiseToInr(due.due_paise) : '—'}
                      </td>
                      <td className="tabular-amount">
                        {due ? formatPaiseToInr(Math.max(0, due.net_paid_paise)) : '—'}
                      </td>
                      <td className="tabular-amount">
                        {due ? formatPaiseToInr(due.pending_paise) : '—'}
                      </td>
                      <td className="tabular-amount">
                        <strong>{formatPaiseToInr(alloc.amount_paise)}</strong>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
    </section>
  );
}
