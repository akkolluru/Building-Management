'use client';

import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { flagTransaction } from '@/lib/admin/transaction-mutations';
import {
  formatLedgerDateIst,
  formatLedgerEntrySubtitle,
  formatSignedLedgerAmount,
  type LedgerItemDto,
} from '@/lib/member/ledger';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

interface FlagTransactionDialogProps {
  transaction: LedgerItemDto | null;
  onClose: () => void;
  onFlagged: (transactionId: string) => Promise<void> | void;
  onReloadRequired: () => Promise<void> | void;
}

export function FlagTransactionDialog({
  transaction,
  onClose,
  onFlagged,
  onReloadRequired,
}: FlagTransactionDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const noteInputRef = useRef<HTMLTextAreaElement | null>(null);
  const headingId = useId();
  const noteFieldId = useId();
  const noteErrorId = useId();

  const [flagNote, setFlagNote] = useState('');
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
      setFlagNote('');
      setValidationError(null);
      setSubmitError(null);
      setIsVersionConflict(false);
      setIsSubmitting(false);

      if (!dialog.open) {
        dialog.showModal();
      }
      noteInputRef.current?.focus();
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

    const trimmedNote = flagNote.trim();
    if (trimmedNote.length === 0) {
      setValidationError('Please enter a flag note explaining what needs review.');
      noteInputRef.current?.focus();
      return;
    }

    setValidationError(null);
    setSubmitError(null);
    setIsVersionConflict(false);
    setIsSubmitting(true);

    try {
      const supabase = getBrowserSupabaseClient();
      const result = await flagTransaction(supabase, {
        transactionId: transaction.id,
        flagNote: trimmedNote,
        expectedVersion: transaction.version,
      });

      if (!result.ok) {
        setIsVersionConflict(result.isVersionConflict);
        setSubmitError(result.message);
        return;
      }

      const flaggedId = transaction.id;
      const dialog = dialogRef.current;
      if (dialog?.open) {
        dialog.close();
      }
      await onFlagged(flaggedId);
    } catch {
      setSubmitError('Network error while flagging the transaction. Please try again.');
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
      data-testid="flag-transaction-dialog"
    >
      <div className="admin-dialog-panel">
        <header className="admin-dialog-header">
          <h1 id={headingId} className="admin-dialog-title">
            Flag Transaction for Review
          </h1>
          <p className="lead">
            Adds this transaction to the Flagged Queue and records a flag entry in the immutable
            audit trail.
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

        {submitError ? (
          <div
            className="alert alert-error"
            role="alert"
            data-testid={isVersionConflict ? 'flag-conflict-error' : 'flag-submit-error'}
          >
            <p>{submitError}</p>
            {isVersionConflict ? (
              <div className="actions-row">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void handleReloadAndClose()}
                  data-testid="flag-reload-button"
                >
                  Reload latest
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        <form className="form-stack" onSubmit={(event) => void handleSubmit(event)} noValidate>
          <div className="field">
            <label htmlFor={noteFieldId} className="field-label">
              Flag Note <span aria-hidden="true">*</span>
            </label>
            <textarea
              ref={noteInputRef}
              id={noteFieldId}
              className="field-input field-textarea"
              rows={3}
              maxLength={500}
              required
              autoFocus
              aria-invalid={validationError !== null}
              aria-describedby={validationError ? noteErrorId : undefined}
              placeholder="e.g. Receipt image is blurry; verify amount against vendor bill."
              value={flagNote}
              onChange={(event) => {
                setFlagNote(event.target.value);
                if (validationError) {
                  setValidationError(null);
                }
              }}
              disabled={isSubmitting}
              data-testid="flag-note-input"
            />
            <p
              id={noteErrorId}
              className="field-error"
              aria-hidden={validationError === null}
              data-testid="flag-validation-error"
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
              data-testid="flag-cancel-button"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={isSubmitting}
              data-testid="flag-confirm-button"
            >
              {isSubmitting ? 'Flagging...' : 'Flag Transaction'}
            </button>
          </div>
        </form>
      </div>
    </dialog>
  );
}
