'use client';

import { getCurrentIstMonth } from '@repo/shared';
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import { formatIstTimestamp } from '@/lib/admin/ledger';
import {
  adminRestoreTransaction,
  getMutationClosedMonthWarnings,
} from '@/lib/admin/transaction-mutations';
import {
  formatLedgerDateIst,
  formatLedgerEntrySubtitle,
  formatSignedLedgerAmount,
  type LedgerItemDto,
  resolveDisplayName,
} from '@/lib/member/ledger';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

interface RestoreTransactionDialogProps {
  transaction: LedgerItemDto | null;
  displayNameLookup: Readonly<Record<string, string>>;
  onClose: () => void;
  onRestored: (transactionId: string) => Promise<void> | void;
  onReloadRequired: () => Promise<void> | void;
}

export function RestoreTransactionDialog({
  transaction,
  displayNameLookup,
  onClose,
  onRestored,
  onReloadRequired,
}: RestoreTransactionDialogProps) {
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
      setValidationError('Please enter a mandatory audit reason before restoring this entry.');
      reasonInputRef.current?.focus();
      return;
    }

    setValidationError(null);
    setSubmitError(null);
    setIsVersionConflict(false);
    setIsSubmitting(true);

    try {
      const supabase = getBrowserSupabaseClient();
      const result = await adminRestoreTransaction(supabase, {
        transactionId: transaction.id,
        reason: trimmedReason,
        expectedVersion: transaction.version,
      });

      if (!result.ok) {
        setIsVersionConflict(result.isVersionConflict);
        setSubmitError(result.message);
        return;
      }

      const restoredId = transaction.id;
      const dialog = dialogRef.current;
      if (dialog?.open) {
        dialog.close();
      }
      await onRestored(restoredId);
    } catch {
      setSubmitError('Network error while restoring the transaction. Please try again.');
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
      data-testid="restore-transaction-dialog"
    >
      <div className="admin-dialog-panel">
        <header className="admin-dialog-header">
          <h1 id={headingId} className="admin-dialog-title">
            Restore Soft-Deleted Transaction
          </h1>
          <p className="lead">
            Restores this transaction back into active balances and member ledger views, recording
            an immutable restore entry in the audit log.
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
            {transaction.deleted_at ? (
              <p className="admin-flag-note-quote">
                Previously deleted by{' '}
                {resolveDisplayName(transaction.deleted_by, displayNameLookup)} (
                {formatIstTimestamp(transaction.deleted_at)}):{' '}
                {transaction.delete_reason?.trim() || 'No reason recorded'}
              </p>
            ) : null}
          </div>
        ) : null}

        {closedMonthWarnings.length > 0 ? (
          <div
            className="alert alert-warning"
            role="status"
            data-testid="restore-closed-month-warning"
          >
            <strong>Closed-Month Warning:</strong>{' '}
            {closedMonthWarnings.map((warning) => warning.message).join(' ')}
          </div>
        ) : null}

        {submitError ? (
          <div
            className="alert alert-error"
            role="alert"
            data-testid={isVersionConflict ? 'restore-conflict-error' : 'restore-submit-error'}
          >
            <p>{submitError}</p>
            {isVersionConflict ? (
              <div className="actions-row">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void handleReloadAndClose()}
                  data-testid="restore-reload-button"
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
              Restore Reason <span aria-hidden="true">*</span>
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
              placeholder="e.g. Verified payment was not a duplicate; restoring to active ledger."
              value={reason}
              onChange={(event) => {
                setReason(event.target.value);
                if (validationError) {
                  setValidationError(null);
                }
              }}
              disabled={isSubmitting}
              data-testid="restore-reason-input"
            />
            <p
              id={reasonErrorId}
              className="field-error"
              aria-hidden={validationError === null}
              data-testid="restore-validation-error"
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
              data-testid="restore-cancel-button"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={isSubmitting}
              data-testid="restore-confirm-button"
            >
              {isSubmitting ? 'Restoring...' : 'Restore Transaction'}
            </button>
          </div>
        </form>
      </div>
    </dialog>
  );
}
