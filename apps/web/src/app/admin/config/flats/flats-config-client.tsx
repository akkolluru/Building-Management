'use client';

import { type FlatRow, formatPaiseToInr, MAX_REQUESTED_NAME_LENGTH } from '@repo/shared';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import { buildAuditTrailHref } from '@/lib/admin/audit';
import {
  buildFlatPropagationPreview,
  type FlatFeeMode,
  type FlatFieldErrors,
  type FlatFieldName,
  type FlatFormValues,
  flatRowToFormValues,
  getEffectiveFlatFeePaise,
  MAX_FLAT_REASON_LENGTH,
  MAX_FLAT_SORT_ORDER,
  MIN_FLAT_SORT_ORDER,
  mapFlatRpcError,
  validateAndBuildFlatPatch,
  validateFlatField,
} from '@/lib/admin/flats';
import { parseNonNegativeInrStringToPaise } from '@/lib/admin/settings';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

interface FlatsConfigClientProps {
  initialFlats: FlatRow[];
  defaultMonthlyFeePaise: number;
  currentIstMonth: string;
}

function sortFlats(rows: FlatRow[]): FlatRow[] {
  return [...rows].sort((a, b) => {
    if (a.sort_order !== b.sort_order) {
      return a.sort_order - b.sort_order;
    }
    return a.flat_number.localeCompare(b.flat_number);
  });
}

export function FlatsConfigClient({
  initialFlats,
  defaultMonthlyFeePaise,
  currentIstMonth,
}: FlatsConfigClientProps) {
  const router = useRouter();
  const idPrefix = useId();

  const [flats, setFlats] = useState<FlatRow[]>(() => sortFlats(initialFlats));
  const [editingFlat, setEditingFlat] = useState<FlatRow | null>(null);
  const [values, setValues] = useState<FlatFormValues | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FlatFieldErrors>({});
  const [modalError, setModalError] = useState<string | null>(null);
  const [pageSuccess, setPageSuccess] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const dialogRef = useRef<HTMLDialogElement>(null);
  const fieldRefs = useRef<
    Partial<Record<FlatFieldName, HTMLInputElement | HTMLTextAreaElement | null>>
  >({});

  useEffect(() => {
    setFlats(sortFlats(initialFlats));
  }, [initialFlats]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (editingFlat && dialog && !dialog.open) {
      dialog.returnValue = '';
      dialog.showModal();
      fieldRefs.current.residentName?.focus();
    }
  }, [editingFlat]);

  const rosterSummary = useMemo(() => {
    let vacantCount = 0;
    let overrideCount = 0;
    for (const flat of flats) {
      if (flat.is_vacant) {
        vacantCount += 1;
      }
      if (flat.fee_override_paise !== null) {
        overrideCount += 1;
      }
    }
    return {
      total: flats.length,
      occupied: flats.length - vacantCount,
      vacant: vacantCount,
      overrides: overrideCount,
    };
  }, [flats]);

  const parsedDraftOverride = useMemo(() => {
    if (!values || values.feeMode !== 'override') {
      return null;
    }
    const parsed = parseNonNegativeInrStringToPaise(values.feeOverrideInr);
    return parsed.ok ? parsed.paise : null;
  }, [values]);

  const propagationPreview = useMemo(() => {
    if (!editingFlat || !values) {
      return null;
    }
    return buildFlatPropagationPreview({
      flatNumber: editingFlat.flat_number,
      currentIstMonth,
      applyToCurrentMonth: values.applyToCurrentMonth,
      defaultMonthlyFeePaise,
      currentFeeOverridePaise: editingFlat.fee_override_paise,
      draftFeeMode: values.feeMode,
      draftFeeOverridePaise: parsedDraftOverride,
    });
  }, [editingFlat, values, currentIstMonth, defaultMonthlyFeePaise, parsedDraftOverride]);

  const setFieldRef =
    (field: FlatFieldName) => (el: HTMLInputElement | HTMLTextAreaElement | null) => {
      fieldRefs.current[field] = el;
    };

  const openEditDialog = (flat: FlatRow) => {
    setEditingFlat(flat);
    setValues(flatRowToFormValues(flat));
    setFieldErrors({});
    setModalError(null);
    setPageSuccess(null);
  };

  const closeEditDialog = () => {
    if (isSubmitting) {
      return;
    }
    const dialog = dialogRef.current;
    if (dialog?.open) {
      dialog.close();
      dialog.returnValue = '';
    }
    setEditingFlat(null);
    setValues(null);
    setFieldErrors({});
    setModalError(null);
  };

  const handleTextFieldChange = (field: FlatFieldName, nextValue: string) => {
    if (!values) {
      return;
    }
    const nextValues: FlatFormValues = { ...values, [field]: nextValue };
    setValues(nextValues);
    setModalError(null);

    if (fieldErrors[field]) {
      const nextErr = validateFlatField(field, nextValues);
      if (nextErr === null) {
        setFieldErrors((prev) => {
          const copy = { ...prev };
          delete copy[field];
          return copy;
        });
      }
    }
  };

  const handleFieldBlur = (field: FlatFieldName) => {
    if (!values) {
      return;
    }
    const err = validateFlatField(field, values);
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

  const handleFeeModeChange = (nextMode: FlatFeeMode) => {
    if (!values) {
      return;
    }
    setValues((prev) => (prev ? { ...prev, feeMode: nextMode } : prev));
    setModalError(null);
    if (nextMode === 'default' && fieldErrors.feeOverrideInr) {
      setFieldErrors((prev) => {
        const copy = { ...prev };
        delete copy.feeOverrideInr;
        return copy;
      });
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!editingFlat || !values || isSubmitting) {
      return;
    }

    setModalError(null);

    const validation = validateAndBuildFlatPatch(values, editingFlat);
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
      const { data, error } = await supabase.rpc('admin_update_flat', {
        p_flat_id: editingFlat.id,
        p_patch: validation.patch,
        p_apply_to_current_month: validation.applyToCurrentMonth,
        p_reason: validation.reason,
      });

      if (error || !data) {
        setModalError(mapFlatRpcError(error));
        return;
      }

      const updated = data as FlatRow;
      setFlats((prev) => sortFlats(prev.map((row) => (row.id === updated.id ? updated : row))));

      const effectiveLabel =
        updated.fee_override_paise === null
          ? `Building Default (${formatPaiseToInr(defaultMonthlyFeePaise)})`
          : `Custom Override (${formatPaiseToInr(updated.fee_override_paise)})`;

      const dialog = dialogRef.current;
      if (dialog?.open) {
        dialog.close();
        dialog.returnValue = '';
      }
      setEditingFlat(null);
      setValues(null);
      setFieldErrors({});
      setModalError(null);
      setPageSuccess(
        `Flat ${updated.flat_number} updated (${updated.resident_name}, ${
          updated.is_vacant ? 'Vacant' : 'Occupied'
        }, ${effectiveLabel}) and recorded in the audit log.`,
      );
      router.refresh();
    } catch (err) {
      setModalError(
        err instanceof Error
          ? err.message
          : 'Unexpected network error while updating flat. Please try again.',
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const fieldId = (name: string) => `${idPrefix}-${name}`;
  const hintId = (name: string) => `${idPrefix}-${name}-hint`;
  const errorId = (name: string) => `${idPrefix}-${name}-error`;

  const describedBy = (name: FlatFieldName) => {
    const ids = [hintId(name)];
    if (fieldErrors[name]) {
      ids.push(errorId(name));
    }
    return ids.join(' ');
  };

  const headingId = `${idPrefix}-heading`;
  const tableCaptionId = `${idPrefix}-table-caption`;
  const dialogTitleId = `${idPrefix}-dialog-title`;

  return (
    <div className="admin-page-stack">
      <section className="card" aria-labelledby={headingId}>
        <header className="card-header">
          <p className="eyebrow">Configuration</p>
          <h1 id={headingId}>Flats Roster &amp; Fee Overrides</h1>
          <p className="lead">
            Manage resident names, occupancy status, and optional per-flat monthly fee overrides
            across all {rosterSummary.total} apartment flats. Flats without a custom override
            automatically follow the building default monthly fee.
          </p>
        </header>

        <div className="detail-grid" aria-label="Flats roster summary">
          <div className="detail-tile">
            <span className="detail-tile-label">Total Flats</span>
            <span className="detail-tile-value tabular-amount" data-testid="flats-total-count">
              {rosterSummary.total}
            </span>
          </div>
          <div className="detail-tile">
            <span className="detail-tile-label">Occupied / Vacant</span>
            <span
              className="detail-tile-value tabular-amount"
              data-testid="flats-occupancy-summary"
            >
              {rosterSummary.occupied} / {rosterSummary.vacant}
            </span>
          </div>
          <div className="detail-tile">
            <span className="detail-tile-label">Custom Overrides</span>
            <span className="detail-tile-value tabular-amount" data-testid="flats-override-count">
              {rosterSummary.overrides}
            </span>
          </div>
          <div className="detail-tile">
            <span className="detail-tile-label">Building Default Fee</span>
            <span className="detail-tile-value tabular-amount" data-testid="flats-default-fee">
              {formatPaiseToInr(defaultMonthlyFeePaise)}
            </span>
          </div>
        </div>

        {pageSuccess ? (
          <div className="alert alert-success" role="status" data-testid="flats-success-banner">
            <strong>Flat updated:</strong>
            <span>{pageSuccess}</span>
          </div>
        ) : null}

        <div tabIndex={0} role="region" aria-labelledby={tableCaptionId} className="table-wrapper">
          <table className="admin-table" data-testid="flats-roster-table">
            <caption id={tableCaptionId} className="visually-hidden">
              20-flat apartment roster ordered by sort order
            </caption>
            <thead>
              <tr>
                <th scope="col">Flat</th>
                <th scope="col">Resident Name</th>
                <th scope="col">Occupancy</th>
                <th scope="col">Effective Monthly Fee</th>
                <th scope="col">Order</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {flats.map((flat) => {
                const effectiveFee = getEffectiveFlatFeePaise(flat, defaultMonthlyFeePaise);
                const hasOverride = flat.fee_override_paise !== null;

                return (
                  <tr key={flat.id} data-testid={`flat-row-${flat.flat_number}`}>
                    <th scope="row">
                      <strong>Flat {flat.flat_number}</strong>
                    </th>
                    <td data-label="Resident Name">{flat.resident_name}</td>
                    <td data-label="Occupancy">
                      <span
                        className={
                          flat.is_vacant
                            ? 'config-badge config-badge--vacant'
                            : 'role-badge role-badge--active'
                        }
                      >
                        {flat.is_vacant ? 'Vacant' : 'Occupied'}
                      </span>
                    </td>
                    <td data-label="Effective Monthly Fee">
                      <span
                        className={
                          hasOverride
                            ? 'config-badge config-badge--override tabular-amount'
                            : 'config-badge config-badge--default tabular-amount'
                        }
                        data-testid={`flat-fee-${flat.flat_number}`}
                      >
                        {hasOverride
                          ? `Custom Override (${formatPaiseToInr(effectiveFee)})`
                          : `Default (${formatPaiseToInr(effectiveFee)})`}
                      </span>
                    </td>
                    <td data-label="Order" className="tabular-amount">
                      {flat.sort_order}
                    </td>
                    <td data-label="Actions">
                      <div className="table-actions">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          data-testid={`edit-flat-${flat.flat_number}`}
                          onClick={() => openEditDialog(flat)}
                        >
                          Edit
                        </button>
                        <Link
                          href={buildAuditTrailHref({ entity_type: 'flat', entity_id: flat.id })}
                          className="btn btn-secondary btn-sm"
                          data-testid={`flat-audit-trail-${flat.flat_number}`}
                        >
                          Audit Trail
                        </Link>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <dialog
        ref={dialogRef}
        className="admin-dialog admin-dialog--wide"
        aria-labelledby={dialogTitleId}
        {...({ closedby: 'closerequest' } as Record<string, string>)}
        onCancel={(event) => {
          if (isSubmitting) {
            event.preventDefault();
          }
        }}
        onClose={() => {
          const dialog = dialogRef.current;
          if (dialog) {
            dialog.returnValue = '';
          }
          setEditingFlat(null);
          setValues(null);
          setFieldErrors({});
          setModalError(null);
        }}
        data-testid="edit-flat-dialog"
      >
        {editingFlat && values ? (
          <div className="admin-dialog-panel">
            <header className="admin-dialog-header">
              <p className="eyebrow">Edit Flat Configuration</p>
              <h1 id={dialogTitleId} className="admin-dialog-title">
                Flat {editingFlat.flat_number}
              </h1>
              <p className="field-hint">
                Building default fee is{' '}
                <strong className="tabular-amount">
                  {formatPaiseToInr(defaultMonthlyFeePaise)}
                </strong>
                . Every change is logged to the append-only audit trail.
              </p>
            </header>

            {modalError ? (
              <div className="alert alert-error" role="alert" data-testid="flat-modal-error">
                <strong>Could not update flat:</strong>
                <span>{modalError}</span>
              </div>
            ) : null}

            <form
              className="form-stack"
              method="post"
              noValidate
              aria-labelledby={dialogTitleId}
              onSubmit={handleSubmit}
            >
              <div className="field">
                <label className="field-label" htmlFor={fieldId('residentName')}>
                  Resident Name <span aria-hidden="true">*</span>
                </label>
                <span id={hintId('residentName')} className="field-hint">
                  Displayed on maintenance grids and statements (1–{MAX_REQUESTED_NAME_LENGTH}{' '}
                  characters).
                </span>
                <input
                  ref={setFieldRef('residentName')}
                  id={fieldId('residentName')}
                  name="resident_name"
                  type="text"
                  maxLength={MAX_REQUESTED_NAME_LENGTH}
                  required
                  className="field-input"
                  value={values.residentName}
                  aria-invalid={fieldErrors.residentName ? 'true' : 'false'}
                  aria-describedby={describedBy('residentName')}
                  onChange={(e) => handleTextFieldChange('residentName', e.target.value)}
                  onBlur={() => handleFieldBlur('residentName')}
                />
                {fieldErrors.residentName ? (
                  <p id={errorId('residentName')} className="field-error">
                    Error: {fieldErrors.residentName}
                  </p>
                ) : null}
              </div>

              <div className="switch-row">
                <input
                  id={fieldId('isVacant')}
                  name="is_vacant"
                  type="checkbox"
                  {...({ switch: '' } as Record<string, string>)}
                  className="settings-switch"
                  checked={values.isVacant}
                  onChange={(e) => {
                    setValues((prev) => (prev ? { ...prev, isVacant: e.target.checked } : prev));
                    setModalError(null);
                  }}
                />
                <label className="switch-label" htmlFor={fieldId('isVacant')}>
                  Mark flat as Vacant
                </label>
              </div>

              <fieldset className="settings-fieldset">
                <legend className="settings-legend">Monthly Maintenance Fee</legend>

                <div className="radio-group">
                  <label className="radio-option" htmlFor={fieldId('feeModeDefault')}>
                    <input
                      id={fieldId('feeModeDefault')}
                      name="fee_mode"
                      type="radio"
                      value="default"
                      className="radio-input"
                      checked={values.feeMode === 'default'}
                      onChange={() => handleFeeModeChange('default')}
                    />
                    <span className="radio-option-body">
                      <span className="radio-option-title">
                        Use building default ({formatPaiseToInr(defaultMonthlyFeePaise)})
                      </span>
                      <span className="radio-option-hint">
                        Clears any custom fee override (sets fee_override_paise to null) so this
                        flat follows building settings.
                      </span>
                    </span>
                  </label>

                  <label className="radio-option" htmlFor={fieldId('feeModeOverride')}>
                    <input
                      id={fieldId('feeModeOverride')}
                      name="fee_mode"
                      type="radio"
                      value="override"
                      className="radio-input"
                      checked={values.feeMode === 'override'}
                      onChange={() => handleFeeModeChange('override')}
                    />
                    <span className="radio-option-body">
                      <span className="radio-option-title">Custom monthly fee</span>
                      <span className="radio-option-hint">
                        Set a flat-specific amount (including ₹0 for exempt flats). Preserved when
                        building default fee changes.
                      </span>
                    </span>
                  </label>
                </div>

                {values.feeMode === 'override' ? (
                  <div className="field">
                    <label className="field-label" htmlFor={fieldId('feeOverrideInr')}>
                      Custom Monthly Fee (₹) <span aria-hidden="true">*</span>
                    </label>
                    <span id={hintId('feeOverrideInr')} className="field-hint">
                      Decimal INR (e.g., 0, 1500, or 3250.50). Parsed without floating-point math.
                    </span>
                    <input
                      ref={setFieldRef('feeOverrideInr')}
                      id={fieldId('feeOverrideInr')}
                      name="fee_override_inr"
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      required
                      className="field-input tabular-amount"
                      value={values.feeOverrideInr}
                      aria-invalid={fieldErrors.feeOverrideInr ? 'true' : 'false'}
                      aria-describedby={describedBy('feeOverrideInr')}
                      onChange={(e) => handleTextFieldChange('feeOverrideInr', e.target.value)}
                      onBlur={() => handleFieldBlur('feeOverrideInr')}
                    />
                    {fieldErrors.feeOverrideInr ? (
                      <p id={errorId('feeOverrideInr')} className="field-error">
                        Error: {fieldErrors.feeOverrideInr}
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </fieldset>

              <div className="field">
                <label className="field-label" htmlFor={fieldId('sortOrder')}>
                  Sort Order <span aria-hidden="true">*</span>
                </label>
                <span id={hintId('sortOrder')} className="field-hint">
                  Whole number between {MIN_FLAT_SORT_ORDER} and {MAX_FLAT_SORT_ORDER}. Controls
                  display order on rosters and grids.
                </span>
                <input
                  ref={setFieldRef('sortOrder')}
                  id={fieldId('sortOrder')}
                  name="sort_order"
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                  className="field-input tabular-amount"
                  value={values.sortOrder}
                  aria-invalid={fieldErrors.sortOrder ? 'true' : 'false'}
                  aria-describedby={describedBy('sortOrder')}
                  onChange={(e) => handleTextFieldChange('sortOrder', e.target.value)}
                  onBlur={() => handleFieldBlur('sortOrder')}
                />
                {fieldErrors.sortOrder ? (
                  <p id={errorId('sortOrder')} className="field-error">
                    Error: {fieldErrors.sortOrder}
                  </p>
                ) : null}
              </div>

              <div className="propagation-box" data-testid="flat-propagation-box">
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
                      setValues((prev) =>
                        prev ? { ...prev, applyToCurrentMonth: e.target.checked } : prev,
                      );
                      setModalError(null);
                    }}
                  />
                  <label className="switch-label" htmlFor={fieldId('applyToCurrentMonth')}>
                    Apply changes to current month ({currentIstMonth})
                  </label>
                </div>
                <p id={hintId('applyToCurrentMonth')} className="field-hint">
                  Leave unchecked to freeze the current month at prior values and apply updates
                  starting next IST month.
                </p>

                {propagationPreview ? (
                  <div
                    className="propagation-preview"
                    aria-live="polite"
                    data-testid="flat-propagation-preview"
                  >
                    <p className="propagation-preview-headline">{propagationPreview.headline}</p>
                    <ul className="propagation-preview-list">
                      {propagationPreview.bullets.map((bullet) => (
                        <li key={bullet}>{bullet}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>

              <div className="field">
                <label className="field-label" htmlFor={fieldId('reason')}>
                  Reason for Change <span aria-hidden="true">*</span>
                </label>
                <span id={hintId('reason')} className="field-hint">
                  Required ({MAX_FLAT_REASON_LENGTH} characters max). Stored permanently in the
                  audit log.
                </span>
                <textarea
                  ref={setFieldRef('reason')}
                  id={fieldId('reason')}
                  name="reason"
                  rows={3}
                  maxLength={MAX_FLAT_REASON_LENGTH}
                  required
                  className="field-input field-textarea"
                  placeholder="e.g., Vacant flat granted reduced maintenance fee per committee resolution"
                  value={values.reason}
                  aria-invalid={fieldErrors.reason ? 'true' : 'false'}
                  aria-describedby={describedBy('reason')}
                  onChange={(e) => handleTextFieldChange('reason', e.target.value)}
                  onBlur={() => handleFieldBlur('reason')}
                />
                {fieldErrors.reason ? (
                  <p id={errorId('reason')} className="field-error">
                    Error: {fieldErrors.reason}
                  </p>
                ) : null}
              </div>

              <div className="admin-dialog-footer">
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={isSubmitting}
                  onClick={closeEditDialog}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={isSubmitting}
                  data-testid="flat-save-button"
                >
                  {isSubmitting ? 'Saving Flat…' : 'Save Flat Changes'}
                </button>
              </div>
            </form>
          </div>
        ) : null}
      </dialog>
    </div>
  );
}
