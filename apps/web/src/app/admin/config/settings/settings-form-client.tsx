'use client';

import { type AppSettingsRow, formatPaiseToInr } from '@repo/shared';
import { useRouter } from 'next/navigation';
import { type FormEvent, useId, useMemo, useRef, useState } from 'react';
import {
  buildFeePropagationPreview,
  MAX_SETTINGS_REASON_LENGTH,
  mapSettingsRpcError,
  parseNonNegativeInrStringToPaise,
  type SettingsFieldErrors,
  type SettingsFieldName,
  type SettingsFormValues,
  settingsRowToFormValues,
  validateAndBuildSettingsPatch,
  validateSettingsField,
} from '@/lib/admin/settings';
import { formatIstTimestamp } from '@/lib/admin/users';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

interface SettingsFormClientProps {
  initialSettings: AppSettingsRow;
  todayIst: string;
  currentIstMonth: string;
}

export function SettingsFormClient({
  initialSettings,
  todayIst,
  currentIstMonth,
}: SettingsFormClientProps) {
  const router = useRouter();
  const idPrefix = useId();

  const [persistedSettings, setPersistedSettings] = useState<AppSettingsRow>(initialSettings);
  const [values, setValues] = useState<SettingsFormValues>(() =>
    settingsRowToFormValues(initialSettings),
  );
  const [fieldErrors, setFieldErrors] = useState<SettingsFieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const fieldRefs = useRef<
    Partial<Record<SettingsFieldName, HTMLInputElement | HTMLTextAreaElement | null>>
  >({});

  const parsedDraftFee = useMemo(() => {
    const parsed = parseNonNegativeInrStringToPaise(values.defaultMonthlyFeeInr);
    return parsed.ok ? parsed.paise : null;
  }, [values.defaultMonthlyFeeInr]);

  const propagationPreview = useMemo(
    () =>
      buildFeePropagationPreview({
        currentIstMonth,
        applyToCurrentMonth: values.applyToCurrentMonth,
        currentDefaultFeePaise: persistedSettings.default_monthly_fee_paise,
        draftDefaultFeePaise: parsedDraftFee,
      }),
    [
      currentIstMonth,
      values.applyToCurrentMonth,
      persistedSettings.default_monthly_fee_paise,
      parsedDraftFee,
    ],
  );

  const defaultFeeHasChanged =
    parsedDraftFee !== null && parsedDraftFee !== persistedSettings.default_monthly_fee_paise;

  const setFieldRef =
    (field: SettingsFieldName) => (el: HTMLInputElement | HTMLTextAreaElement | null) => {
      fieldRefs.current[field] = el;
    };

  const handleFieldChange = (field: SettingsFieldName, nextValue: string) => {
    setValues((prev) => ({ ...prev, [field]: nextValue }));
    setFormError(null);
    setFormSuccess(null);

    if (fieldErrors[field]) {
      const nextErr = validateSettingsField(field, nextValue, todayIst);
      if (nextErr === null) {
        setFieldErrors((prev) => {
          const copy = { ...prev };
          delete copy[field];
          return copy;
        });
      }
    }
  };

  const handleFieldBlur = (field: SettingsFieldName) => {
    const err = validateSettingsField(field, values[field], todayIst);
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

  const handleReset = () => {
    setValues(settingsRowToFormValues(persistedSettings));
    setFieldErrors({});
    setFormError(null);
    setFormSuccess(null);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmitting) {
      return;
    }

    setFormError(null);
    setFormSuccess(null);

    const validation = validateAndBuildSettingsPatch(values, persistedSettings, todayIst);
    if (!validation.ok) {
      setFieldErrors(validation.fieldErrors);
      setFormError(validation.summaryError);
      if (validation.firstInvalidField) {
        fieldRefs.current[validation.firstInvalidField]?.focus();
      }
      return;
    }

    setFieldErrors({});
    setIsSubmitting(true);

    try {
      const supabase = getBrowserSupabaseClient();
      const { data, error } = await supabase.rpc('admin_update_settings', {
        p_settings_patch: validation.patch,
        p_apply_to_current_month: validation.applyToCurrentMonth,
        p_reason: validation.reason,
      });

      if (error || !data) {
        setFormError(mapSettingsRpcError(error));
        return;
      }

      const updated = data as AppSettingsRow;
      setPersistedSettings(updated);
      setValues(settingsRowToFormValues(updated));
      setFormSuccess(
        validation.defaultFeeChanged
          ? `Settings saved and logged to the audit trail. Default monthly fee is now ${formatPaiseToInr(updated.default_monthly_fee_paise)} effective ${propagationPreview.effectiveStartLabel} (${propagationPreview.effectiveStartMonth}).`
          : 'Financial settings saved and recorded in the audit log.',
      );
      router.refresh();
    } catch (err) {
      setFormError(
        err instanceof Error
          ? err.message
          : 'Unexpected network error while saving settings. Please try again.',
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const fieldId = (name: string) => `${idPrefix}-${name}`;
  const hintId = (name: string) => `${idPrefix}-${name}-hint`;
  const errorId = (name: string) => `${idPrefix}-${name}-error`;

  const describedBy = (name: SettingsFieldName) => {
    const ids = [hintId(name)];
    if (fieldErrors[name]) {
      ids.push(errorId(name));
    }
    return ids.join(' ');
  };

  return (
    <div className="admin-page-stack">
      <section className="card" aria-labelledby="settings-page-heading">
        <header className="card-header">
          <p className="eyebrow">Configuration</p>
          <h1 id="settings-page-heading">Apartment Financial Settings</h1>
          <p className="lead">
            Configure opening Cash and Bank balances, inception cutoff date, default monthly
            maintenance fee, billing start month, and high-amount warning threshold. Every update
            requires an audit reason.
          </p>
        </header>

        <div className="detail-grid" aria-label="Current saved settings summary">
          <div className="detail-tile">
            <span className="detail-tile-label">Opening Cash</span>
            <span className="detail-tile-value tabular-amount" data-testid="saved-opening-cash">
              {formatPaiseToInr(persistedSettings.opening_cash_paise)}
            </span>
          </div>
          <div className="detail-tile">
            <span className="detail-tile-label">Opening Bank</span>
            <span className="detail-tile-value tabular-amount" data-testid="saved-opening-bank">
              {formatPaiseToInr(persistedSettings.opening_bank_paise)}
            </span>
          </div>
          <div className="detail-tile">
            <span className="detail-tile-label">Default Monthly Fee</span>
            <span className="detail-tile-value tabular-amount" data-testid="saved-default-fee">
              {formatPaiseToInr(persistedSettings.default_monthly_fee_paise)}
            </span>
          </div>
          <div className="detail-tile">
            <span className="detail-tile-label">High-Amount Warning</span>
            <span className="detail-tile-value tabular-amount" data-testid="saved-high-warning">
              {formatPaiseToInr(persistedSettings.high_amount_warning_paise)}
            </span>
          </div>
        </div>

        <p className="field-hint">
          Last updated: <strong>{formatIstTimestamp(persistedSettings.updated_at)}</strong> ·
          Accounting timezone: <strong>Asia/Kolkata (IST)</strong> · Today (IST):{' '}
          <strong>{todayIst}</strong>
        </p>

        {formError ? (
          <div className="alert alert-error" role="alert" data-testid="settings-error-banner">
            <strong>Could not save settings:</strong>
            <span>{formError}</span>
          </div>
        ) : null}

        {formSuccess ? (
          <div className="alert alert-success" role="status" data-testid="settings-success-banner">
            <strong>Settings updated:</strong>
            <span>{formSuccess}</span>
          </div>
        ) : null}

        <form
          className="form-stack"
          method="post"
          noValidate
          aria-labelledby="settings-page-heading"
          onSubmit={handleSubmit}
        >
          <fieldset className="settings-fieldset">
            <legend className="settings-legend">Opening Balances &amp; Inception Cutoff</legend>

            <div className="settings-grid">
              <div className="field">
                <label className="field-label" htmlFor={fieldId('openingCashInr')}>
                  Opening Cash Balance (₹) <span aria-hidden="true">*</span>
                </label>
                <span id={hintId('openingCashInr')} className="field-hint">
                  Decimal INR (e.g., 15000 or 15000.50). Minimum ₹0.
                </span>
                <input
                  ref={setFieldRef('openingCashInr')}
                  id={fieldId('openingCashInr')}
                  name="opening_cash_inr"
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                  className="field-input tabular-amount"
                  value={values.openingCashInr}
                  aria-invalid={fieldErrors.openingCashInr ? 'true' : 'false'}
                  aria-describedby={describedBy('openingCashInr')}
                  onChange={(e) => handleFieldChange('openingCashInr', e.target.value)}
                  onBlur={() => handleFieldBlur('openingCashInr')}
                />
                {fieldErrors.openingCashInr ? (
                  <p id={errorId('openingCashInr')} className="field-error">
                    Error: {fieldErrors.openingCashInr}
                  </p>
                ) : null}
              </div>

              <div className="field">
                <label className="field-label" htmlFor={fieldId('openingBankInr')}>
                  Opening Bank Balance (₹) <span aria-hidden="true">*</span>
                </label>
                <span id={hintId('openingBankInr')} className="field-hint">
                  Decimal INR (e.g., 85000 or 85000.75). Minimum ₹0.
                </span>
                <input
                  ref={setFieldRef('openingBankInr')}
                  id={fieldId('openingBankInr')}
                  name="opening_bank_inr"
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                  className="field-input tabular-amount"
                  value={values.openingBankInr}
                  aria-invalid={fieldErrors.openingBankInr ? 'true' : 'false'}
                  aria-describedby={describedBy('openingBankInr')}
                  onChange={(e) => handleFieldChange('openingBankInr', e.target.value)}
                  onBlur={() => handleFieldBlur('openingBankInr')}
                />
                {fieldErrors.openingBankInr ? (
                  <p id={errorId('openingBankInr')} className="field-error">
                    Error: {fieldErrors.openingBankInr}
                  </p>
                ) : null}
              </div>

              <div className="field">
                <label className="field-label" htmlFor={fieldId('openingBalanceDate')}>
                  Opening Balance Date (IST) <span aria-hidden="true">*</span>
                </label>
                <span id={hintId('openingBalanceDate')} className="field-hint">
                  Format YYYY-MM-DD. Must be on or before today ({todayIst}) and earliest active
                  transaction.
                </span>
                <input
                  ref={setFieldRef('openingBalanceDate')}
                  id={fieldId('openingBalanceDate')}
                  name="opening_balance_date"
                  type="date"
                  max={todayIst}
                  required
                  className="field-input"
                  value={values.openingBalanceDate}
                  aria-invalid={fieldErrors.openingBalanceDate ? 'true' : 'false'}
                  aria-describedby={describedBy('openingBalanceDate')}
                  onChange={(e) => handleFieldChange('openingBalanceDate', e.target.value)}
                  onBlur={() => handleFieldBlur('openingBalanceDate')}
                />
                {fieldErrors.openingBalanceDate ? (
                  <p id={errorId('openingBalanceDate')} className="field-error">
                    Error: {fieldErrors.openingBalanceDate}
                  </p>
                ) : null}
              </div>
            </div>
          </fieldset>

          <fieldset className="settings-fieldset">
            <legend className="settings-legend">Maintenance Billing &amp; Guardrails</legend>

            <div className="settings-grid">
              <div className="field">
                <label className="field-label" htmlFor={fieldId('defaultMonthlyFeeInr')}>
                  Default Monthly Maintenance Fee (₹) <span aria-hidden="true">*</span>
                </label>
                <span id={hintId('defaultMonthlyFeeInr')} className="field-hint">
                  Decimal INR per flat/month (e.g., 2500 or 2750.50). Applies to flats without a
                  custom fee override.
                </span>
                <input
                  ref={setFieldRef('defaultMonthlyFeeInr')}
                  id={fieldId('defaultMonthlyFeeInr')}
                  name="default_monthly_fee_inr"
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                  className="field-input tabular-amount"
                  value={values.defaultMonthlyFeeInr}
                  aria-invalid={fieldErrors.defaultMonthlyFeeInr ? 'true' : 'false'}
                  aria-describedby={describedBy('defaultMonthlyFeeInr')}
                  onChange={(e) => handleFieldChange('defaultMonthlyFeeInr', e.target.value)}
                  onBlur={() => handleFieldBlur('defaultMonthlyFeeInr')}
                />
                {fieldErrors.defaultMonthlyFeeInr ? (
                  <p id={errorId('defaultMonthlyFeeInr')} className="field-error">
                    Error: {fieldErrors.defaultMonthlyFeeInr}
                  </p>
                ) : null}
              </div>

              <div className="field">
                <label className="field-label" htmlFor={fieldId('billingStartMonth')}>
                  Billing Start Month (YYYY-MM) <span aria-hidden="true">*</span>
                </label>
                <span id={hintId('billingStartMonth')} className="field-hint">
                  First month tracked for flat dues &amp; arrears (e.g., 2026-12). Cannot move past
                  existing allocations or manual overrides.
                </span>
                <input
                  ref={setFieldRef('billingStartMonth')}
                  id={fieldId('billingStartMonth')}
                  name="billing_start_month"
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  pattern="\d{4}-(0[1-9]|1[0-2])"
                  required
                  className="field-input"
                  value={values.billingStartMonth}
                  aria-invalid={fieldErrors.billingStartMonth ? 'true' : 'false'}
                  aria-describedby={describedBy('billingStartMonth')}
                  onChange={(e) => handleFieldChange('billingStartMonth', e.target.value)}
                  onBlur={() => handleFieldBlur('billingStartMonth')}
                />
                {fieldErrors.billingStartMonth ? (
                  <p id={errorId('billingStartMonth')} className="field-error">
                    Error: {fieldErrors.billingStartMonth}
                  </p>
                ) : null}
              </div>

              <div className="field">
                <label className="field-label" htmlFor={fieldId('highAmountWarningInr')}>
                  High-Amount Warning Threshold (₹) <span aria-hidden="true">*</span>
                </label>
                <span id={hintId('highAmountWarningInr')} className="field-hint">
                  Transactions at or above this amount prompt Treasurers for extra confirmation.
                </span>
                <input
                  ref={setFieldRef('highAmountWarningInr')}
                  id={fieldId('highAmountWarningInr')}
                  name="high_amount_warning_inr"
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                  className="field-input tabular-amount"
                  value={values.highAmountWarningInr}
                  aria-invalid={fieldErrors.highAmountWarningInr ? 'true' : 'false'}
                  aria-describedby={describedBy('highAmountWarningInr')}
                  onChange={(e) => handleFieldChange('highAmountWarningInr', e.target.value)}
                  onBlur={() => handleFieldBlur('highAmountWarningInr')}
                />
                {fieldErrors.highAmountWarningInr ? (
                  <p id={errorId('highAmountWarningInr')} className="field-error">
                    Error: {fieldErrors.highAmountWarningInr}
                  </p>
                ) : null}
              </div>
            </div>

            <div className="propagation-box" data-testid="fee-propagation-box">
              <div className="switch-row">
                <input
                  id={fieldId('applyToCurrentMonth')}
                  name="apply_to_current_month"
                  type="checkbox"
                  {...({ switch: '' } as Record<string, string>)}
                  className="settings-switch"
                  checked={values.applyToCurrentMonth}
                  aria-describedby={hintId('applyToCurrentMonth')}
                  onChange={(e) => {
                    setValues((prev) => ({
                      ...prev,
                      applyToCurrentMonth: e.target.checked,
                    }));
                    setFormError(null);
                    setFormSuccess(null);
                  }}
                />
                <label className="switch-label" htmlFor={fieldId('applyToCurrentMonth')}>
                  Apply default fee change to current month ({currentIstMonth})
                </label>
              </div>
              <p id={hintId('applyToCurrentMonth')} className="field-hint">
                Leave unchecked to freeze the current month at the previous fee and apply the new
                default fee starting next month.
              </p>

              <div
                className={`propagation-preview ${
                  defaultFeeHasChanged ? 'propagation-preview--active' : ''
                }`}
                aria-live="polite"
                data-testid="fee-propagation-preview"
              >
                <p className="propagation-preview-headline" data-testid="propagation-headline">
                  {propagationPreview.headline}
                </p>
                <ul className="propagation-preview-list">
                  {propagationPreview.bullets.map((bullet) => (
                    <li key={bullet}>{bullet}</li>
                  ))}
                </ul>
              </div>
            </div>
          </fieldset>

          <fieldset className="settings-fieldset">
            <legend className="settings-legend">Audit Log Reason</legend>

            <div className="field">
              <label className="field-label" htmlFor={fieldId('reason')}>
                Reason for Change <span aria-hidden="true">*</span>
              </label>
              <span id={hintId('reason')} className="field-hint">
                Required ({MAX_SETTINGS_REASON_LENGTH} characters max). Stored permanently in the
                append-only audit log.
              </span>
              <textarea
                ref={setFieldRef('reason')}
                id={fieldId('reason')}
                name="reason"
                rows={3}
                maxLength={MAX_SETTINGS_REASON_LENGTH}
                required
                className="field-input field-textarea"
                placeholder="e.g., AGM resolution increased monthly maintenance from ₹2,500 to ₹3,000"
                value={values.reason}
                aria-invalid={fieldErrors.reason ? 'true' : 'false'}
                aria-describedby={describedBy('reason')}
                onChange={(e) => handleFieldChange('reason', e.target.value)}
                onBlur={() => handleFieldBlur('reason')}
              />
              <p className="field-hint">
                {values.reason.trim().length}/{MAX_SETTINGS_REASON_LENGTH} characters
              </p>
              {fieldErrors.reason ? (
                <p id={errorId('reason')} className="field-error">
                  Error: {fieldErrors.reason}
                </p>
              ) : null}
            </div>
          </fieldset>

          <div className="actions-row">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={isSubmitting}
              data-testid="settings-save-button"
            >
              {isSubmitting ? 'Saving Settings…' : 'Save Settings'}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={isSubmitting}
              onClick={handleReset}
            >
              Reset Changes
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
