import {
  type AppSettingsRow,
  type CategoryRow,
  type FlatOpenDueDto,
  type FlatRow,
  formatPaiseToInr,
  type MaintenanceAllocationInput,
  type PaymentMode,
  SYSTEM_CATEGORY_SLUGS,
  type TransactionType,
  type TransferDirection,
  type UserRole,
} from '@repo/shared';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { formatIstDateLabel } from '../data/rpc-parsers.js';
import {
  COLORS,
  LINE_HEIGHTS,
  MIN_TOUCH_TARGET_DP,
  RADII,
  SeniorButton,
  SeniorCard,
  SPACING,
  TYPOGRAPHY,
} from '../ui/index.js';
import {
  buildCreateTransactionPayload,
  computeMaintenanceAllocationPreview,
  type CreateTransactionFieldsPayload,
  DEACTIVATED_CATEGORY_WARNING_LABEL,
  evaluateHighAmountGuardrail,
  getAllowedTransactionDateBounds,
  getSelectableCategories,
  isCategoryDeactivated,
  type NearDuplicateCandidate,
  type NearDuplicateGuardrailResult,
  stepTransactionDate,
  validateInrAmountInput,
} from './guardrails.js';
import { MaintenanceAllocationEditor } from './MaintenanceAllocationEditor.js';
import { generateClientRequestId } from './transaction-repository.js';

export interface TransactionEditorInitialValues {
  type?: TransactionType | undefined;
  transferDirection?: TransferDirection | null | undefined;
  paymentMode?: PaymentMode | null | undefined;
  amountInput?: string | undefined;
  categoryId?: string | null | undefined;
  description?: string | undefined;
  transactionDate?: string | undefined;
  flatId?: string | null | undefined;
  selectedMonths?: readonly string[] | undefined;
  receiptStoragePath?: string | null | undefined;
  clientRequestId?: string | undefined;
}

export interface TransactionEditorFormState {
  type: TransactionType;
  transferDirection: TransferDirection;
  paymentMode: PaymentMode;
  amountInput: string;
  categoryId: string | null;
  description: string;
  transactionDate: string;
  flatId: string | null;
  selectedMonths: string[];
}

export interface TransactionEditorSubmitPayload {
  clientRequestId: string;
  fields: CreateTransactionFieldsPayload;
  allocations: MaintenanceAllocationInput[];
  categorySlug: string | null;
  flatId: string | null;
  flatNumber: string | null;
  selectedMonths: string[];
  guardrailsConfirmed: {
    highAmount: boolean;
    nearDuplicate: boolean;
  };
}

export interface ReceiptSlotContext {
  disabled: boolean;
  transactionType: TransactionType;
}

export interface TransactionEditorFormProps {
  role: UserRole;
  todayIst: string;
  categories: readonly CategoryRow[];
  flats: readonly FlatRow[];
  appSettings: AppSettingsRow;
  isOnline: boolean;
  initialValues?: TransactionEditorInitialValues | undefined;
  openDuesByFlatId?: Readonly<Record<string, readonly FlatOpenDueDto[]>> | undefined;
  openDuesLoadingFlatId?: string | null | undefined;
  openDuesError?: string | null | undefined;
  onRequestOpenDues?: ((flatId: string) => void) | undefined;
  onCheckNearDuplicate?: (
    candidate: NearDuplicateCandidate,
  ) => Promise<NearDuplicateGuardrailResult>;
  onSubmit: (payload: TransactionEditorSubmitPayload) => Promise<void>;
  renderReceiptSection?: ((context: ReceiptSlotContext) => ReactNode) | undefined;
  receiptStoragePath?: string | null | undefined;
  submitLabel?: string | undefined;
  resetOnSuccess?: boolean | undefined;
  generateUuid?: (() => string) | undefined;
  testID?: string | undefined;
}

interface PendingGuardrailConfirmation {
  payload: TransactionEditorSubmitPayload;
  warnings: string[];
  highAmount: boolean;
  nearDuplicate: boolean;
}

/** Creates initial form state from optional prefill values (reused by Manual Form, 1-Tap Collect, and AI Preview). */
export function createInitialTransactionFormState(
  todayIst: string,
  initialValues?: TransactionEditorInitialValues,
): TransactionEditorFormState {
  return {
    type: initialValues?.type ?? 'debit',
    transferDirection: initialValues?.transferDirection ?? 'cash_to_bank',
    paymentMode: initialValues?.paymentMode ?? 'cash',
    amountInput: initialValues?.amountInput ?? '',
    categoryId: initialValues?.categoryId ?? null,
    description: initialValues?.description ?? '',
    transactionDate: initialValues?.transactionDate ?? todayIst,
    flatId: initialValues?.flatId ?? null,
    selectedMonths: initialValues?.selectedMonths ? [...initialValues.selectedMonths] : [],
  };
}

/**
 * Pure state transition when switching transaction type (`debit` | `credit` | `transfer`).
 * Switching to `transfer` clears category/flat/selectedMonths; switching between `debit`/`credit`
 * clears incompatible category selection.
 */
export function applyTransactionTypeChange(
  prev: TransactionEditorFormState,
  nextType: TransactionType,
  categories: readonly CategoryRow[],
): TransactionEditorFormState {
  if (prev.type === nextType) {
    return prev;
  }

  if (nextType === 'transfer') {
    return {
      ...prev,
      type: 'transfer',
      categoryId: null,
      flatId: null,
      selectedMonths: [],
    };
  }

  const currentCat = prev.categoryId
    ? (categories.find((c) => c.id === prev.categoryId) ?? null)
    : null;
  const keepCategory = currentCat !== null && currentCat.kind === nextType;

  return {
    ...prev,
    type: nextType,
    categoryId: keepCategory ? prev.categoryId : null,
    flatId:
      keepCategory && currentCat?.slug === SYSTEM_CATEGORY_SLUGS.MONTHLY_MAINTENANCE
        ? prev.flatId
        : null,
    selectedMonths:
      keepCategory && currentCat?.slug === SYSTEM_CATEGORY_SLUGS.MONTHLY_MAINTENANCE
        ? prev.selectedMonths
        : [],
  };
}

export function TransactionEditorForm({
  role,
  todayIst,
  categories,
  flats,
  appSettings,
  isOnline,
  initialValues,
  openDuesByFlatId = {},
  openDuesLoadingFlatId = null,
  openDuesError = null,
  onRequestOpenDues,
  onCheckNearDuplicate,
  onSubmit,
  renderReceiptSection,
  receiptStoragePath,
  submitLabel,
  resetOnSuccess = true,
  generateUuid = generateClientRequestId,
  testID,
}: TransactionEditorFormProps) {
  const [form, setForm] = useState<TransactionEditorFormState>(() =>
    createInitialTransactionFormState(todayIst, initialValues),
  );
  const [clientRequestId, setClientRequestId] = useState<string>(
    () => initialValues?.clientRequestId ?? generateUuid(),
  );
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [pendingGuardrail, setPendingGuardrail] = useState<PendingGuardrailConfirmation | null>(
    null,
  );
  const submitInFlightRef = useRef(false);

  const currentIstMonth = todayIst.slice(0, 7);
  const dateBounds = useMemo(
    () => getAllowedTransactionDateBounds(role, todayIst, appSettings.opening_balance_date),
    [role, todayIst, appSettings.opening_balance_date],
  );

  const amountValidation = useMemo(
    () => validateInrAmountInput(form.amountInput),
    [form.amountInput],
  );
  const parsedAmountPaise = amountValidation.ok ? amountValidation.paise : null;

  const selectableCategories = useMemo(
    () => (form.type === 'transfer' ? [] : getSelectableCategories(categories, form.type)),
    [categories, form.type],
  );

  const selectedCategory = useMemo(
    () => (form.categoryId ? (categories.find((c) => c.id === form.categoryId) ?? null) : null),
    [categories, form.categoryId],
  );

  const categoryDeactivated = useMemo(
    () => form.type !== 'transfer' && isCategoryDeactivated(form.categoryId, categories),
    [form.type, form.categoryId, categories],
  );

  const isMonthlyMaintenance =
    form.type === 'credit' && selectedCategory?.slug === SYSTEM_CATEGORY_SLUGS.MONTHLY_MAINTENANCE;

  const selectedFlat = useMemo(
    () => (form.flatId ? (flats.find((f) => f.id === form.flatId) ?? null) : null),
    [flats, form.flatId],
  );

  const currentOpenDues = useMemo(
    () => (form.flatId ? (openDuesByFlatId[form.flatId] ?? []) : []),
    [form.flatId, openDuesByFlatId],
  );

  useEffect(() => {
    if (isMonthlyMaintenance && form.flatId && isOnline && onRequestOpenDues) {
      if (openDuesByFlatId[form.flatId] === undefined) {
        onRequestOpenDues(form.flatId);
      }
    }
  }, [isMonthlyMaintenance, form.flatId, isOnline, onRequestOpenDues, openDuesByFlatId]);

  const allocationPreview = useMemo(() => {
    if (!isMonthlyMaintenance || !selectedFlat || parsedAmountPaise === null || !isOnline) {
      return null;
    }
    return computeMaintenanceAllocationPreview({
      flatNumber: selectedFlat.flat_number,
      amountPaise: parsedAmountPaise,
      openDues: currentOpenDues,
      currentIstMonth,
      selectedMonths: form.selectedMonths,
    });
  }, [
    isMonthlyMaintenance,
    selectedFlat,
    parsedAmountPaise,
    isOnline,
    currentOpenDues,
    currentIstMonth,
    form.selectedMonths,
  ]);

  const resolvedAllocations: MaintenanceAllocationInput[] =
    allocationPreview && allocationPreview.ok ? allocationPreview.allocations : [];

  const executeSubmit = async (
    payload: TransactionEditorSubmitPayload,
    alreadyAcquiredLock = false,
  ) => {
    if (!alreadyAcquiredLock) {
      if (submitInFlightRef.current) {
        return;
      }
      submitInFlightRef.current = true;
    }
    setSubmitting(true);
    setSubmitError(null);
    setPendingGuardrail(null);

    try {
      await onSubmit(payload);
      if (resetOnSuccess) {
        setForm(createInitialTransactionFormState(todayIst));
        setClientRequestId(generateUuid());
        setFieldErrors({});
      }
    } catch (error) {
      const message =
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : 'Could not save transaction. Please try again.';
      setSubmitError(message);
    } finally {
      submitInFlightRef.current = false;
      setSubmitting(false);
    }
  };

  const handlePrimarySubmitPress = async () => {
    if (submitInFlightRef.current || submitting) {
      return;
    }
    submitInFlightRef.current = true;

    try {
      setSubmitError(null);

      const built = buildCreateTransactionPayload({
        form: {
          type: form.type,
          transferDirection: form.type === 'transfer' ? form.transferDirection : null,
          paymentMode: form.type === 'transfer' ? null : form.paymentMode,
          amountInput: form.amountInput,
          categoryId: form.type === 'transfer' ? null : form.categoryId,
          description: form.description,
          transactionDate: form.transactionDate,
          flatId: isMonthlyMaintenance ? form.flatId : null,
          allocations: resolvedAllocations,
          receiptStoragePath: receiptStoragePath ?? initialValues?.receiptStoragePath ?? null,
        },
        categories,
        role,
        todayIst,
        openingBalanceDate: appSettings.opening_balance_date,
        isOffline: !isOnline,
      });

      if (!built.ok) {
        setFieldErrors(built.fieldErrors);
        setSubmitError(built.summaryError);
        return;
      }

      if (isMonthlyMaintenance && isOnline && allocationPreview && !allocationPreview.ok) {
        setFieldErrors({ allocations: allocationPreview.errorMessage });
        setSubmitError(allocationPreview.errorMessage);
        return;
      }

      setFieldErrors({});

      const warnings: string[] = [];
      const highAmountCheck = evaluateHighAmountGuardrail(
        built.p_fields.amount_paise,
        appSettings.high_amount_warning_paise,
      );
      if (highAmountCheck.triggered && highAmountCheck.message) {
        warnings.push(highAmountCheck.message);
      }

      let duplicateTriggered = false;
      if (onCheckNearDuplicate) {
        try {
          const dupResult = await onCheckNearDuplicate({
            amount_paise: built.p_fields.amount_paise,
            type: built.p_fields.type,
            payment_mode: built.p_fields.payment_mode,
            transaction_date: built.p_fields.transaction_date,
          });
          if (dupResult.isDuplicate && dupResult.message) {
            duplicateTriggered = true;
            warnings.push(dupResult.message);
          }
        } catch {
          // Non-blocking fallback: do not block saving if duplicate lookup fails unexpectedly
        }
      }

      const payload: TransactionEditorSubmitPayload = {
        clientRequestId,
        fields: built.p_fields,
        allocations: built.p_allocations,
        categorySlug: selectedCategory?.slug ?? null,
        flatId: isMonthlyMaintenance ? form.flatId : null,
        flatNumber: isMonthlyMaintenance ? (selectedFlat?.flat_number ?? null) : null,
        selectedMonths: isMonthlyMaintenance ? [...form.selectedMonths] : [],
        guardrailsConfirmed: {
          highAmount: highAmountCheck.triggered,
          nearDuplicate: duplicateTriggered,
        },
      };

      if (warnings.length > 0) {
        setPendingGuardrail({
          payload,
          warnings,
          highAmount: highAmountCheck.triggered,
          nearDuplicate: duplicateTriggered,
        });
        return;
      }

      await executeSubmit(payload, true);
    } finally {
      submitInFlightRef.current = false;
    }
  };

  const resolvedSubmitLabel = submitting
    ? 'Saving...'
    : (submitLabel ?? (isOnline ? 'Confirm & Save' : 'Save Offline Draft'));

  return (
    <View style={styles.formContainer} {...(testID !== undefined ? { testID } : {})}>
      {/* 1. Transaction Type Selector */}
      <SeniorCard title="Entry Type">
        <View style={styles.segmentedRow}>
          {(
            [
              { value: 'debit', label: 'Expense / Debit' },
              { value: 'credit', label: 'Income / Credit' },
              { value: 'transfer', label: 'Transfer' },
            ] as const
          ).map((option) => {
            const selected = form.type === option.value;
            return (
              <Pressable
                key={option.value}
                accessibilityRole="radio"
                accessibilityState={{ selected, disabled: submitting }}
                disabled={submitting}
                onPress={() => {
                  setPendingGuardrail(null);
                  setForm((prev) => applyTransactionTypeChange(prev, option.value, categories));
                }}
                testID={`tx-type-${option.value}`}
                style={[styles.choiceChip, selected && styles.choiceChipSelected]}
              >
                <Text style={[styles.choiceChipText, selected && styles.choiceChipTextSelected]}>
                  {option.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </SeniorCard>

      {/* 2. Transfer Direction OR Payment Mode */}
      {form.type === 'transfer' ? (
        <SeniorCard title="Transfer Direction" testID="tx-transfer-direction-card">
          <View style={styles.choiceColumn}>
            {(
              [
                { value: 'cash_to_bank', label: 'Cash → Bank (Deposit)' },
                { value: 'bank_to_cash', label: 'Bank → Cash (Withdrawal)' },
              ] as const
            ).map((option) => {
              const selected = form.transferDirection === option.value;
              return (
                <Pressable
                  key={option.value}
                  accessibilityRole="radio"
                  accessibilityState={{ selected, disabled: submitting }}
                  disabled={submitting}
                  onPress={() => {
                    setPendingGuardrail(null);
                    setForm((prev) => ({ ...prev, transferDirection: option.value }));
                  }}
                  testID={`tx-transfer-dir-${option.value}`}
                  style={[styles.choiceChip, selected && styles.choiceChipSelected]}
                >
                  <Text style={[styles.choiceChipText, selected && styles.choiceChipTextSelected]}>
                    {option.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </SeniorCard>
      ) : (
        <SeniorCard title="Payment Mode" testID="tx-payment-mode-card">
          <View style={styles.segmentedRow}>
            {(
              [
                { value: 'cash', label: 'Cash' },
                { value: 'upi_bank', label: 'UPI / Bank' },
              ] as const
            ).map((option) => {
              const selected = form.paymentMode === option.value;
              return (
                <Pressable
                  key={option.value}
                  accessibilityRole="radio"
                  accessibilityState={{ selected, disabled: submitting }}
                  disabled={submitting}
                  onPress={() => {
                    setPendingGuardrail(null);
                    setForm((prev) => ({ ...prev, paymentMode: option.value }));
                  }}
                  testID={`tx-payment-mode-${option.value}`}
                  style={[styles.choiceChip, selected && styles.choiceChipSelected]}
                >
                  <Text style={[styles.choiceChipText, selected && styles.choiceChipTextSelected]}>
                    {option.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {fieldErrors.paymentMode ? (
            <Text style={styles.fieldErrorText}>{fieldErrors.paymentMode}</Text>
          ) : null}
        </SeniorCard>
      )}

      {/* 3. Amount (INR) */}
      <SeniorCard title="Amount (₹)">
        <TextInput
          accessibilityLabel="Amount in rupees"
          editable={!submitting}
          keyboardType="decimal-pad"
          placeholder="e.g. 2500 or 2500.50"
          placeholderTextColor={COLORS.textSecondary}
          value={form.amountInput}
          onChangeText={(text) => {
            setPendingGuardrail(null);
            setForm((prev) => ({ ...prev, amountInput: text }));
          }}
          testID="tx-amount-input"
          style={styles.textInput}
        />
        {parsedAmountPaise !== null ? (
          <Text style={styles.amountPreviewText} testID="tx-amount-preview">
            {formatPaiseToInr(parsedAmountPaise)}
          </Text>
        ) : form.amountInput.trim().length > 0 && !amountValidation.ok ? (
          <Text style={styles.fieldErrorText} testID="tx-amount-error">
            {amountValidation.message}
          </Text>
        ) : fieldErrors.amount ? (
          <Text style={styles.fieldErrorText} testID="tx-amount-error">
            {fieldErrors.amount}
          </Text>
        ) : null}
      </SeniorCard>

      {/* 4. Category Picker (Hidden for Transfer) */}
      {form.type !== 'transfer' ? (
        <SeniorCard
          title="Category"
          tone={categoryDeactivated ? 'warning' : 'default'}
          testID="tx-category-card"
        >
          {categoryDeactivated ? (
            <View style={styles.warningBadge} testID="tx-category-deactivated-warning">
              <Text style={styles.warningBadgeText}>
                {DEACTIVATED_CATEGORY_WARNING_LABEL} — previously selected category was deactivated
              </Text>
            </View>
          ) : null}

          <View style={styles.chipWrap}>
            {selectableCategories.map((cat) => {
              const selected = form.categoryId === cat.id;
              return (
                <Pressable
                  key={cat.id}
                  accessibilityRole="radio"
                  accessibilityState={{ selected, disabled: submitting }}
                  disabled={submitting}
                  onPress={() => {
                    setPendingGuardrail(null);
                    setForm((prev) => ({
                      ...prev,
                      categoryId: cat.id,
                      flatId:
                        cat.slug === SYSTEM_CATEGORY_SLUGS.MONTHLY_MAINTENANCE ? prev.flatId : null,
                      selectedMonths:
                        cat.slug === SYSTEM_CATEGORY_SLUGS.MONTHLY_MAINTENANCE
                          ? prev.selectedMonths
                          : [],
                    }));
                  }}
                  testID={`tx-category-${cat.slug}`}
                  style={[styles.choiceChip, selected && styles.choiceChipSelected]}
                >
                  <Text style={[styles.choiceChipText, selected && styles.choiceChipTextSelected]}>
                    {cat.name}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {fieldErrors.category ? (
            <Text style={styles.fieldErrorText}>{fieldErrors.category}</Text>
          ) : null}
        </SeniorCard>
      ) : null}

      {/* 5. Flat Picker & Maintenance Allocation Editor */}
      {isMonthlyMaintenance ? (
        <>
          <SeniorCard title="Select Flat" testID="tx-flat-picker-card">
            <View style={styles.chipWrap}>
              {flats.map((flat) => {
                const selected = form.flatId === flat.id;
                return (
                  <Pressable
                    key={flat.id}
                    accessibilityRole="radio"
                    accessibilityState={{ selected, disabled: submitting }}
                    disabled={submitting}
                    onPress={() => {
                      setPendingGuardrail(null);
                      setForm((prev) => ({
                        ...prev,
                        flatId: flat.id,
                        selectedMonths: [],
                      }));
                      if (isOnline && onRequestOpenDues) {
                        onRequestOpenDues(flat.id);
                      }
                    }}
                    testID={`tx-flat-${flat.flat_number}`}
                    style={[styles.choiceChip, selected && styles.choiceChipSelected]}
                  >
                    <Text
                      style={[styles.choiceChipText, selected && styles.choiceChipTextSelected]}
                    >
                      Flat {flat.flat_number}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            {fieldErrors.flat ? (
              <Text style={styles.fieldErrorText}>{fieldErrors.flat}</Text>
            ) : null}
          </SeniorCard>

          {selectedFlat ? (
            isOnline ? (
              <MaintenanceAllocationEditor
                flatNumber={selectedFlat.flat_number}
                amountPaise={parsedAmountPaise}
                openDues={currentOpenDues}
                currentIstMonth={currentIstMonth}
                selectedMonths={form.selectedMonths}
                onSelectedMonthsChange={(months) => {
                  setPendingGuardrail(null);
                  setForm((prev) => ({ ...prev, selectedMonths: months }));
                }}
                loading={openDuesLoadingFlatId === selectedFlat.id}
                loadError={openDuesError}
                onRetryLoad={
                  onRequestOpenDues ? () => onRequestOpenDues(selectedFlat.id) : undefined
                }
                disabled={submitting}
                testID="tx-maintenance-allocation-editor"
              />
            ) : (
              <SeniorCard
                title="Offline Maintenance Draft"
                tone="warning"
                testID="tx-offline-maintenance-notice"
              >
                <Text style={styles.warningText}>
                  Offline mode: Flat {selectedFlat.flat_number}’s payment details will be saved
                  locally and matched to live open months once you are back online.
                </Text>
              </SeniorCard>
            )
          ) : null}
        </>
      ) : null}

      {/* 6. IST Date Selector */}
      <SeniorCard
        title="Transaction Date (IST)"
        subtitle={`Allowed: ${formatIstDateLabel(dateBounds.minDate)} to ${formatIstDateLabel(dateBounds.maxDate)}`}
        testID="tx-date-card"
      >
        <View style={styles.dateRow}>
          <SeniorButton
            label="-1 Day"
            variant="secondary"
            disabled={submitting || form.transactionDate <= dateBounds.minDate}
            onPress={() => {
              setPendingGuardrail(null);
              setForm((prev) => ({
                ...prev,
                transactionDate: stepTransactionDate(prev.transactionDate, -1, dateBounds),
              }));
            }}
            testID="tx-date-prev"
          />
          <Text style={styles.dateValueText} testID="tx-date-value">
            {formatIstDateLabel(form.transactionDate)}
          </Text>
          <SeniorButton
            label="+1 Day"
            variant="secondary"
            disabled={submitting || form.transactionDate >= dateBounds.maxDate}
            onPress={() => {
              setPendingGuardrail(null);
              setForm((prev) => ({
                ...prev,
                transactionDate: stepTransactionDate(prev.transactionDate, 1, dateBounds),
              }));
            }}
            testID="tx-date-next"
          />
        </View>
        {form.transactionDate !== todayIst ? (
          <SeniorButton
            label="Set to Today"
            variant="ghost"
            disabled={submitting}
            onPress={() => {
              setPendingGuardrail(null);
              setForm((prev) => ({ ...prev, transactionDate: todayIst }));
            }}
            testID="tx-date-today"
          />
        ) : null}
        {fieldErrors.transactionDate ? (
          <Text style={styles.fieldErrorText}>{fieldErrors.transactionDate}</Text>
        ) : null}
      </SeniorCard>

      {/* 7. Description */}
      <SeniorCard title="Description">
        <TextInput
          accessibilityLabel="Transaction description"
          editable={!submitting}
          placeholder="Short note (optional — defaults to category name)"
          placeholderTextColor={COLORS.textSecondary}
          value={form.description}
          onChangeText={(text) => {
            setPendingGuardrail(null);
            setForm((prev) => ({ ...prev, description: text }));
          }}
          testID="tx-description-input"
          style={styles.textInput}
        />
        {fieldErrors.description ? (
          <Text style={styles.fieldErrorText}>{fieldErrors.description}</Text>
        ) : null}
      </SeniorCard>

      {/* 8. Optional Receipt Section Slot (for MOB-08) */}
      {renderReceiptSection
        ? renderReceiptSection({ disabled: submitting, transactionType: form.type })
        : null}

      {/* 9. Guardrail Confirmation Card (High-Amount & 24h Near-Duplicate) */}
      {pendingGuardrail ? (
        <SeniorCard
          title="Please Confirm Before Saving"
          tone="warning"
          testID="tx-guardrail-confirmation-card"
        >
          {pendingGuardrail.warnings.map((warning) => (
            <Text key={warning} style={styles.warningText}>
              {warning}
            </Text>
          ))}
          <View style={styles.guardrailActions}>
            <SeniorButton
              label="Review & Edit"
              variant="secondary"
              disabled={submitting}
              onPress={() => setPendingGuardrail(null)}
              testID="tx-guardrail-cancel-button"
            />
            <SeniorButton
              label="Yes, Confirm & Save"
              variant="primary"
              loading={submitting}
              disabled={submitting}
              onPress={() => {
                void executeSubmit(pendingGuardrail.payload);
              }}
              testID="tx-guardrail-confirm-button"
            />
          </View>
        </SeniorCard>
      ) : null}

      {submitError ? (
        <SeniorCard title="Could Not Save" tone="danger" testID="tx-submit-error-card">
          <Text style={styles.fieldErrorText}>{submitError}</Text>
        </SeniorCard>
      ) : null}

      {/* 10. Primary Idempotent Submit Button */}
      <SeniorButton
        label={resolvedSubmitLabel}
        variant="primary"
        fullWidth
        loading={submitting}
        disabled={submitting || pendingGuardrail !== null}
        onPress={() => {
          void handlePrimarySubmitPress();
        }}
        testID="tx-submit-button"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  formContainer: {
    gap: SPACING.lg,
  },
  segmentedRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: SPACING.sm,
  },
  choiceColumn: {
    gap: SPACING.sm,
  },
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: SPACING.sm,
  },
  choiceChip: {
    minHeight: MIN_TOUCH_TARGET_DP,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
    borderRadius: RADII.md,
    borderWidth: 2,
    borderColor: COLORS.border,
    backgroundColor: COLORS.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  choiceChipSelected: {
    borderColor: COLORS.primary,
    backgroundColor: '#EFF6FF',
  },
  choiceChipText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  choiceChipTextSelected: {
    color: COLORS.primary,
  },
  textInput: {
    minHeight: MIN_TOUCH_TARGET_DP,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
    borderRadius: RADII.md,
    borderWidth: 2,
    borderColor: COLORS.borderStrong,
    backgroundColor: COLORS.surface,
    fontSize: TYPOGRAPHY.bodyLarge,
    lineHeight: LINE_HEIGHTS.bodyLarge,
    color: COLORS.textPrimary,
  },
  amountPreviewText: {
    fontSize: TYPOGRAPHY.inrRow,
    lineHeight: LINE_HEIGHTS.inrRow,
    fontWeight: '700',
    color: COLORS.primary,
  },
  fieldErrorText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    fontWeight: '600',
    color: COLORS.dangerText,
  },
  warningBadge: {
    padding: SPACING.sm,
    borderRadius: RADII.sm,
    backgroundColor: COLORS.warningSurface,
    borderWidth: 1.5,
    borderColor: COLORS.warningBorder,
  },
  warningBadgeText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    fontWeight: '700',
    color: COLORS.warningText,
  },
  warningText: {
    fontSize: TYPOGRAPHY.body,
    lineHeight: LINE_HEIGHTS.body,
    fontWeight: '600',
    color: COLORS.warningText,
  },
  dateRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: SPACING.sm,
  },
  dateValueText: {
    flex: 1,
    textAlign: 'center',
    fontSize: TYPOGRAPHY.bodyLarge,
    lineHeight: LINE_HEIGHTS.bodyLarge,
    fontWeight: '700',
    color: COLORS.textPrimary,
  },
  guardrailActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: SPACING.sm,
  },
});
