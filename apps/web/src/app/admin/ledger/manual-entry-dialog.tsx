'use client';

import {
  formatPaiseToInr,
  getCurrentIstMonth,
  getTodayIst,
  type PaymentMode,
  SYSTEM_CATEGORY_SLUGS,
  type TransactionType,
  type TransferDirection,
} from '@repo/shared';
import {
  type ChangeEvent,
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
import {
  type AdminLedgerSettings,
  buildCreateTransactionPayload,
  filterSelectableManualCategories,
  getClosedMonthWarning,
  type ManualEntryDraft,
  type ManualEntryFieldErrors,
  parseCreateTransactionError,
  parseManualAmountInr,
} from '@/lib/admin/manual-entry';
import {
  formatBytesLabel,
  uploadReceiptToStorage,
  validateReceiptMimeType,
} from '@/lib/admin/receipt-upload';
import type { LedgerCategoryOption, LedgerFlatOption } from '@/lib/member/ledger';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

interface ManualEntryDialogProps {
  isOpen: boolean;
  currentUserId: string;
  settings: AdminLedgerSettings;
  categories: readonly LedgerCategoryOption[];
  flats: readonly LedgerFlatOption[];
  onClose: () => void;
  onCreated: (result: { transactionId: string; isDuplicate: boolean }) => Promise<void> | void;
}

const EMPTY_ALLOCATION_STATE: MaintenanceAllocationEditorState = {
  allocations: [],
  isValid: false,
  isLoading: false,
  error: null,
  skippedArrearsWarning: [],
};

function createInitialDraft(
  categories: readonly LedgerCategoryOption[],
  todayIst: string,
): ManualEntryDraft {
  const defaultDebitCat = filterSelectableManualCategories(categories, 'debit')[0];
  return {
    type: 'debit',
    transfer_direction: 'cash_to_bank',
    payment_mode: 'cash',
    category_id: defaultDebitCat?.id ?? '',
    amount_inr: '',
    description: '',
    transaction_date: todayIst,
  };
}

export function ManualEntryDialog({
  isOpen,
  currentUserId,
  settings,
  categories,
  flats,
  onClose,
  onCreated,
}: ManualEntryDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const amountInputRef = useRef<HTMLInputElement | null>(null);
  const categorySelectRef = useRef<HTMLSelectElement | null>(null);
  const dateInputRef = useRef<HTMLInputElement | null>(null);
  const descriptionInputRef = useRef<HTMLTextAreaElement | null>(null);
  const highAmountCheckboxRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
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
  const receiptInputId = useId();
  const receiptHintId = useId();
  const highAmountCheckboxId = useId();

  const todayIst = getTodayIst();
  const currentIstMonth = getCurrentIstMonth();

  const [clientRequestId, setClientRequestId] = useState<string>(() =>
    crypto.randomUUID().toLowerCase(),
  );
  const [draft, setDraft] = useState<ManualEntryDraft>(() =>
    createInitialDraft(categories, todayIst),
  );
  const [selectedFlatId, setSelectedFlatId] = useState<string>('');
  const [allocationState, setAllocationState] =
    useState<MaintenanceAllocationEditorState>(EMPTY_ALLOCATION_STATE);

  const [selectedReceiptFile, setSelectedReceiptFile] = useState<File | null>(null);
  const [uploadedReceiptPath, setUploadedReceiptPath] = useState<string | null>(null);
  const [receiptValidationError, setReceiptValidationError] = useState<string | null>(null);

  const [highAmountConfirmed, setHighAmountConfirmed] = useState(false);
  const [highAmountError, setHighAmountError] = useState<string | null>(null);

  const [fieldErrors, setFieldErrors] = useState<ManualEntryFieldErrors>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const resetDraft = useCallback(() => {
    const freshToday = getTodayIst();
    setClientRequestId(crypto.randomUUID().toLowerCase());
    setDraft(createInitialDraft(categories, freshToday));
    setSelectedFlatId('');
    setAllocationState(EMPTY_ALLOCATION_STATE);
    setSelectedReceiptFile(null);
    setUploadedReceiptPath(null);
    setReceiptValidationError(null);
    setHighAmountConfirmed(false);
    setHighAmountError(null);
    setFieldErrors({});
    setSubmitError(null);
    setIsSubmitting(false);
    isSubmittingRef.current = false;
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }, [categories]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }

    if (isOpen) {
      resetDraft();
      if (!dialog.open) {
        dialog.showModal();
      }
      amountInputRef.current?.focus();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [isOpen, resetDraft]);

  const selectableCategories = useMemo(() => {
    if (draft.type === 'transfer') {
      return [];
    }
    return filterSelectableManualCategories(categories, draft.type);
  }, [categories, draft.type]);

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

  const closedMonthWarning = useMemo(
    () => getClosedMonthWarning(draft.transaction_date, currentIstMonth),
    [currentIstMonth, draft.transaction_date],
  );

  function handleTypeChange(nextType: TransactionType) {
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

    const nextCategories = filterSelectableManualCategories(categories, nextType);
    const nextCategoryId = nextCategories[0]?.id ?? '';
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

  function handleReceiptFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0] ?? null;
    setSubmitError(null);
    setUploadedReceiptPath(null);

    if (!file) {
      setSelectedReceiptFile(null);
      setReceiptValidationError(null);
      return;
    }

    const mimeCheck = validateReceiptMimeType(file.type);
    if (!mimeCheck.ok) {
      setSelectedReceiptFile(null);
      setReceiptValidationError(mimeCheck.error);
      event.target.value = '';
      return;
    }

    setReceiptValidationError(null);
    setSelectedReceiptFile(file);
  }

  function handleClearReceiptFile() {
    setSelectedReceiptFile(null);
    setUploadedReceiptPath(null);
    setReceiptValidationError(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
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

  function focusField(field: keyof ManualEntryFieldErrors) {
    if (field === 'amount_inr') {
      amountInputRef.current?.focus();
    } else if (field === 'category_id') {
      categorySelectRef.current?.focus();
    } else if (field === 'transaction_date') {
      dateInputRef.current?.focus();
    } else if (field === 'description') {
      descriptionInputRef.current?.focus();
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isSubmittingRef.current) {
      return;
    }

    setSubmitError(null);
    setHighAmountError(null);

    const payloadCheck = buildCreateTransactionPayload({
      draft,
      categories,
      settings,
      todayIst: getTodayIst(),
      receiptStoragePath: uploadedReceiptPath,
      allocations: isMaintenanceCredit ? allocationState.allocations : [],
      allocationError: isMaintenanceCredit ? allocationState.error : null,
      isLoadingAllocations: isMaintenanceCredit ? allocationState.isLoading : false,
    });

    if (!payloadCheck.ok) {
      setFieldErrors(payloadCheck.fieldErrors);
      focusField(payloadCheck.firstErrorField);
      return;
    }

    if (payloadCheck.isHighAmount && !highAmountConfirmed) {
      setHighAmountError(
        `Please confirm this high-amount entry (${formatPaiseToInr(payloadCheck.amountPaise)}) before saving.`,
      );
      highAmountCheckboxRef.current?.focus();
      return;
    }

    if (receiptValidationError) {
      return;
    }

    setFieldErrors({});
    isSubmittingRef.current = true;
    setIsSubmitting(true);

    try {
      const supabase = getBrowserSupabaseClient();
      let effectiveReceiptPath = uploadedReceiptPath;

      if (selectedReceiptFile && !effectiveReceiptPath) {
        const uploaded = await uploadReceiptToStorage(supabase, currentUserId, selectedReceiptFile);
        effectiveReceiptPath = uploaded.storagePath;
        setUploadedReceiptPath(uploaded.storagePath);
      }

      const invokeRpc = async (receiptPath: string | null) =>
        supabase.rpc('create_transaction', {
          p_client_request_id: clientRequestId,
          p_fields: {
            ...payloadCheck.fields,
            receipt_storage_path: receiptPath,
          },
          p_allocations: payloadCheck.allocations,
        });

      let rpcRes = await invokeRpc(effectiveReceiptPath);

      // If Storage object vanished before RPC, clear stale path and re-upload once with a fresh UUID.
      if (rpcRes.error && selectedReceiptFile) {
        const parsedErr = parseCreateTransactionError(rpcRes.error);
        if (parsedErr.isStorageObjectNotFound) {
          setUploadedReceiptPath(null);
          const reuploaded = await uploadReceiptToStorage(
            supabase,
            currentUserId,
            selectedReceiptFile,
          );
          effectiveReceiptPath = reuploaded.storagePath;
          setUploadedReceiptPath(reuploaded.storagePath);
          rpcRes = await invokeRpc(effectiveReceiptPath);
        }
      }

      if (rpcRes.error) {
        const parsedErr = parseCreateTransactionError(rpcRes.error);
        setSubmitError(parsedErr.message);
        return;
      }

      const rpcData = rpcRes.data as { id?: string; is_duplicate?: boolean } | null;
      const createdId = typeof rpcData?.id === 'string' ? rpcData.id : '';
      const isDuplicate = Boolean(rpcData?.is_duplicate);

      resetDraft();
      const dialog = dialogRef.current;
      if (dialog?.open) {
        dialog.close();
      }
      await onCreated({ transactionId: createdId, isDuplicate });
    } catch (err) {
      setSubmitError(
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : 'Network error while saving the entry. You can safely retry without duplicating.',
      );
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
      data-testid="manual-entry-dialog"
    >
      <div className="admin-dialog-panel">
        <header className="admin-dialog-header">
          <div>
            <p className="eyebrow">Admin Manual Entry</p>
            <h1 id={headingId} className="admin-dialog-title">
              Add Ledger Transaction
            </h1>
          </div>
          <p className="lead">
            Record a credit, debit, or internal Cash ↔ Bank transfer with optional backdating and
            receipt photo.
          </p>
        </header>

        {submitError ? (
          <div className="alert alert-error" role="alert" data-testid="manual-entry-submit-error">
            {submitError}
          </div>
        ) : null}

        <form
          className="form-stack"
          onSubmit={(event) => void handleSubmit(event)}
          noValidate
          data-testid="manual-entry-form"
        >
          {/* 1. Transaction Type (3-option radio group per modern-web-guidance: forms) */}
          <fieldset className="radio-group-fieldset" disabled={isSubmitting}>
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
                    name="transaction_type"
                    value={txType}
                    checked={draft.type === txType}
                    onChange={() => handleTypeChange(txType)}
                    data-testid={`manual-type-${txType}`}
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
              disabled={isSubmitting}
              data-testid="manual-transfer-direction-group"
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
                      name="transfer_direction"
                      value={opt.value}
                      checked={draft.transfer_direction === opt.value}
                      onChange={() =>
                        setDraft((prev) => ({
                          ...prev,
                          transfer_direction: opt.value as TransferDirection,
                        }))
                      }
                      data-testid={`manual-transfer-${opt.value}`}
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
                disabled={isSubmitting}
                data-testid="manual-payment-mode-group"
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
                        name="payment_mode"
                        value={mode.value}
                        checked={draft.payment_mode === mode.value}
                        onChange={() =>
                          setDraft((prev) => ({
                            ...prev,
                            payment_mode: mode.value as PaymentMode,
                          }))
                        }
                        data-testid={`manual-mode-${mode.value}`}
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
                  name="category_id"
                  className="field-input"
                  value={draft.category_id}
                  onChange={(event) => handleCategoryChange(event.target.value)}
                  disabled={isSubmitting}
                  required
                  aria-invalid={fieldErrors.category_id ? 'true' : 'false'}
                  aria-describedby={fieldErrors.category_id ? categoryErrorId : undefined}
                  data-testid="manual-category-select"
                >
                  <option value="">Select category...</option>
                  {selectableCategories.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.name}
                    </option>
                  ))}
                </select>
                {fieldErrors.category_id ? (
                  <p
                    id={categoryErrorId}
                    className="field-error"
                    data-testid="manual-category-error"
                  >
                    {fieldErrors.category_id}
                  </p>
                ) : null}
              </div>
            </div>
          )}

          {/* 3. Amount (exact decimal string) & Backdated Transaction Date */}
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
                name="amount_inr"
                type="text"
                inputMode="decimal"
                autoComplete="off"
                spellCheck={false}
                className="field-input tabular-amount"
                placeholder="e.g. 2000"
                value={draft.amount_inr}
                onChange={(event) => handleAmountChange(event.target.value)}
                onBlur={handleAmountBlur}
                disabled={isSubmitting}
                required
                aria-invalid={fieldErrors.amount_inr ? 'true' : 'false'}
                aria-describedby={
                  fieldErrors.amount_inr ? `${amountHintId} ${amountErrorId}` : amountHintId
                }
                data-testid="manual-amount-input"
              />
              {fieldErrors.amount_inr ? (
                <p id={amountErrorId} className="field-error" data-testid="manual-amount-error">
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
                name="transaction_date"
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
                disabled={isSubmitting}
                required
                aria-invalid={fieldErrors.transaction_date ? 'true' : 'false'}
                aria-describedby={
                  fieldErrors.transaction_date ? `${dateHintId} ${dateErrorId}` : dateHintId
                }
                data-testid="manual-date-input"
              />
              {fieldErrors.transaction_date ? (
                <p id={dateErrorId} className="field-error" data-testid="manual-date-error">
                  {fieldErrors.transaction_date}
                </p>
              ) : null}
            </div>
          </div>

          {/* Prominent Closed-Month Backdating Warning */}
          {closedMonthWarning ? (
            <div
              className="alert alert-warning"
              role="status"
              data-testid="manual-entry-closed-month-warning"
            >
              <strong>Closed-Month Backdate Warning:</strong> {closedMonthWarning.message}
            </div>
          ) : null}

          {/* 4. Maintenance Allocation Editor (only for credit + monthly_maintenance) */}
          {isMaintenanceCredit ? (
            <>
              <MaintenanceAllocationEditor
                flats={flats}
                selectedFlatId={selectedFlatId}
                amountPaise={parsedAmount}
                currentIstMonth={currentIstMonth}
                disabled={isSubmitting}
                onFlatChange={(nextFlatId) => {
                  setSelectedFlatId(nextFlatId);
                  setFieldErrors((prev) => ({ ...prev, allocations: undefined }));
                }}
                onAllocationsChange={setAllocationState}
              />
              {fieldErrors.allocations && !allocationState.error ? (
                <p className="field-error" role="alert" data-testid="manual-allocations-error">
                  {fieldErrors.allocations}
                </p>
              ) : null}
            </>
          ) : null}

          {/* 5. Description (Optional) */}
          <div className="field">
            <label htmlFor={descriptionId} className="field-label">
              Description (Optional)
            </label>
            <textarea
              ref={descriptionInputRef}
              id={descriptionId}
              name="description"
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
              disabled={isSubmitting}
              aria-invalid={fieldErrors.description ? 'true' : 'false'}
              aria-describedby={fieldErrors.description ? descriptionErrorId : undefined}
              data-testid="manual-description-input"
            />
            {fieldErrors.description ? (
              <p
                id={descriptionErrorId}
                className="field-error"
                data-testid="manual-description-error"
              >
                {fieldErrors.description}
              </p>
            ) : null}
          </div>

          {/* 6. Optional Receipt Photo (Deferred upload on Confirm & Save) */}
          <div className="field">
            <label htmlFor={receiptInputId} className="field-label">
              Receipt Photo (Optional)
            </label>
            <span id={receiptHintId} className="field-hint">
              JPEG, PNG, or WebP. Automatically compressed to ≤500 KB and uploaded only when you
              confirm &amp; save.
            </span>
            <input
              ref={fileInputRef}
              id={receiptInputId}
              name="receipt_photo"
              type="file"
              accept="image/jpeg,image/png,image/webp"
              className="field-input"
              onChange={handleReceiptFileChange}
              disabled={isSubmitting}
              aria-describedby={receiptHintId}
              data-testid="manual-receipt-input"
            />
            {selectedReceiptFile ? (
              <div className="receipt-selected-row" data-testid="manual-receipt-selected-info">
                <span className="field-hint">
                  Selected: <strong>{selectedReceiptFile.name}</strong> (
                  {formatBytesLabel(selectedReceiptFile.size)})
                  {uploadedReceiptPath ? ' · Uploaded (ready to retry)' : ''}
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleClearReceiptFile}
                  disabled={isSubmitting}
                  data-testid="manual-receipt-clear-button"
                >
                  Remove
                </button>
              </div>
            ) : null}
            {receiptValidationError ? (
              <p className="field-error" role="alert" data-testid="manual-receipt-error">
                {receiptValidationError}
              </p>
            ) : null}
          </div>

          {/* 7. High-Amount Confirmation Guardrail */}
          {isHighAmount && parsedAmount !== null ? (
            <div
              className="alert alert-warning manual-high-amount-box"
              role="region"
              aria-label="High amount confirmation"
              data-testid="manual-high-amount-warning"
            >
              <strong>
                High amount ({formatPaiseToInr(parsedAmount)}) — confirm before saving
              </strong>
              <p className="field-hint">
                This entry meets or exceeds the society high-amount warning threshold (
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
                  disabled={isSubmitting}
                  data-testid="manual-high-amount-checkbox"
                />
                <span>
                  I have verified {formatPaiseToInr(parsedAmount)} and confirm saving this entry.
                </span>
              </label>
              {highAmountError ? (
                <p className="field-error" role="alert" data-testid="manual-high-amount-error">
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
              data-testid="manual-entry-cancel-button"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={isSubmitting || isAllocationBlocked}
              data-testid="manual-entry-submit-button"
            >
              {isSubmitting ? 'Saving...' : 'Confirm & Save'}
            </button>
          </div>
        </form>
      </div>
    </dialog>
  );
}
