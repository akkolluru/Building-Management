'use client';

import { getCurrentIstMonth } from '@repo/shared';
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  adminSoftDeleteTransaction,
  getMutationClosedMonthWarnings,
} from '@/lib/admin/transaction-mutations';
import {
  formatLedgerDateIst,
  formatLedgerEntrySubtitle,
  formatSignedLedgerAmount,
  type LedgerItemDto,
} from '@/lib/member/ledger';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

interface SoftDeleteTransactionDialogProps {
  transaction: LedgerItemDto | null;
  onClose: () => void;
  onDeleted: (transactionId: string) => Promise<void> | void;
  onReloadRequired: () => Promise<void> | void;
}

export function SoftDeleteTransactionDialog({
  transaction,
  onClose,
  onDeleted,
  onReloadRequired,
}: SoftDeleteTransactionDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const reasonInputRef = useRef<HTMLTextAreaElement | null>(null);
  const headingId = useId();
  const reasonFieldId = useId();
  const reasonErrorId = useId();

  const [reason, setReason] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [isVersionConflict, setIsVersionConflict] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const currentIstMonth = getCurrentIstMonth();

  const closedMonthWarnings = useMemo(() => {
    if (!transaction) {
      return [];
    }
    return getMutationClosedMonthWarnings([transaction.transaction_date], currentIstMonth);
  }, [currentIstMonth, transaction]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }

    if (transaction) {
      setReason('');
      setValidationError(null);
      setSubmitError(null);
      setIsVersionConflict(false);
      setIsSubmitting(false);

      if (!dialog.open) {
        dialog.showModal();
      }
      reasonInputRef.current?.focus();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [transaction]);

  function handleRequestClose() {
    if (isSubmitting) {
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

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!transaction || isSubmitting) {
      return;
    }

    const trimmedReason = reason.trim();
    if (trimmedReason.length === 0) {
      setValidationError('Please enter a mandatory audit reason before soft-deleting this entry.');
      reasonInputRef.current?.focus();
      return;
    }

    setValidationError(null);
    setSubmitError(null);
    setIsVersionConflict(false);
    setIsSubmitting(true);

    try {
      const supabase = getBrowserSupabaseClient();
      const result = await adminSoftDeleteTransaction(supabase, {
        transactionId: transaction.id,
        reason: trimmedReason,
        expectedVersion: transaction.version,
      });

      if (!result.ok) {
        setIsVersionConflict(result.isVersionConflict);
        setSubmitError(result.message);
        return;
      }

      const deletedId = transaction.id;
      const dialog = dialogRef.current;
      if (dialog?.open) {
        dialog.close();
      }
      await onDeleted(deletedId);
    } catch {
      setSubmitError('Network error while soft-deleting the transaction. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="admin-dialog"
      aria-labelledby={headingId}
      {...({ closedby: 'closerequest' } as Record<string, string>)}
      onClose={() => {
        if (dialogRef.current) {
          dialogRef.current.returnValue = '';
        }
        onClose();
      }}
      data-testid="soft-delete-transaction-dialog"
    >
      <div className="admin-dialog-panel">
        <header className="admin-dialog-header">
          <h1 id={headingId} className="admin-dialog-title">
            Soft-Delete Transaction
          </h1>
          <p className="lead">
            Removes this transaction from active balances and member ledger views while preserving
            an immutable audit record. You can restore it later if needed.
          </p>
        </header>

        {transaction ? (
          <div className="admin-dismiss-summary">
            <div className="admin-dismiss-summary-row">
              <strong>{transaction.description}</strong>
              <span className={`tabular-amount ledger-card-amount--${transaction.type}`}>
                {formatSignedLedgerAmount(transaction.type, transaction.amount_paise)}
              </span>
            </div>
            <p className="field-hint">
              {formatLedgerDateIst(transaction.transaction_date)} ·{' '}
              {formatLedgerEntrySubtitle(transaction)} · v{transaction.version}
            </p>
          </div>
        ) : null}

        {closedMonthWarnings.length > 0 ? (
          <div
            className="alert alert-warning"
            role="status"
            data-testid="soft-delete-closed-month-warning"
          >
            <strong>Closed-Month Warning:</strong>{' '}
            {closedMonthWarnings.map((warning) => warning.message).join(' ')}
          </div>
        ) : null}

        {submitError ? (
          <div
            className="alert alert-error"
            role="alert"
            data-testid={
              isVersionConflict ? 'soft-delete-conflict-error' : 'soft-delete-submit-error'
            }
          >
            <p>{submitError}</p>
            {isVersionConflict ? (
              <div className="actions-row">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void handleReloadAndClose()}
                  data-testid="soft-delete-reload-button"
                >
                  Reload latest
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        <form className="form-stack" onSubmit={(event) => void handleSubmit(event)} noValidate>
          <div className="field">
            <label htmlFor={reasonFieldId} className="field-label">
              Delete Reason <span aria-hidden="true">*</span>
            </label>
            <textarea
              ref={reasonInputRef}
              id={reasonFieldId}
              className="field-input field-textarea"
              rows={3}
              maxLength={500}
              required
              autoFocus
              aria-invalid={validationError !== null}
              aria-describedby={validationError ? reasonErrorId : undefined}
              placeholder="e.g. Duplicate entry recorded twice by mistake."
              value={reason}
              onChange={(event) => {
                setReason(event.target.value);
                if (validationError) {
                  setValidationError(null);
                }
              }}
              disabled={isSubmitting}
              data-testid="soft-delete-reason-input"
            />
            <p
              id={reasonErrorId}
              className="field-error"
              aria-hidden={validationError === null}
              data-testid="soft-delete-validation-error"
            >
              {validationError ?? ' '}
            </p>
          </div>

          <div className="admin-dialog-footer">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleRequestClose}
              disabled={isSubmitting}
              data-testid="soft-delete-cancel-button"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn btn-danger"
              disabled={isSubmitting}
              data-testid="soft-delete-confirm-button"
            >
              {isSubmitting ? 'Deleting...' : 'Soft-Delete'}
            </button>
          </div>
        </form>
      </div>
    </dialog>
  );
}
