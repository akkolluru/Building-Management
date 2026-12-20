'use client';

import {
  formatPaiseToInr,
  getCurrentIstMonth,
  getTodayIst,
  paiseToDecimalString,
  type PaymentMode,
  SYSTEM_CATEGORY_SLUGS,
  type TransactionType,
  type TransferDirection,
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
import {
  MaintenanceAllocationEditor,
  type MaintenanceAllocationEditorState,
} from '@/components/maintenance-allocation-editor';
import { type AdminLedgerSettings, parseManualAmountInr } from '@/lib/admin/manual-entry';
import {
  adminEditTransaction,
  buildEditTransactionPayload,
  type EditTransactionDraft,
  type EditTransactionFieldErrors,
  filterSelectableEditCategories,
  getEditClosedMonthWarnings,
  isMaintenanceRefundTransaction,
  MAINTENANCE_REFUND_EDIT_LOCK_MESSAGE,
} from '@/lib/admin/transaction-mutations';
import type {
  LedgerCategoryOption,
  LedgerFlatOption,
  LedgerItemDto,
} from '@/lib/member/ledger';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

interface EditTransactionDialogProps {
  transaction: LedgerItemDto | null;
  settings: AdminLedgerSettings;
  categories: readonly LedgerCategoryOption[];
  flats: readonly LedgerFlatOption[];
  onClose: () => void;
  onUpdated: (transactionId: string) => Promise<void> | void;
  onReloadRequired: () => Promise<void> | void;
}

const EMPTY_ALLOCATION_STATE: MaintenanceAllocationEditorState = {
  allocations: [],
  isValid: false,
  isLoading: false,
  error: null,
  skippedArrearsWarning: [],
};

function createDraftFromTransaction(transaction: LedgerItemDto): EditTransactionDraft {
  return {
    type: transaction.type,
    transfer_direction: transaction.transfer_direction ?? 'cash_to_bank',
    payment_mode: transaction.payment_mode ?? 'cash',
    category_id: transaction.category_id ?? '',
    amount_inr: paiseToDecimalString(transaction.amount_paise),
    description: transaction.description,
    transaction_date: transaction.transaction_date,
    reason: '',
  };
}

export function EditTransactionDialog({
  transaction,
  settings,
  categories,
  flats,
  onClose,
  onUpdated,
  onReloadRequired,
}: EditTransactionDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const amountInputRef = useRef<HTMLInputElement | null>(null);
  const categorySelectRef = useRef<HTMLSelectElement | null>(null);
  const dateInputRef = useRef<HTMLInputElement | null>(null);
  const descriptionInputRef = useRef<HTMLTextAreaElement | null>(null);
  const reasonInputRef = useRef<HTMLTextAreaElement | null>(null);
  const highAmountCheckboxRef = useRef<HTMLInputElement | null>(null);
  const isSubmittingRef = useRef(false);

  const headingId = useId();
  const amountId = useId();
  const amountHintId = useId();
  const amountErrorId = useId();
  const categoryId = useId();
  const categoryErrorId = useId();
  const dateId = useId();
  const dateHintId = useId();
  const dateErrorId = useId();
  const descriptionId = useId();
  const descriptionErrorId = useId();
  const reasonId = useId();
  const reasonErrorId = useId();
  const highAmountCheckboxId = useId();

  const todayIst = getTodayIst();
  const currentIstMonth = getCurrentIstMonth();

  const [draft, setDraft] = useState<EditTransactionDraft>(() => ({
    type: 'debit',
    transfer_direction: 'cash_to_bank',
    payment_mode: 'cash',
    category_id: '',
    amount_inr: '',
    description: '',
    transaction_date: todayIst,
    reason: '',
  }));
  const [selectedFlatId, setSelectedFlatId] = useState<string>('');
  const [allocationState, setAllocationState] =
    useState<MaintenanceAllocationEditorState>(EMPTY_ALLOCATION_STATE);

  const [highAmountConfirmed, setHighAmountConfirmed] = useState(false);
  const [highAmountError, setHighAmountError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<EditTransactionFieldErrors>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [isVersionConflict, setIsVersionConflict] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const initializeFromTransaction = useCallback((tx: LedgerItemDto) => {
    setDraft(createDraftFromTransaction(tx));
    const initialFlatId = tx.allocations[0]?.flat_id ?? '';
    setSelectedFlatId(initialFlatId);
    setAllocationState(EMPTY_ALLOCATION_STATE);
    setHighAmountConfirmed(false);
    setHighAmountError(null);
    setFieldErrors({});
    setSubmitError(null);
    setIsVersionConflict(false);
    setIsSubmitting(false);
    isSubmittingRef.current = false;
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }

    if (transaction) {
      initializeFromTransaction(transaction);
      if (!dialog.open) {
        dialog.showModal();
      }
      amountInputRef.current?.focus();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [initializeFromTransaction, transaction]);

  const isRefundLocked = isMaintenanceRefundTransaction(transaction);

  const selectableCategories = useMemo(() => {
    if (!transaction || draft.type === 'transfer') {
      return [];
    }
    return filterSelectableEditCategories(categories, draft.type, transaction.category_id);
  }, [categories, draft.type, transaction]);

  const selectedCategory = useMemo(
    () => selectableCategories.find((cat) => cat.id === draft.category_id) ?? null,
    [draft.category_id, selectableCategories],
  );

  const isMaintenanceCredit =
    draft.type === 'credit' && selectedCategory?.slug === SYSTEM_CATEGORY_SLUGS.MONTHLY_MAINTENANCE;

  const parsedAmount = useMemo(() => {
    if (draft.amount_inr.trim().length === 0) {
      return null;
    }
    const res = parseManualAmountInr(draft.amount_inr);
    return res.ok ? res.amountPaise : null;
  }, [draft.amount_inr]);

  const isHighAmount = parsedAmount !== null && parsedAmount >= settings.high_amount_warning_paise;

  const closedMonthWarnings = useMemo(() => {
    if (!transaction) {
      return [];
    }
    return getEditClosedMonthWarnings(
      transaction.transaction_date,
      draft.transaction_date,
      currentIstMonth,
    );
  }, [currentIstMonth, draft.transaction_date, transaction]);

  const initialSpokenMonths = useMemo(() => {
    if (!transaction || transaction.allocations.length === 0) {
      return [];
    }
    return transaction.allocations
      .map((alloc) => alloc.billing_month)
      .sort((a, b) => a.localeCompare(b));
  }, [transaction]);

  function handleTypeChange(nextType: TransactionType) {
    if (!transaction) {
      return;
    }
    setSubmitError(null);
    setFieldErrors((prev) => ({ ...prev, category_id: undefined, allocations: undefined }));

    if (nextType === 'transfer') {
      setDraft((prev) => ({
        ...prev,
        type: nextType,
        category_id: '',
      }));
      setSelectedFlatId('');
      setAllocationState(EMPTY_ALLOCATION_STATE);
      return;
    }

    const nextCategories = filterSelectableEditCategories(
      categories,
      nextType,
      transaction.category_id,
    );
    const keepCurrent =
      transaction.category_id !== null &&
      nextCategories.some((cat) => cat.id === transaction.category_id);
    const nextCategoryId = keepCurrent
      ? transaction.category_id!
      : (nextCategories[0]?.id ?? '');

    setDraft((prev) => ({
      ...prev,
      type: nextType,
      category_id: nextCategoryId,
    }));

    if (nextType !== 'credit') {
      setSelectedFlatId('');
      setAllocationState(EMPTY_ALLOCATION_STATE);
    }
  }

  function handleCategoryChange(nextCategoryId: string) {
    setDraft((prev) => ({ ...prev, category_id: nextCategoryId }));
    setFieldErrors((prev) => ({ ...prev, category_id: undefined, allocations: undefined }));
    setSubmitError(null);

    const cat = selectableCategories.find((item) => item.id === nextCategoryId);
    if (cat?.slug !== SYSTEM_CATEGORY_SLUGS.MONTHLY_MAINTENANCE) {
      setSelectedFlatId('');
      setAllocationState(EMPTY_ALLOCATION_STATE);
    } else if (transaction && transaction.allocations.length > 0 && !selectedFlatId) {
      setSelectedFlatId(transaction.allocations[0]?.flat_id ?? '');
    }
  }

  function handleAmountChange(nextAmount: string) {
    setDraft((prev) => ({ ...prev, amount_inr: nextAmount }));
    setHighAmountConfirmed(false);
    setHighAmountError(null);
    setSubmitError(null);
    if (fieldErrors.amount_inr) {
      setFieldErrors((prev) => ({ ...prev, amount_inr: undefined }));
    }
  }

  function handleAmountBlur() {
    if (draft.amount_inr.trim().length === 0) {
      return;
    }
    const check = parseManualAmountInr(draft.amount_inr);
    if (!check.ok) {
      setFieldErrors((prev) => ({ ...prev, amount_inr: check.error }));
    } else if (fieldErrors.amount_inr) {
      setFieldErrors((prev) => ({ ...prev, amount_inr: undefined }));
    }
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

  async function handleReloadAndClose() {
    const dialog = dialogRef.current;
    if (dialog?.open) {
      dialog.close();
    }
    await onReloadRequired();
  }

  function focusField(field: keyof EditTransactionFieldErrors) {
    if (field === 'amount_inr') {
      amountInputRef.current?.focus();
    } else if (field === 'category_id') {
      categorySelectRef.current?.focus();
    } else if (field === 'transaction_date') {
      dateInputRef.current?.focus();
    } else if (field === 'description') {
      descriptionInputRef.current?.focus();
    } else if (field === 'reason') {
      reasonInputRef.current?.focus();
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!transaction || isSubmittingRef.current || isRefundLocked) {
      return;
    }

    setSubmitError(null);
    setIsVersionConflict(false);
    setHighAmountError(null);

    const payloadCheck = buildEditTransactionPayload({
      transaction,
      draft,
      categories,
      settings,
      todayIst: getTodayIst(),
      allocations: isMaintenanceCredit ? allocationState.allocations : [],
      allocationError: isMaintenanceCredit ? allocationState.error : null,
      isLoadingAllocations: isMaintenanceCredit ? allocationState.isLoading : false,
    });

    if (!payloadCheck.ok) {
      setFieldErrors(payloadCheck.fieldErrors);
      if (payloadCheck.fieldErrors.form) {
        setSubmitError(payloadCheck.fieldErrors.form);
      }
      focusField(payloadCheck.firstErrorField);
      return;
    }

    if (payloadCheck.isHighAmount && !highAmountConfirmed) {
      setHighAmountError(
        `Please confirm this high-amount edit (${formatPaiseToInr(payloadCheck.amountPaise)}) before saving.`,
      );
      highAmountCheckboxRef.current?.focus();
      return;
    }

    setFieldErrors({});
    isSubmittingRef.current = true;
    setIsSubmitting(true);

    try {
      const supabase = getBrowserSupabaseClient();
      const result = await adminEditTransaction(supabase, {
        transactionId: transaction.id,
        fields: payloadCheck.fields,
        allocations: payloadCheck.allocations,
        reason: payloadCheck.reason,
        expectedVersion: transaction.version,
      });

      if (!result.ok) {
        setIsVersionConflict(result.isVersionConflict);
        setSubmitError(result.message);
        return;
      }

      const updatedId = transaction.id;
      const dialog = dialogRef.current;
      if (dialog?.open) {
        dialog.close();
      }
      await onUpdated(updatedId);
    } catch {
      setSubmitError('Network error while saving changes. Please try again.');
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  }

  const isAllocationBlocked =
    isMaintenanceCredit && (allocationState.isLoading || allocationState.error !== null);

  return (
    <dialog
      ref={dialogRef}
      className="admin-dialog admin-dialog--wide"
      aria-labelledby={headingId}
      {...({ closedby: 'closerequest' } as Record<string, string>)}
      onClose={() => {
        if (dialogRef.current) {
          dialogRef.current.returnValue = '';
        }
        onClose();
      }}
      data-testid="edit-transaction-dialog"
    >
      <div className="admin-dialog-panel">
        <header className="admin-dialog-header">
          <div>
            <p className="eyebrow">Audited Mutation · v{transaction?.version ?? 1}</p>
            <h1 id={headingId} className="admin-dialog-title">
              Edit Transaction
            </h1>
          </div>
          <p className="lead">
            Updates this transaction in place and records a full before/after snapshot in the
            immutable audit log.
          </p>
        </header>

        {isRefundLocked ? (
          <div className="alert alert-error" role="alert" data-testid="edit-refund-locked-alert">
            {MAINTENANCE_REFUND_EDIT_LOCK_MESSAGE}
          </div>
        ) : null}

        {submitError ? (
          <div
            className="alert alert-error"
            role="alert"
            data-testid={
              isVersionConflict ? 'edit-transaction-conflict-error' : 'edit-transaction-error'
            }
          >
            <p>{submitError}</p>
            {isVersionConflict ? (
              <div className="actions-row">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void handleReloadAndClose()}
                  data-testid="edit-transaction-reload-button"
                >
                  Reload latest
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        <form
          className="form-stack"
          onSubmit={(event) => void handleSubmit(event)}
          noValidate
          data-testid="edit-transaction-form"
        >
          {/* 1. Transaction Type */}
          <fieldset className="radio-group-fieldset" disabled={isSubmitting || isRefundLocked}>
            <legend className="field-label">
              Transaction Type <span aria-hidden="true">*</span>
            </legend>
            <div className="radio-pill-row">
              {(['credit', 'debit', 'transfer'] as const).map((txType) => (
                <label
                  key={txType}
                  className={`radio-pill${draft.type === txType ? ' radio-pill--selected' : ''}`}
                >
                  <input
                    type="radio"
                    name="edit_transaction_type"
                    value={txType}
                    checked={draft.type === txType}
                    onChange={() => handleTypeChange(txType)}
                    data-testid={`edit-type-${txType}`}
                  />
                  <span>
                    {txType === 'credit'
                      ? 'Credit (Income)'
                      : txType === 'debit'
                        ? 'Debit (Expense)'
                        : 'Transfer (Cash ↔ Bank)'}
                  </span>
                </label>
              ))}
            </div>
          </fieldset>

          {/* 2. Transfer Direction OR Payment Mode + Category */}
          {draft.type === 'transfer' ? (
            <fieldset
              className="radio-group-fieldset"
              disabled={isSubmitting || isRefundLocked}
              data-testid="edit-transfer-direction-group"
            >
              <legend className="field-label">
                Transfer Direction <span aria-hidden="true">*</span>
              </legend>
              <div className="radio-pill-row">
                {(
                  [
                    { value: 'cash_to_bank', label: 'Cash → Bank (Deposit)' },
                    { value: 'bank_to_cash', label: 'Bank → Cash (Withdrawal)' },
                  ] as const
                ).map((opt) => (
                  <label
                    key={opt.value}
                    className={`radio-pill${
                      draft.transfer_direction === opt.value ? ' radio-pill--selected' : ''
                    }`}
                  >
                    <input
                      type="radio"
                      name="edit_transfer_direction"
                      value={opt.value}
                      checked={draft.transfer_direction === opt.value}
                      onChange={() =>
                        setDraft((prev) => ({
                          ...prev,
                          transfer_direction: opt.value as TransferDirection,
                        }))
                      }
                      data-testid={`edit-transfer-${opt.value}`}
                    />
                    <span>{opt.label}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          ) : (
            <div className="manual-entry-two-col">
              <fieldset
                className="radio-group-fieldset"
                disabled={isSubmitting || isRefundLocked}
                data-testid="edit-payment-mode-group"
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
                        draft.payment_mode === mode.value ? ' radio-pill--selected' : ''
                      }`}
                    >
                      <input
                        type="radio"
                        name="edit_payment_mode"
                        value={mode.value}
                        checked={draft.payment_mode === mode.value}
                        onChange={() =>
                          setDraft((prev) => ({
                            ...prev,
                            payment_mode: mode.value as PaymentMode,
                          }))
                        }
                        data-testid={`edit-mode-${mode.value}`}
                      />
                      <span>{mode.label}</span>
                    </label>
                  ))}
                </div>
              </fieldset>

              <div className="field">
                <label htmlFor={categoryId} className="field-label">
                  Category <span aria-hidden="true">*</span>
                </label>
                <select
                  ref={categorySelectRef}
                  id={categoryId}
                  name="edit_category_id"
                  className="field-input"
                  value={draft.category_id}
                  onChange={(event) => handleCategoryChange(event.target.value)}
                  disabled={isSubmitting || isRefundLocked}
                  required
                  aria-invalid={fieldErrors.category_id ? 'true' : 'false'}
                  aria-describedby={fieldErrors.category_id ? categoryErrorId : undefined}
                  data-testid="edit-category-select"
                >
                  <option value="">Select category...</option>
                  {selectableCategories.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.name}
                      {cat.is_active ? '' : ' (Retired)'}
                    </option>
                  ))}
                </select>
                {selectedCategory && !selectedCategory.is_active ? (
                  <p className="field-hint" data-testid="edit-retired-category-hint">
                    <span className="role-badge role-badge--pending">Retired</span> This category is
                    retired. You may retain it on this entry or switch to an active category.
                  </p>
                ) : null}
                {fieldErrors.category_id ? (
                  <p
                    id={categoryErrorId}
                    className="field-error"
                    data-testid="edit-category-error"
                  >
                    {fieldErrors.category_id}
                  </p>
                ) : null}
              </div>
            </div>
          )}

          {/* 3. Amount & Transaction Date */}
          <div className="manual-entry-two-col">
            <div className="field">
              <label htmlFor={amountId} className="field-label">
                Amount (₹) <span aria-hidden="true">*</span>
              </label>
              <span id={amountHintId} className="field-hint">
                Up to 2 decimal places (e.g. 2500 or 1250.50). Max ₹1,00,00,000.
              </span>
              <input
                ref={amountInputRef}
                id={amountId}
                name="edit_amount_inr"
                type="text"
                inputMode="decimal"
                autoComplete="off"
                spellCheck={false}
                className="field-input tabular-amount"
                placeholder="e.g. 2000"
                value={draft.amount_inr}
                onChange={(event) => handleAmountChange(event.target.value)}
                onBlur={handleAmountBlur}
                disabled={isSubmitting || isRefundLocked}
                required
                aria-invalid={fieldErrors.amount_inr ? 'true' : 'false'}
                aria-describedby={
                  fieldErrors.amount_inr ? `${amountHintId} ${amountErrorId}` : amountHintId
                }
                data-testid="edit-amount-input"
              />
              {fieldErrors.amount_inr ? (
                <p id={amountErrorId} className="field-error" data-testid="edit-amount-error">
                  {fieldErrors.amount_inr}
                </p>
              ) : null}
            </div>

            <div className="field">
              <label htmlFor={dateId} className="field-label">
                Transaction Date (IST) <span aria-hidden="true">*</span>
              </label>
              <span id={dateHintId} className="field-hint">
                Allowed: {settings.opening_balance_date} to {todayIst}
              </span>
              <input
                ref={dateInputRef}
                id={dateId}
                name="edit_transaction_date"
                type="date"
                className="field-input"
                min={settings.opening_balance_date}
                max={todayIst}
                value={draft.transaction_date}
                onChange={(event) => {
                  setDraft((prev) => ({ ...prev, transaction_date: event.target.value }));
                  if (fieldErrors.transaction_date) {
                    setFieldErrors((prev) => ({ ...prev, transaction_date: undefined }));
                  }
                }}
                disabled={isSubmitting || isRefundLocked}
                required
                aria-invalid={fieldErrors.transaction_date ? 'true' : 'false'}
                aria-describedby={
                  fieldErrors.transaction_date ? `${dateHintId} ${dateErrorId}` : dateHintId
                }
                data-testid="edit-date-input"
              />
              {fieldErrors.transaction_date ? (
                <p id={dateErrorId} className="field-error" data-testid="edit-date-error">
                  {fieldErrors.transaction_date}
                </p>
              ) : null}
            </div>
          </div>

          {/* Prominent Closed-Month Warning(s) for Original or New Date */}
          {closedMonthWarnings.length > 0 ? (
            <div
              className="alert alert-warning"
              role="status"
              data-testid="edit-closed-month-warning"
            >
              <strong>Closed-Month Warning:</strong>{' '}
              {closedMonthWarnings.map((warning) => warning.message).join(' ')}
            </div>
          ) : null}

          {/* 4. Maintenance Allocation Editor (credits back this transaction's own existing allocations) */}
          {isMaintenanceCredit && transaction ? (
            <>
              <MaintenanceAllocationEditor
                key={`${transaction.id}:${transaction.version}`}
                flats={flats}
                selectedFlatId={selectedFlatId}
                amountPaise={parsedAmount}
                currentIstMonth={currentIstMonth}
                initialSpokenMonths={initialSpokenMonths}
                creditBackAllocations={transaction.allocations}
                disabled={isSubmitting || isRefundLocked}
                onFlatChange={(nextFlatId) => {
                  setSelectedFlatId(nextFlatId);
                  setFieldErrors((prev) => ({ ...prev, allocations: undefined }));
                }}
                onAllocationsChange={setAllocationState}
              />
              {fieldErrors.allocations && !allocationState.error ? (
                <p className="field-error" role="alert" data-testid="edit-allocations-error">
                  {fieldErrors.allocations}
                </p>
              ) : null}
            </>
          ) : null}

          {/* 5. Description */}
          <div className="field">
            <label htmlFor={descriptionId} className="field-label">
              Description (Optional)
            </label>
            <textarea
              ref={descriptionInputRef}
              id={descriptionId}
              name="edit_description"
              className="field-input field-textarea"
              rows={2}
              maxLength={500}
              placeholder="e.g. Monthly maintenance collected for Flat 101, or Water tanker bill #42"
              value={draft.description}
              onChange={(event) => {
                setDraft((prev) => ({ ...prev, description: event.target.value }));
                if (fieldErrors.description) {
                  setFieldErrors((prev) => ({ ...prev, description: undefined }));
                }
              }}
              disabled={isSubmitting || isRefundLocked}
              aria-invalid={fieldErrors.description ? 'true' : 'false'}
              aria-describedby={fieldErrors.description ? descriptionErrorId : undefined}
              data-testid="edit-description-input"
            />
            {fieldErrors.description ? (
              <p
                id={descriptionErrorId}
                className="field-error"
                data-testid="edit-description-error"
              >
                {fieldErrors.description}
              </p>
            ) : null}
          </div>

          {/* 6. Mandatory Audit Reason */}
          <div className="field">
            <label htmlFor={reasonId} className="field-label">
              Audit Reason <span aria-hidden="true">*</span>
            </label>
            <textarea
              ref={reasonInputRef}
              id={reasonId}
              name="edit_reason"
              className="field-input field-textarea"
              rows={2}
              maxLength={500}
              required
              placeholder="e.g. Corrected amount from vendor invoice #42 or updated payment mode to UPI."
              value={draft.reason}
              onChange={(event) => {
                setDraft((prev) => ({ ...prev, reason: event.target.value }));
                if (fieldErrors.reason) {
                  setFieldErrors((prev) => ({ ...prev, reason: undefined }));
                }
              }}
              disabled={isSubmitting || isRefundLocked}
              aria-invalid={fieldErrors.reason ? 'true' : 'false'}
              aria-describedby={fieldErrors.reason ? reasonErrorId : undefined}
              data-testid="edit-reason-input"
            />
            {fieldErrors.reason ? (
              <p id={reasonErrorId} className="field-error" data-testid="edit-reason-error">
                {fieldErrors.reason}
              </p>
            ) : null}
          </div>

          {/* 7. High-Amount Confirmation Guardrail */}
          {isHighAmount && parsedAmount !== null ? (
            <div
              className="alert alert-warning manual-high-amount-box"
              role="region"
              aria-label="High amount confirmation"
              data-testid="edit-high-amount-warning"
            >
              <strong>
                High amount ({formatPaiseToInr(parsedAmount)}) — confirm before saving
              </strong>
              <p className="field-hint">
                This edited amount meets or exceeds the society high-amount warning threshold (
                {formatPaiseToInr(settings.high_amount_warning_paise)}).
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
                  disabled={isSubmitting || isRefundLocked}
                  data-testid="edit-high-amount-checkbox"
                />
                <span>
                  I have verified {formatPaiseToInr(parsedAmount)} and confirm saving this edit.
                </span>
              </label>
              {highAmountError ? (
                <p className="field-error" role="alert" data-testid="edit-high-amount-error">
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
              data-testid="edit-transaction-cancel-button"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={isSubmitting || isRefundLocked || isAllocationBlocked}
              data-testid="edit-transaction-submit-button"
            >
              {isSubmitting ? 'Saving...' : 'Save Changes'}
            </button>
          </div>
        </form>
      </div>
    </dialog>
  );
}
