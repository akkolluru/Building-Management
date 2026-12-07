'use client';

import type { CategoryKind, CategoryRow } from '@repo/shared';
import { useRouter } from 'next/navigation';
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  buildToggleCategoryActivePayload,
  canDeactivateCategory,
  canEditCategoryKind,
  canEditCategorySlug,
  type CategoryFieldErrors,
  type CategoryFieldName,
  type CategoryFormValues,
  categoryRowToFormValues,
  createEmptyCategoryFormValues,
  MAX_CATEGORY_NAME_LENGTH,
  MAX_CATEGORY_REASON_LENGTH,
  MAX_CATEGORY_SLUG_LENGTH,
  mapCategoryRpcError,
  slugifyCategoryName,
  validateAndBuildCategoryPayload,
  validateCategoryField,
} from '@/lib/admin/categories';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

interface CategoriesConfigClientProps {
  initialCategories: CategoryRow[];
}

type EditorModalState =
  { mode: 'create'; category: null } | { mode: 'edit'; category: CategoryRow };

interface ToggleModalState {
  category: CategoryRow;
  nextIsActive: boolean;
}

function sortCategories(rows: CategoryRow[]): CategoryRow[] {
  return [...rows].sort((a, b) => {
    if (a.sort_order !== b.sort_order) {
      return a.sort_order - b.sort_order;
    }
    return a.name.localeCompare(b.name);
  });
}

export function CategoriesConfigClient({ initialCategories }: CategoriesConfigClientProps) {
  const router = useRouter();
  const idPrefix = useId();

  const [categories, setCategories] = useState<CategoryRow[]>(() =>
    sortCategories(initialCategories),
  );
  const [pageSuccess, setPageSuccess] = useState<string | null>(null);

  // Create / Edit modal state
  const [editorModal, setEditorModal] = useState<EditorModalState | null>(null);
  const [values, setValues] = useState<CategoryFormValues | null>(null);
  const [slugTouched, setSlugTouched] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<CategoryFieldErrors>({});
  const [editorError, setEditorError] = useState<string | null>(null);
  const [isEditorSubmitting, setIsEditorSubmitting] = useState(false);

  // Deactivate / Reactivate modal state
  const [toggleModal, setToggleModal] = useState<ToggleModalState | null>(null);
  const [toggleReason, setToggleReason] = useState('');
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [isToggleSubmitting, setIsToggleSubmitting] = useState(false);

  const editorDialogRef = useRef<HTMLDialogElement>(null);
  const toggleDialogRef = useRef<HTMLDialogElement>(null);
  const fieldRefs = useRef<
    Partial<Record<CategoryFieldName, HTMLInputElement | HTMLTextAreaElement | null>>
  >({});
  const toggleCancelRef = useRef<HTMLButtonElement>(null);
  const toggleReasonRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setCategories(sortCategories(initialCategories));
  }, [initialCategories]);

  useEffect(() => {
    const dialog = editorDialogRef.current;
    if (editorModal && dialog && !dialog.open) {
      dialog.returnValue = '';
      dialog.showModal();
      fieldRefs.current.name?.focus();
    }
  }, [editorModal]);

  useEffect(() => {
    const dialog = toggleDialogRef.current;
    if (toggleModal && dialog && !dialog.open) {
      dialog.returnValue = '';
      dialog.showModal();
      toggleCancelRef.current?.focus();
    }
  }, [toggleModal]);

  const summary = useMemo(() => {
    let systemCount = 0;
    let activeCount = 0;
    let maxSortOrder = 0;
    for (const cat of categories) {
      if (cat.is_system) {
        systemCount += 1;
      }
      if (cat.is_active) {
        activeCount += 1;
      }
      if (cat.sort_order > maxSortOrder) {
        maxSortOrder = cat.sort_order;
      }
    }
    return {
      total: categories.length,
      system: systemCount,
      active: activeCount,
      inactive: categories.length - activeCount,
      nextSortOrder: maxSortOrder + 1,
    };
  }, [categories]);

  const setFieldRef =
    (field: CategoryFieldName) => (el: HTMLInputElement | HTMLTextAreaElement | null) => {
      fieldRefs.current[field] = el;
    };

  const openCreateModal = () => {
    setEditorModal({ mode: 'create', category: null });
    setValues(createEmptyCategoryFormValues(summary.nextSortOrder));
    setSlugTouched(false);
    setFieldErrors({});
    setEditorError(null);
    setPageSuccess(null);
  };

  const openEditModal = (category: CategoryRow) => {
    setEditorModal({ mode: 'edit', category });
    setValues(categoryRowToFormValues(category));
    setSlugTouched(true);
    setFieldErrors({});
    setEditorError(null);
    setPageSuccess(null);
  };

  const closeEditorModal = () => {
    if (isEditorSubmitting) {
      return;
    }
    const dialog = editorDialogRef.current;
    if (dialog?.open) {
      dialog.close();
      dialog.returnValue = '';
    }
    setEditorModal(null);
    setValues(null);
    setFieldErrors({});
    setEditorError(null);
  };

  const openToggleModal = (category: CategoryRow, nextIsActive: boolean) => {
    if (!nextIsActive && !canDeactivateCategory(category)) {
      return;
    }
    setToggleModal({ category, nextIsActive });
    setToggleReason('');
    setToggleError(null);
    setPageSuccess(null);
  };

  const closeToggleModal = () => {
    if (isToggleSubmitting) {
      return;
    }
    const dialog = toggleDialogRef.current;
    if (dialog?.open) {
      dialog.close();
      dialog.returnValue = '';
    }
    setToggleModal(null);
    setToggleReason('');
    setToggleError(null);
  };

  const handleFieldChange = (field: CategoryFieldName, nextValue: string) => {
    if (!values || !editorModal) {
      return;
    }

    let nextValues: CategoryFormValues = { ...values, [field]: nextValue };
    if (field === 'name' && editorModal.mode === 'create' && !slugTouched) {
      nextValues = { ...nextValues, slug: slugifyCategoryName(nextValue) };
    }
    if (field === 'slug') {
      setSlugTouched(true);
    }

    setValues(nextValues);
    setEditorError(null);

    if (fieldErrors[field]) {
      const err = validateCategoryField(field, nextValues, editorModal.category);
      if (err === null) {
        setFieldErrors((prev) => {
          const copy = { ...prev };
          delete copy[field];
          return copy;
        });
      }
    }
  };

  const handleKindChange = (nextKind: CategoryKind) => {
    if (!values || !editorModal || !canEditCategoryKind(editorModal.category)) {
      return;
    }
    setValues((prev) => (prev ? { ...prev, kind: nextKind } : prev));
    setEditorError(null);
  };

  const handleFieldBlur = (field: CategoryFieldName) => {
    if (!values || !editorModal) {
      return;
    }
    const err = validateCategoryField(field, values, editorModal.category);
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

  const handleEditorSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!editorModal || !values || isEditorSubmitting) {
      return;
    }

    setEditorError(null);

    const validation = validateAndBuildCategoryPayload(values, editorModal.category);
    if (!validation.ok) {
      setFieldErrors(validation.fieldErrors);
      setEditorError(validation.summaryError);
      if (validation.firstInvalidField) {
        fieldRefs.current[validation.firstInvalidField]?.focus();
      }
      return;
    }

    setFieldErrors({});
    setIsEditorSubmitting(true);

    try {
      const supabase = getBrowserSupabaseClient();
      const { data, error } = await supabase.rpc('admin_manage_category', {
        p_category_payload: validation.payload,
        p_reason: validation.reason,
      });

      if (error || !data) {
        setEditorError(mapCategoryRpcError(error));
        return;
      }

      const saved = data as CategoryRow;
      setCategories((prev) => {
        const exists = prev.some((row) => row.id === saved.id);
        const next = exists
          ? prev.map((row) => (row.id === saved.id ? saved : row))
          : [...prev, saved];
        return sortCategories(next);
      });

      const actionLabel = editorModal.mode === 'create' ? 'created' : 'updated';
      const dialog = editorDialogRef.current;
      if (dialog?.open) {
        dialog.close();
        dialog.returnValue = '';
      }
      setEditorModal(null);
      setValues(null);
      setFieldErrors({});
      setEditorError(null);
      setPageSuccess(`Category "${saved.name}" (${saved.slug}) ${actionLabel} and audited.`);
      router.refresh();
    } catch (err) {
      setEditorError(
        err instanceof Error
          ? err.message
          : 'Unexpected network error while saving category. Please try again.',
      );
    } finally {
      setIsEditorSubmitting(false);
    }
  };

  const handleToggleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!toggleModal || isToggleSubmitting) {
      return;
    }

    setToggleError(null);

    const validation = buildToggleCategoryActivePayload(
      toggleModal.category,
      toggleModal.nextIsActive,
      toggleReason,
    );
    if (!validation.ok) {
      setToggleError(validation.error);
      toggleReasonRef.current?.focus();
      return;
    }

    setIsToggleSubmitting(true);

    try {
      const supabase = getBrowserSupabaseClient();
      const { data, error } = await supabase.rpc('admin_manage_category', {
        p_category_payload: validation.payload,
        p_reason: validation.reason,
      });

      if (error || !data) {
        setToggleError(mapCategoryRpcError(error));
        return;
      }

      const saved = data as CategoryRow;
      setCategories((prev) =>
        sortCategories(prev.map((row) => (row.id === saved.id ? saved : row))),
      );

      const actionLabel = saved.is_active ? 'reactivated' : 'deactivated';
      const dialog = toggleDialogRef.current;
      if (dialog?.open) {
        dialog.close();
        dialog.returnValue = '';
      }
      setToggleModal(null);
      setToggleReason('');
      setToggleError(null);
      setPageSuccess(`Category "${saved.name}" (${saved.slug}) ${actionLabel} and audited.`);
      router.refresh();
    } catch (err) {
      setToggleError(
        err instanceof Error
          ? err.message
          : 'Unexpected network error while updating category status. Please try again.',
      );
    } finally {
      setIsToggleSubmitting(false);
    }
  };

  const fieldId = (name: string) => `${idPrefix}-${name}`;
  const hintId = (name: string) => `${idPrefix}-${name}-hint`;
  const errorId = (name: string) => `${idPrefix}-${name}-error`;

  const describedBy = (name: CategoryFieldName) => {
    const ids = [hintId(name)];
    if (fieldErrors[name]) {
      ids.push(errorId(name));
    }
    return ids.join(' ');
  };

  const headingId = `${idPrefix}-heading`;
  const tableCaptionId = `${idPrefix}-table-caption`;
  const editorTitleId = `${idPrefix}-editor-title`;
  const toggleTitleId = `${idPrefix}-toggle-title`;

  const slugLocked = editorModal ? !canEditCategorySlug(editorModal.category) : false;
  const kindLocked = editorModal ? !canEditCategoryKind(editorModal.category) : false;

  return (
    <div className="admin-page-stack">
      <section className="card" aria-labelledby={headingId}>
        <header className="card-header">
          <div className="section-header-row">
            <div>
              <p className="eyebrow">Configuration</p>
              <h1 id={headingId}>Income &amp; Expense Categories</h1>
            </div>
            <button
              type="button"
              className="btn btn-primary"
              data-testid="create-category-button"
              onClick={openCreateModal}
            >
              Add Custom Category
            </button>
          </div>
          <p className="lead">
            Manage ledger categories used for credits and debits. System categories are protected:
            their slug, kind, and active status are locked to preserve maintenance accounting
            invariants.
          </p>
        </header>

        <div className="detail-grid" aria-label="Categories summary">
          <div className="detail-tile">
            <span className="detail-tile-label">Total Categories</span>
            <span className="detail-tile-value tabular-amount" data-testid="categories-total-count">
              {summary.total}
            </span>
          </div>
          <div className="detail-tile">
            <span className="detail-tile-label">System Protected</span>
            <span className="detail-tile-value tabular-amount">{summary.system}</span>
          </div>
          <div className="detail-tile">
            <span className="detail-tile-label">Active</span>
            <span className="detail-tile-value tabular-amount">{summary.active}</span>
          </div>
          <div className="detail-tile">
            <span className="detail-tile-label">Inactive</span>
            <span className="detail-tile-value tabular-amount">{summary.inactive}</span>
          </div>
        </div>

        {pageSuccess ? (
          <div
            className="alert alert-success"
            role="status"
            data-testid="categories-success-banner"
          >
            <strong>Category saved:</strong>
            <span>{pageSuccess}</span>
          </div>
        ) : null}

        <div tabIndex={0} role="region" aria-labelledby={tableCaptionId} className="table-wrapper">
          <table className="admin-table" data-testid="categories-table">
            <caption id={tableCaptionId} className="visually-hidden">
              Building ledger categories ordered by sort order
            </caption>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Slug</th>
                <th scope="col">Kind</th>
                <th scope="col">Scope</th>
                <th scope="col">Status</th>
                <th scope="col">Order</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {categories.map((cat) => (
                <tr key={cat.id} data-testid={`category-row-${cat.slug}`}>
                  <th scope="row">
                    <strong>{cat.name}</strong>
                  </th>
                  <td data-label="Slug">
                    <code className="code-pill">{cat.slug}</code>
                  </td>
                  <td data-label="Kind">
                    <span
                      className={
                        cat.kind === 'credit'
                          ? 'config-badge config-badge--credit'
                          : 'config-badge config-badge--debit'
                      }
                    >
                      {cat.kind === 'credit' ? 'Credit' : 'Debit'}
                    </span>
                  </td>
                  <td data-label="Scope">
                    {cat.is_system ? (
                      <span
                        className="config-badge config-badge--system"
                        data-testid={`category-system-badge-${cat.slug}`}
                      >
                        System
                      </span>
                    ) : (
                      <span className="config-badge config-badge--default">Custom</span>
                    )}
                  </td>
                  <td data-label="Status">
                    <span
                      className={
                        cat.is_active
                          ? 'role-badge role-badge--active'
                          : 'config-badge config-badge--inactive'
                      }
                      data-testid={`category-status-${cat.slug}`}
                    >
                      {cat.is_active ? 'Active' : 'Inactive'}
                    </span>
                  </td>
                  <td data-label="Order" className="tabular-amount">
                    {cat.sort_order}
                  </td>
                  <td data-label="Actions">
                    <div className="table-actions">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        data-testid={`edit-category-${cat.slug}`}
                        onClick={() => openEditModal(cat)}
                      >
                        Edit
                      </button>
                      {canDeactivateCategory(cat) ? (
                        cat.is_active ? (
                          <button
                            type="button"
                            className="btn btn-danger-outline btn-sm"
                            data-testid={`deactivate-category-${cat.slug}`}
                            onClick={() => openToggleModal(cat, false)}
                          >
                            Deactivate
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            data-testid={`reactivate-category-${cat.slug}`}
                            onClick={() => openToggleModal(cat, true)}
                          >
                            Reactivate
                          </button>
                        )
                      ) : (
                        <span
                          className="lock-note"
                          data-testid={`category-system-lock-${cat.slug}`}
                        >
                          System locked
                        </span>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Create / Edit Category Dialog */}
      <dialog
        ref={editorDialogRef}
        className="admin-dialog"
        aria-labelledby={editorTitleId}
        {...({ closedby: 'closerequest' } as Record<string, string>)}
        onCancel={(event) => {
          if (isEditorSubmitting) {
            event.preventDefault();
          }
        }}
        onClose={() => {
          const dialog = editorDialogRef.current;
          if (dialog) {
            dialog.returnValue = '';
          }
          setEditorModal(null);
          setValues(null);
          setFieldErrors({});
          setEditorError(null);
        }}
        data-testid="category-editor-dialog"
      >
        {editorModal && values ? (
          <div className="admin-dialog-panel">
            <header className="admin-dialog-header">
              <p className="eyebrow">
                {editorModal.mode === 'create' ? 'New Category' : 'Edit Category'}
              </p>
              <h1 id={editorTitleId} className="admin-dialog-title">
                {editorModal.mode === 'create'
                  ? 'Add Custom Category'
                  : `Edit "${editorModal.category.name}"`}
              </h1>
              {editorModal.category?.is_system ? (
                <p className="field-hint" data-testid="system-category-lock-notice">
                  This is a protected system category. Display name and sort order can be updated,
                  while slug, kind, and active status remain locked.
                </p>
              ) : null}
            </header>

            {editorError ? (
              <div className="alert alert-error" role="alert" data-testid="category-modal-error">
                <strong>Could not save category:</strong>
                <span>{editorError}</span>
              </div>
            ) : null}

            <form
              className="form-stack"
              method="post"
              noValidate
              aria-labelledby={editorTitleId}
              onSubmit={handleEditorSubmit}
            >
              <div className="field">
                <label className="field-label" htmlFor={fieldId('name')}>
                  Display Name <span aria-hidden="true">*</span>
                </label>
                <span id={hintId('name')} className="field-hint">
                  Human-readable label shown in ledgers and forms (1–{MAX_CATEGORY_NAME_LENGTH}{' '}
                  characters).
                </span>
                <input
                  ref={setFieldRef('name')}
                  id={fieldId('name')}
                  name="name"
                  type="text"
                  maxLength={MAX_CATEGORY_NAME_LENGTH}
                  required
                  className="field-input"
                  value={values.name}
                  aria-invalid={fieldErrors.name ? 'true' : 'false'}
                  aria-describedby={describedBy('name')}
                  onChange={(e) => handleFieldChange('name', e.target.value)}
                  onBlur={() => handleFieldBlur('name')}
                />
                {fieldErrors.name ? (
                  <p id={errorId('name')} className="field-error">
                    Error: {fieldErrors.name}
                  </p>
                ) : null}
              </div>

              <div className="field">
                <label className="field-label" htmlFor={fieldId('slug')}>
                  Slug <span aria-hidden="true">*</span>
                </label>
                <span id={hintId('slug')} className="field-hint">
                  {slugLocked
                    ? 'Locked: system category slugs cannot be changed.'
                    : `Unique identifier using lowercase letters, digits, and underscores (1–${MAX_CATEGORY_SLUG_LENGTH} chars).`}
                </span>
                <input
                  ref={setFieldRef('slug')}
                  id={fieldId('slug')}
                  name="slug"
                  type="text"
                  maxLength={MAX_CATEGORY_SLUG_LENGTH}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                  disabled={slugLocked}
                  readOnly={slugLocked}
                  className="field-input"
                  value={values.slug}
                  aria-invalid={fieldErrors.slug ? 'true' : 'false'}
                  aria-describedby={describedBy('slug')}
                  onChange={(e) => handleFieldChange('slug', e.target.value)}
                  onBlur={() => handleFieldBlur('slug')}
                />
                {fieldErrors.slug ? (
                  <p id={errorId('slug')} className="field-error">
                    Error: {fieldErrors.slug}
                  </p>
                ) : null}
              </div>

              <fieldset className="settings-fieldset">
                <legend className="settings-legend">
                  Category Kind <span aria-hidden="true">*</span>
                </legend>
                <p id={hintId('kind')} className="field-hint">
                  {kindLocked
                    ? 'Locked: category kind (Credit/Debit) cannot be changed after creation.'
                    : 'Choose whether transactions in this category represent income (Credit) or expense (Debit).'}
                </p>
                <div className="radio-group">
                  <label className="radio-option" htmlFor={fieldId('kindCredit')}>
                    <input
                      id={fieldId('kindCredit')}
                      name="kind"
                      type="radio"
                      value="credit"
                      className="radio-input"
                      checked={values.kind === 'credit'}
                      disabled={kindLocked}
                      onChange={() => handleKindChange('credit')}
                    />
                    <span className="radio-option-body">
                      <span className="radio-option-title">Credit (Income)</span>
                      <span className="radio-option-hint">
                        Money received into building Cash or Bank accounts.
                      </span>
                    </span>
                  </label>
                  <label className="radio-option" htmlFor={fieldId('kindDebit')}>
                    <input
                      id={fieldId('kindDebit')}
                      name="kind"
                      type="radio"
                      value="debit"
                      className="radio-input"
                      checked={values.kind === 'debit'}
                      disabled={kindLocked}
                      onChange={() => handleKindChange('debit')}
                    />
                    <span className="radio-option-body">
                      <span className="radio-option-title">Debit (Expense)</span>
                      <span className="radio-option-hint">
                        Money paid out for utilities, repairs, salaries, or refunds.
                      </span>
                    </span>
                  </label>
                </div>
              </fieldset>

              <div className="field">
                <label className="field-label" htmlFor={fieldId('sortOrder')}>
                  Sort Order <span aria-hidden="true">*</span>
                </label>
                <span id={hintId('sortOrder')} className="field-hint">
                  Positive whole number (1 or greater) controlling display order.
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
                  onChange={(e) => handleFieldChange('sortOrder', e.target.value)}
                  onBlur={() => handleFieldBlur('sortOrder')}
                />
                {fieldErrors.sortOrder ? (
                  <p id={errorId('sortOrder')} className="field-error">
                    Error: {fieldErrors.sortOrder}
                  </p>
                ) : null}
              </div>

              <div className="field">
                <label className="field-label" htmlFor={fieldId('reason')}>
                  Reason for Change <span aria-hidden="true">*</span>
                </label>
                <span id={hintId('reason')} className="field-hint">
                  Required ({MAX_CATEGORY_REASON_LENGTH} characters max). Recorded in the audit log.
                </span>
                <textarea
                  ref={setFieldRef('reason')}
                  id={fieldId('reason')}
                  name="reason"
                  rows={3}
                  maxLength={MAX_CATEGORY_REASON_LENGTH}
                  required
                  className="field-input field-textarea"
                  placeholder="e.g., Added water tanker category for summer supply expenses"
                  value={values.reason}
                  aria-invalid={fieldErrors.reason ? 'true' : 'false'}
                  aria-describedby={describedBy('reason')}
                  onChange={(e) => handleFieldChange('reason', e.target.value)}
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
                  disabled={isEditorSubmitting}
                  onClick={closeEditorModal}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={isEditorSubmitting}
                  data-testid="category-save-button"
                >
                  {isEditorSubmitting
                    ? 'Saving…'
                    : editorModal.mode === 'create'
                      ? 'Create Category'
                      : 'Save Category'}
                </button>
              </div>
            </form>
          </div>
        ) : null}
      </dialog>

      {/* Deactivate / Reactivate Category Dialog */}
      <dialog
        ref={toggleDialogRef}
        className="admin-dialog"
        aria-labelledby={toggleTitleId}
        {...({ closedby: 'closerequest' } as Record<string, string>)}
        onCancel={(event) => {
          if (isToggleSubmitting) {
            event.preventDefault();
          }
        }}
        onClose={() => {
          const dialog = toggleDialogRef.current;
          if (dialog) {
            dialog.returnValue = '';
          }
          setToggleModal(null);
          setToggleReason('');
          setToggleError(null);
        }}
        data-testid="category-toggle-dialog"
      >
        {toggleModal ? (
          <div className="admin-dialog-panel">
            <header className="admin-dialog-header">
              <p className="eyebrow">
                {toggleModal.nextIsActive ? 'Reactivate Category' : 'Deactivate Category'}
              </p>
              <h1 id={toggleTitleId} className="admin-dialog-title">
                {toggleModal.nextIsActive ? 'Reactivate' : 'Deactivate'} &ldquo;
                {toggleModal.category.name}&rdquo;?
              </h1>
              <p className="field-hint">
                {toggleModal.nextIsActive
                  ? 'Reactivating makes this category selectable again for new ledger transactions.'
                  : 'Deactivating hides this category from new transaction entry forms while preserving all historical ledger records.'}
              </p>
            </header>

            {toggleError ? (
              <div className="alert alert-error" role="alert" data-testid="category-toggle-error">
                <strong>Could not update category:</strong>
                <span>{toggleError}</span>
              </div>
            ) : null}

            <form
              className="form-stack"
              method="post"
              noValidate
              aria-labelledby={toggleTitleId}
              onSubmit={handleToggleSubmit}
            >
              <div className="field">
                <label className="field-label" htmlFor={fieldId('toggleReason')}>
                  Audit Reason <span aria-hidden="true">*</span>
                </label>
                <span id={hintId('toggleReason')} className="field-hint">
                  Required ({MAX_CATEGORY_REASON_LENGTH} characters max). Stored permanently in the
                  audit log.
                </span>
                <textarea
                  ref={toggleReasonRef}
                  id={fieldId('toggleReason')}
                  name="toggle_reason"
                  rows={3}
                  maxLength={MAX_CATEGORY_REASON_LENGTH}
                  required
                  className="field-input field-textarea"
                  placeholder={
                    toggleModal.nextIsActive
                      ? 'e.g., Re-enabling seasonal category for next quarter'
                      : 'e.g., Consolidating duplicate expense category'
                  }
                  value={toggleReason}
                  aria-invalid={toggleError ? 'true' : 'false'}
                  aria-describedby={hintId('toggleReason')}
                  onChange={(e) => {
                    setToggleReason(e.target.value);
                    setToggleError(null);
                  }}
                />
              </div>

              <div className="admin-dialog-footer">
                <button
                  ref={toggleCancelRef}
                  type="button"
                  className="btn btn-secondary"
                  disabled={isToggleSubmitting}
                  onClick={closeToggleModal}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className={toggleModal.nextIsActive ? 'btn btn-primary' : 'btn btn-danger'}
                  disabled={isToggleSubmitting}
                  data-testid="category-toggle-confirm-button"
                >
                  {isToggleSubmitting
                    ? 'Updating…'
                    : toggleModal.nextIsActive
                      ? 'Confirm Reactivate'
                      : 'Confirm Deactivate'}
                </button>
              </div>
            </form>
          </div>
        ) : null}
      </dialog>
    </div>
  );
}
