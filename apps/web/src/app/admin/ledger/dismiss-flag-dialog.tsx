'use client';

import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { formatIstTimestamp } from '@/lib/admin/ledger';
import { parseTransactionMutationError } from '@/lib/admin/transaction-mutations';
import {
  formatLedgerDateIst,
  formatSignedLedgerAmount,
  type LedgerItemDto,
  resolveDisplayName,
} from '@/lib/member/ledger';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

interface DismissFlagDialogProps {
  transaction: LedgerItemDto | null;
  displayNameLookup: Readonly<Record<string, string>>;
  onClose: () => void;
  onDismissed: (transactionId: string) => Promise<void> | void;
  onReloadRequired: () => Promise<void> | void;
}

export function DismissFlagDialog({
  transaction,
  displayNameLookup,
  onClose,
  onDismissed,
  onReloadRequired,
}: DismissFlagDialogProps) {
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

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!transaction || isSubmitting) {
      return;
    }

    const trimmedReason = reason.trim();
    if (trimmedReason.length === 0) {
      setValidationError('Please enter a mandatory audit reason before dismissing this flag.');
      reasonInputRef.current?.focus();
      return;
    }

    setValidationError(null);
    setSubmitError(null);
    setIsVersionConflict(false);
    setIsSubmitting(true);

    try {
      const supabase = getBrowserSupabaseClient();
      const { error } = await supabase.rpc('admin_dismiss_flag', {
        p_transaction_id: transaction.id,
        p_reason: trimmedReason,
        p_expected_version: transaction.version,
      });

      if (error) {
        const parsedError = parseTransactionMutationError(
          error,
          'Could not dismiss the flag. Please try again.',
        );
        setIsVersionConflict(parsedError.isVersionConflict);
        setSubmitError(parsedError.message);
        return;
      }

      const dismissedId = transaction.id;
      const dialog = dialogRef.current;
      if (dialog?.open) {
        dialog.close();
      }
      await onDismissed(dismissedId);
    } catch {
      setSubmitError('Network error while dismissing the flag. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handleReloadAndClose() {
    const dialog = dialogRef.current;
    if (dialog?.open) {
      dialog.close();
    }
    await onReloadRequired();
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
      data-testid="dismiss-flag-dialog"
    >
      <div className="admin-dialog-panel">
        <header className="admin-dialog-header">
          <h1 id={headingId} className="admin-dialog-title">
            Dismiss Transaction Flag
          </h1>
          <p className="lead">
            Clearing this flag records an immutable audit entry and removes the transaction from the
            Flagged Queue.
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
              {formatLedgerDateIst(transaction.transaction_date)} · Flagged by{' '}
              {resolveDisplayName(transaction.flagged_by, displayNameLookup)} (
              {formatIstTimestamp(transaction.flagged_at)})
            </p>
            <p className="admin-flag-note-quote">
              Flag note: {transaction.flag_note?.trim() || 'Marked for Admin review'}
            </p>
          </div>
        ) : null}

        {submitError ? (
          <div
            className="alert alert-error"
            role="alert"
            data-testid={isVersionConflict ? 'dismiss-flag-conflict-error' : 'dismiss-flag-error'}
          >
            <p>{submitError}</p>
            {isVersionConflict ? (
              <div className="actions-row">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void handleReloadAndClose()}
                  data-testid="dismiss-flag-reload-button"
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
              Dismissal Reason <span aria-hidden="true">*</span>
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
              placeholder="e.g. Verified vendor invoice against bank statement; amount is accurate."
              value={reason}
              onChange={(event) => {
                setReason(event.target.value);
                if (validationError) {
                  setValidationError(null);
                }
              }}
              disabled={isSubmitting}
              data-testid="dismiss-flag-reason-input"
            />
            <p
              id={reasonErrorId}
              className="field-error"
              aria-hidden={validationError === null}
              data-testid="dismiss-flag-validation-error"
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
              data-testid="dismiss-flag-cancel-button"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={isSubmitting}
              data-testid="dismiss-flag-confirm-button"
            >
              {isSubmitting ? 'Dismissing...' : 'Dismiss Flag'}
            </button>
          </div>
        </form>
      </div>
    </dialog>
  );
}
