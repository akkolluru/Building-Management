'use client';

import {
  formatPaiseToInr,
  getCurrentIstMonth,
  getTodayIst,
  type PaymentMode,
  paiseToDecimalString,
} from '@repo/shared';
import {
  type FormEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { getClosedMonthWarning } from '@/lib/admin/manual-entry';
import {
  buildReversingAllocations,
  fetchFlatRefundableMonths,
  MAX_REFUND_DESCRIPTION_LENGTH,
  MAX_REFUND_REASON_LENGTH,
  type MaintenanceRefundFieldErrors,
  type RefundableMonth,
  submitMaintenanceRefund,
  validateMaintenanceRefundForm,
} from '@/lib/admin/refunds';
import { formatAllocationMonthLabel, type LedgerFlatOption } from '@/lib/member/ledger';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

export interface MaintenanceRefundSuccessPayload {
  transactionId: string;
  isDuplicate: boolean;
  totalRefundPaise: number;
  flatNumber: string;
}

export interface MaintenanceRefundDialogProps {
  open: boolean;
  onClose: () => void;
  flats: readonly LedgerFlatOption[];
  initialFlatId?: string | undefined;
  openingBalanceDate: string;
  highAmountWarningPaise: number;
  onSuccess: (result: MaintenanceRefundSuccessPayload) => Promise<void> | void;
}

function buildDefaultDescription(
  flats: readonly LedgerFlatOption[],
  flatId: string,
): string {
  const flat = flats.find((item) => item.id === flatId);
  return flat ? `Maintenance refund for Flat ${flat.flat_number}` : '';
}

export function MaintenanceRefundDialog({
  open,
  onClose,
  flats,
  initialFlatId,
  openingBalanceDate,
  highAmountWarningPaise,
  onSuccess,
}: MaintenanceRefundDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const flatSelectRef = useRef<HTMLSelectElement | null>(null);
  const dateInputRef = useRef<HTMLInputElement | null>(null);
  const descriptionInputRef = useRef<HTMLInputElement | null>(null);
  const reasonInputRef = useRef<HTMLTextAreaElement | null>(null);
  const highAmountCheckboxRef = useRef<HTMLInputElement | null>(null);
  const isSubmittingRef = useRef(false);
  const hasCustomDescriptionRef = useRef(false);

  const idPrefix = useId();
  const headingId = `${idPrefix}-heading`;
  const flatSelectId = `${idPrefix}-flat`;
  const flatErrorId = `${idPrefix}-flat-error`;
  const dateId = `${idPrefix}-date`;
  const dateHintId = `${idPrefix}-date-hint`;
  const dateErrorId = `${idPrefix}-date-error`;
  const descriptionId = `${idPrefix}-description`;
  const descriptionErrorId = `${idPrefix}-description-error`;
  const reasonId = `${idPrefix}-reason`;
  const reasonHintId = `${idPrefix}-reason-hint`;
  const reasonErrorId = `${idPrefix}-reason-error`;
  const highAmountCheckboxId = `${idPrefix}-high-amount`;

  const todayIst = getTodayIst();
  const currentIstMonth = getCurrentIstMonth();

  const [clientRequestId, setClientRequestId] = useState<string>(() =>
    crypto.randomUUID().toLowerCase(),
  );
  const [selectedFlatId, setSelectedFlatId] = useState<string>(initialFlatId ?? '');
  const [refundableMonths, setRefundableMonths] = useState<RefundableMonth[]>([]);
  const [isLoadingMonths, setIsLoadingMonths] = useState(false);
  const [monthsLoadError, setMonthsLoadError] = useState<string | null>(null);
  const [inputByMonth, setInputByMonth] = useState<Record<string, string>>({});

  const [paymentMode, setPaymentMode] = useState<PaymentMode>('upi_bank');
  const [transactionDate, setTransactionDate] = useState<string>(todayIst);
  const [description, setDescription] = useState<string>(() =>
    buildDefaultDescription(flats, initialFlatId ?? ''),
  );
  const [reason, setReason] = useState<string>('');

  const [highAmountConfirmed, setHighAmountConfirmed] = useState(false);
  const [highAmountError, setHighAmountError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<MaintenanceRefundFieldErrors>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const resetSession = useCallback(
    (targetFlatId: string) => {
      const freshToday = getTodayIst();
      setClientRequestId(crypto.randomUUID().toLowerCase());
      setSelectedFlatId(targetFlatId);
      setRefundableMonths([]);
      setIsLoadingMonths(false);
      setMonthsLoadError(null);
      setInputByMonth({});
      setPaymentMode('upi_bank');
      setTransactionDate(freshToday);
      setDescription(buildDefaultDescription(flats, targetFlatId));
      hasCustomDescriptionRef.current = false;
      setReason('');
      setHighAmountConfirmed(false);
      setHighAmountError(null);
      setFieldErrors({});
      setSubmitError(null);
      setIsSubmitting(false);
      isSubmittingRef.current = false;
    },
    [flats],
  );

  // Open / close native <dialog> and reset session state per modal open.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }

    if (open) {
      resetSession(initialFlatId ?? '');
      if (!dialog.open) {
        dialog.showModal();
      }
      if (!initialFlatId) {
        flatSelectRef.current?.focus();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open, initialFlatId, resetSession]);

  // Fetch refundable months whenever the modal is open and selectedFlatId changes.
  useEffect(() => {
    if (!open || !selectedFlatId) {
      setRefundableMonths([]);
      setMonthsLoadError(null);
      setIsLoadingMonths(false);
      return;
    }

    let cancelled = false;
    setIsLoadingMonths(true);
    setMonthsLoadError(null);
    setInputByMonth({});

    const supabase = getBrowserSupabaseClient();
    void (async () => {
      try {
        const months = await fetchFlatRefundableMonths(supabase, selectedFlatId);
        if (cancelled) {
          return;
        }
        setRefundableMonths(months);
      } catch (err) {
        if (cancelled) {
          return;
        }
        setRefundableMonths([]);
        setMonthsLoadError(
          err instanceof Error && err.message.trim().length > 0
            ? `Could not load refundable months: ${err.message}`
            : 'Could not load refundable months for this flat. Please try again.',
        );
      } finally {
        if (!cancelled) {
          setIsLoadingMonths(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [open, selectedFlatId]);

  // Live pure calculation of reversing allocations and exact total refund paise.
  const liveAllocationCheck = useMemo(
    () => buildReversingAllocations(refundableMonths, inputByMonth),
    [refundableMonths, inputByMonth],
  );

  const liveTotalRefundPaise = liveAllocationCheck.totalRefundPaise;
  const isHighAmount = liveTotalRefundPaise >= highAmountWarningPaise && liveTotalRefundPaise > 0;

  const closedMonthWarning = useMemo(
    () => getClosedMonthWarning(transactionDate, currentIstMonth),
    [transactionDate, currentIstMonth],
  );

  const selectedFlat = useMemo(
    () => flats.find((item) => item.id === selectedFlatId) ?? null,
    [flats, selectedFlatId],
  );

  function handleFlatChange(nextFlatId: string) {
    setSelectedFlatId(nextFlatId);
    setInputByMonth({});
    setHighAmountConfirmed(false);
    setHighAmountError(null);
    setSubmitError(null);
    setFieldErrors((prev) => ({
      ...prev,
      flatId: undefined,
      allocations: undefined,
      monthErrors: undefined,
    }));

    if (!hasCustomDescriptionRef.current) {
      setDescription(buildDefaultDescription(flats, nextFlatId));
    }
  }

  function handleMonthInputChange(billingMonth: string, nextValue: string) {
    setInputByMonth((prev) => ({ ...prev, [billingMonth]: nextValue }));
    setHighAmountConfirmed(false);
    setHighAmountError(null);
    setSubmitError(null);
    if (fieldErrors.allocations || fieldErrors.monthErrors?.[billingMonth]) {
      setFieldErrors((prev) => {
        const nextMonthErrors = { ...(prev.monthErrors ?? {}) };
        delete nextMonthErrors[billingMonth];
        return {
          ...prev,
          allocations: undefined,
          monthErrors: Object.keys(nextMonthErrors).length > 0 ? nextMonthErrors : undefined,
        };
      });
    }
  }

  function handleSetFullMonth(month: RefundableMonth) {
    handleMonthInputChange(month.billing_month, paiseToDecimalString(month.net_paid_paise));
  }

  function handleClearMonth(billingMonth: string) {
    handleMonthInputChange(billingMonth, '');
  }

  function handleRequestClose() {
    if (isSubmittingRef.current) {
      return;
    }
    const dialog = dialogRef.current;
    if (dialog?.open) {
      dialog.close();
    } else {
      onClose();
    }
  }

  function focusInvalidField(
    field: keyof Omit<MaintenanceRefundFieldErrors, 'monthErrors'>,
  ) {
    switch (field) {
      case 'flatId':
        flatSelectRef.current?.focus();
        break;
      case 'transactionDate':
        dateInputRef.current?.focus();
        break;
      case 'description':
        descriptionInputRef.current?.focus();
        break;
      case 'reason':
        reasonInputRef.current?.focus();
        break;
      case 'allocations':
        break;
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isSubmittingRef.current || isLoadingMonths) {
      return;
    }

    setSubmitError(null);
    setHighAmountError(null);

    const validation = validateMaintenanceRefundForm({
      clientRequestId,
      draft: {
        flatId: selectedFlatId,
        paymentMode,
        transactionDate,
        description,
        reason,
        inputByMonth,
      },
      refundableMonths,
      openingBalanceDate,
      todayIst: getTodayIst(),
      highAmountWarningPaise,
    });

    if (!validation.ok) {
      setFieldErrors(validation.fieldErrors);
      setSubmitError(validation.summaryError);
      focusInvalidField(validation.firstErrorField);
      return;
    }

    if (validation.isHighAmount && !highAmountConfirmed) {
      setHighAmountError(
        `Please confirm this high-amount refund (${formatPaiseToInr(validation.totalRefundPaise)}) before recording.`,
      );
      highAmountCheckboxRef.current?.focus();
      return;
    }

    setFieldErrors({});
    isSubmittingRef.current = true;
    setIsSubmitting(true);

    try {
      const supabase = getBrowserSupabaseClient();
      const result = await submitMaintenanceRefund(supabase, validation.payload);

      const resolvedFlatNumber = selectedFlat?.flat_number ?? '';
      const resolvedTotalPaise = validation.totalRefundPaise;

      const dialog = dialogRef.current;
      if (dialog?.open) {
        dialog.close();
      }
      await onSuccess({
        transactionId: result.transactionId,
        isDuplicate: result.isDuplicate,
        totalRefundPaise: resolvedTotalPaise,
        flatNumber: resolvedFlatNumber,
      });
    } catch (err) {
      setSubmitError(
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : 'Network error while recording the maintenance refund. You can safely retry without duplicating.',
      );
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  }

  const liveMonthErrors = !liveAllocationCheck.ok ? liveAllocationCheck.monthErrors : {};

  return (
    <dialog
      ref={dialogRef}
      className="admin-dialog admin-dialog--wide"
      aria-labelledby={headingId}
      {...({ closedby: 'closerequest' } as Record<string, string>)}
      onCancel={(event) => {
        if (isSubmittingRef.current) {
          event.preventDefault();
        }
      }}
      onClose={() => {
        if (dialogRef.current) {
          dialogRef.current.returnValue = '';
        }
        onClose();
      }}
      data-testid="maintenance-refund-dialog"
    >
      <div className="admin-dialog-panel">
        <header className="admin-dialog-header">
          <div>
            <p className="eyebrow">Maintenance Refund</p>
            <h1 id={headingId} className="admin-dialog-title">
              Issue Maintenance Refund
            </h1>
          </div>
          <p className="lead">
            Record a maintenance refund debit with reversing per-month allocations and a mandatory
            audit reason. Each month is strictly capped at its net paid amount.
          </p>
        </header>

        {submitError ? (
          <div className="alert alert-error" role="alert" data-testid="refund-submit-error">
            {submitError}
          </div>
        ) : null}

        <form
          className="form-stack"
          onSubmit={(event) => void handleSubmit(event)}
          noValidate
          data-testid="maintenance-refund-form"
        >
          {/* 1. Flat Selector */}
          <div className="field">
            <label htmlFor={flatSelectId} className="field-label">
              Flat <span aria-hidden="true">*</span>
            </label>
            <select
              ref={flatSelectRef}
              id={flatSelectId}
              name="flat_id"
              className="field-input"
              value={selectedFlatId}
              onChange={(event) => handleFlatChange(event.target.value)}
              disabled={isSubmitting}
              required
              aria-invalid={fieldErrors.flatId ? 'true' : 'false'}
              aria-describedby={fieldErrors.flatId ? flatErrorId : undefined}
              data-testid="refund-flat-select"
            >
              <option value="">Select a flat...</option>
              {flats.map((flat) => (
                <option key={flat.id} value={flat.id}>
                  Flat {flat.flat_number} — {flat.resident_name}
                </option>
              ))}
            </select>
            {fieldErrors.flatId ? (
              <p id={flatErrorId} className="field-error" data-testid="refund-flat-error">
                {fieldErrors.flatId}
              </p>
            ) : null}
          </div>

          {/* 2. Refundable Months & Per-Month Inputs */}
          <section
            className="allocation-editor-box"
            aria-label="Refundable months"
            data-testid="refund-months-section"
          >
            <div className="allocation-editor-header">
              <div>
                <h2 className="detail-section-heading">Refundable Months</h2>
                <p className="field-hint">
                  Enter the refund amount (₹) for one or more paid months, or click{' '}
                  <strong>Full</strong> to refund a month&apos;s entire net paid amount.
                </p>
              </div>
              <div className="refund-total-badge" data-testid="refund-live-total">
                <span className="detail-tile-label">Total Refund Debit</span>
                <strong className="tabular-amount">
                  {formatPaiseToInr(liveTotalRefundPaise)}
                </strong>
              </div>
            </div>

            {!selectedFlatId ? (
              <p className="field-hint" data-testid="refund-select-flat-hint">
                Select a flat above to load its paid maintenance months.
              </p>
            ) : isLoadingMonths ? (
              <p className="field-hint" role="status" data-testid="refund-months-loading">
                Loading refundable months...
              </p>
            ) : monthsLoadError ? (
              <div className="alert alert-error" role="alert" data-testid="refund-months-error">
                {monthsLoadError}
              </div>
            ) : refundableMonths.length === 0 ? (
              <p className="field-hint" data-testid="refund-no-paid-months">
                This flat has no paid maintenance months eligible for a refund.
              </p>
            ) : (
              <div className="table-wrapper">
                <table
                  className="admin-table allocation-preview-table"
                  data-testid="refund-months-table"
                >
                  <thead>
                    <tr>
                      <th scope="col">Month</th>
                      <th scope="col">Due</th>
                      <th scope="col">Net Paid</th>
                      <th scope="col">Refund Amount (₹)</th>
                      <th scope="col">Quick Fill</th>
                    </tr>
                  </thead>
                  <tbody>
                    {refundableMonths.map((month) => {
                      const monthInputId = `${idPrefix}-refund-${month.billing_month}`;
                      const monthErrId = `${idPrefix}-refund-${month.billing_month}-err`;
                      const rawValue = inputByMonth[month.billing_month] ?? '';
                      const inlineErr =
                        liveMonthErrors[month.billing_month] ??
                        fieldErrors.monthErrors?.[month.billing_month];

                      return (
                        <tr
                          key={month.billing_month}
                          data-testid={`refund-month-row-${month.billing_month}`}
                        >
                          <th scope="row">
                            {formatAllocationMonthLabel(month.billing_month)}
                          </th>
                          <td className="tabular-amount">
                            {formatPaiseToInr(month.due_paise)}
                          </td>
                          <td
                            className="tabular-amount"
                            data-testid={`refund-month-paid-${month.billing_month}`}
                          >
                            <strong>{formatPaiseToInr(month.net_paid_paise)}</strong>
                          </td>
                          <td>
                            <label htmlFor={monthInputId} className="visually-hidden">
                              Refund amount for {formatAllocationMonthLabel(month.billing_month)} in
                              rupees
                            </label>
                            <input
                              id={monthInputId}
                              type="text"
                              inputMode="decimal"
                              autoComplete="off"
                              spellCheck={false}
                              className="field-input tabular-amount"
                              placeholder="0"
                              value={rawValue}
                              onChange={(event) =>
                                handleMonthInputChange(month.billing_month, event.target.value)
                              }
                              disabled={isSubmitting}
                              aria-invalid={inlineErr ? 'true' : 'false'}
                              aria-describedby={inlineErr ? monthErrId : undefined}
                              data-testid={`refund-month-input-${month.billing_month}`}
                            />
                            {inlineErr ? (
                              <p
                                id={monthErrId}
                                className="field-error"
                                data-testid={`refund-month-error-${month.billing_month}`}
                              >
                                {inlineErr}
                              </p>
                            ) : null}
                          </td>
                          <td>
                            <div className="table-actions">
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => handleSetFullMonth(month)}
                                disabled={isSubmitting}
                                data-testid={`refund-month-full-${month.billing_month}`}
                              >
                                Full
                              </button>
                              {rawValue.trim().length > 0 ? (
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={() => handleClearMonth(month.billing_month)}
                                  disabled={isSubmitting}
                                  data-testid={`refund-month-clear-${month.billing_month}`}
                                >
                                  Clear
                                </button>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {fieldErrors.allocations && !fieldErrors.monthErrors ? (
              <p className="field-error" role="alert" data-testid="refund-allocations-error">
                {fieldErrors.allocations}
              </p>
            ) : null}
          </section>

          {/* 3. Payment Mode & Refund Date */}
          <div className="manual-entry-two-col">
            <fieldset
              className="radio-group-fieldset"
              disabled={isSubmitting}
              data-testid="refund-payment-mode-group"
            >
              <legend className="field-label">
                Payment Mode <span aria-hidden="true">*</span>
              </legend>
              <div className="radio-pill-row">
                {(
                  [
                    { value: 'cash', label: 'Cash' },
                    { value: 'upi_bank', label: 'UPI / Bank' },
                  ] as const
                ).map((mode) => (
                  <label
                    key={mode.value}
                    className={`radio-pill${
                      paymentMode === mode.value ? ' radio-pill--selected' : ''
                    }`}
                  >
                    <input
                      type="radio"
                      name="refund_payment_mode"
                      value={mode.value}
                      checked={paymentMode === mode.value}
                      onChange={() => setPaymentMode(mode.value)}
                      data-testid={`refund-mode-${mode.value}`}
                    />
                    <span>{mode.label}</span>
                  </label>
                ))}
              </div>
            </fieldset>

            <div className="field">
              <label htmlFor={dateId} className="field-label">
                Refund Date (IST) <span aria-hidden="true">*</span>
              </label>
              <span id={dateHintId} className="field-hint">
                Allowed: {openingBalanceDate} to {todayIst}
              </span>
              <input
                ref={dateInputRef}
                id={dateId}
                name="transaction_date"
                type="date"
                className="field-input"
                min={openingBalanceDate}
                max={todayIst}
                value={transactionDate}
                onChange={(event) => {
                  setTransactionDate(event.target.value);
                  if (fieldErrors.transactionDate) {
                    setFieldErrors((prev) => ({ ...prev, transactionDate: undefined }));
                  }
                }}
                disabled={isSubmitting}
                required
                aria-invalid={fieldErrors.transactionDate ? 'true' : 'false'}
                aria-describedby={
                  fieldErrors.transactionDate ? `${dateHintId} ${dateErrorId}` : dateHintId
                }
                data-testid="refund-date-input"
              />
              {fieldErrors.transactionDate ? (
                <p id={dateErrorId} className="field-error" data-testid="refund-date-error">
                  {fieldErrors.transactionDate}
                </p>
              ) : null}
            </div>
          </div>

          {/* Closed-Month Backdate Warning */}
          {closedMonthWarning ? (
            <div
              className="alert alert-warning"
              role="status"
              data-testid="refund-closed-month-warning"
            >
              <strong>Closed-Month Backdate Warning:</strong> {closedMonthWarning.message}
            </div>
          ) : null}

          {/* 4. Description */}
          <div className="field">
            <label htmlFor={descriptionId} className="field-label">
              Description <span aria-hidden="true">*</span>
            </label>
            <input
              ref={descriptionInputRef}
              id={descriptionId}
              name="description"
              type="text"
              className="field-input"
              maxLength={MAX_REFUND_DESCRIPTION_LENGTH}
              placeholder="e.g. Maintenance refund for Flat 101"
              value={description}
              onChange={(event) => {
                hasCustomDescriptionRef.current = true;
                setDescription(event.target.value);
                if (fieldErrors.description) {
                  setFieldErrors((prev) => ({ ...prev, description: undefined }));
                }
              }}
              disabled={isSubmitting}
              required
              aria-invalid={fieldErrors.description ? 'true' : 'false'}
              aria-describedby={fieldErrors.description ? descriptionErrorId : undefined}
              data-testid="refund-description-input"
            />
            {fieldErrors.description ? (
              <p
                id={descriptionErrorId}
                className="field-error"
                data-testid="refund-description-error"
              >
                {fieldErrors.description}
              </p>
            ) : null}
          </div>

          {/* 5. Mandatory Audit Reason */}
          <div className="field">
            <label htmlFor={reasonId} className="field-label">
              Audit Reason <span aria-hidden="true">*</span>
            </label>
            <span id={reasonHintId} className="field-hint">
              Recorded permanently in the society audit log (max {MAX_REFUND_REASON_LENGTH}{' '}
              characters).
            </span>
            <textarea
              ref={reasonInputRef}
              id={reasonId}
              name="reason"
              className="field-input field-textarea"
              rows={2}
              maxLength={MAX_REFUND_REASON_LENGTH}
              placeholder="e.g. Duplicate UPI transfer refunded to resident"
              value={reason}
              onChange={(event) => {
                setReason(event.target.value);
                if (fieldErrors.reason) {
                  setFieldErrors((prev) => ({ ...prev, reason: undefined }));
                }
              }}
              disabled={isSubmitting}
              required
              aria-invalid={fieldErrors.reason ? 'true' : 'false'}
              aria-describedby={
                fieldErrors.reason ? `${reasonHintId} ${reasonErrorId}` : reasonHintId
              }
              data-testid="refund-reason-input"
            />
            {fieldErrors.reason ? (
              <p id={reasonErrorId} className="field-error" data-testid="refund-reason-error">
                {fieldErrors.reason}
              </p>
            ) : null}
          </div>

          {/* 6. High-Amount Confirmation Guardrail */}
          {isHighAmount ? (
            <div
              className="alert alert-warning manual-high-amount-box"
              role="region"
              aria-label="High amount refund confirmation"
              data-testid="refund-high-amount-warning"
            >
              <strong>
                High refund amount ({formatPaiseToInr(liveTotalRefundPaise)}) — confirm before
                recording
              </strong>
              <p className="field-hint">
                This refund meets or exceeds the society high-amount warning threshold (
                {formatPaiseToInr(highAmountWarningPaise)}).
              </p>
              <label htmlFor={highAmountCheckboxId} className="checkbox-field">
                <input
                  ref={highAmountCheckboxRef}
                  id={highAmountCheckboxId}
                  type="checkbox"
                  checked={highAmountConfirmed}
                  onChange={(event) => {
                    setHighAmountConfirmed(event.target.checked);
                    if (event.target.checked) {
                      setHighAmountError(null);
                    }
                  }}
                  disabled={isSubmitting}
                  data-testid="refund-high-amount-checkbox"
                />
                <span>
                  I have verified {formatPaiseToInr(liveTotalRefundPaise)} and confirm recording
                  this maintenance refund.
                </span>
              </label>
              {highAmountError ? (
                <p className="field-error" role="alert" data-testid="refund-high-amount-error">
                  {highAmountError}
                </p>
              ) : null}
            </div>
          ) : null}

          <div className="admin-dialog-footer">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleRequestClose}
              disabled={isSubmitting}
              data-testid="refund-cancel-button"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={isSubmitting || isLoadingMonths}
              data-testid="refund-submit-button"
            >
              {isSubmitting
                ? 'Recording refund...'
                : liveTotalRefundPaise > 0
                  ? `Record Refund (${formatPaiseToInr(liveTotalRefundPaise)})`
                  : 'Record Refund'}
            </button>
          </div>
        </form>
      </div>
    </dialog>
  );
}
