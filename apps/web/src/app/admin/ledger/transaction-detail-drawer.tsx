'use client';

import { formatPaiseToInr, SIGNED_URL_TTL_SECONDS } from '@repo/shared';
import Link from 'next/link';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { buildAuditTrailHref } from '@/lib/admin/audit';
import { formatIstTimestamp, getTransactionRowState } from '@/lib/admin/ledger';
import {
  formatAllocationMonthLabel,
  formatLedgerDateIst,
  formatPaymentMode,
  formatSignedLedgerAmount,
  formatTransactionType,
  formatTransferDirection,
  type LedgerItemDto,
  resolveDisplayName,
} from '@/lib/member/ledger';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

interface TransactionDetailDrawerProps {
  transaction: LedgerItemDto | null;
  displayNameLookup: Readonly<Record<string, string>>;
  onClose: () => void;
  onRequestDismissFlag: (transaction: LedgerItemDto) => void;
  /**
   * Clean WEB-10 extension point: renders post-save "Attach Receipt" control
   * when `deleted_at === null && receipt_storage_path === null`.
   */
  renderAttachReceiptSlot?: ((transaction: LedgerItemDto) => ReactNode) | undefined;
  /**
   * Clean WEB-10/WEB-11 extension point: renders admin mutation buttons
   * (Edit / Soft-Delete / Restore) in the drawer footer.
   */
  renderAdminActionsSlot?: ((transaction: LedgerItemDto) => ReactNode) | undefined;
}

function attachLightDismissFallback(dialog: HTMLDialogElement | null): () => void {
  if (!dialog || typeof window === 'undefined' || 'closedBy' in HTMLDialogElement.prototype) {
    return () => {};
  }

  let pressedOutside = false;

  const isOutside = (event: PointerEvent): boolean => {
    const rect = dialog.getBoundingClientRect();
    return (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    );
  };

  const handlePointerDown = (event: PointerEvent) => {
    pressedOutside = isOutside(event);
  };

  const handlePointerUp = (event: PointerEvent) => {
    if (pressedOutside && isOutside(event)) {
      dialog.close();
    }
    pressedOutside = false;
  };

  dialog.addEventListener('pointerdown', handlePointerDown);
  dialog.addEventListener('pointerup', handlePointerUp);

  return () => {
    dialog.removeEventListener('pointerdown', handlePointerDown);
    dialog.removeEventListener('pointerup', handlePointerUp);
  };
}

export function TransactionDetailDrawer({
  transaction,
  displayNameLookup,
  onClose,
  onRequestDismissFlag,
  renderAttachReceiptSlot,
  renderAdminActionsSlot,
}: TransactionDetailDrawerProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const headingId = useId();

  const [receiptUrl, setReceiptUrl] = useState<string | null>(null);
  const [isLoadingReceipt, setIsLoadingReceipt] = useState(false);
  const [receiptError, setReceiptError] = useState<string | null>(null);

  useEffect(() => {
    return attachLightDismissFallback(dialogRef.current);
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }

    // Strictly reset any previously minted signed URL whenever selection changes.
    setReceiptUrl(null);
    setReceiptError(null);
    setIsLoadingReceipt(false);

    if (transaction) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [transaction]);

  function handleCloseClick() {
    const dialog = dialogRef.current;
    if (dialog?.open) {
      dialog.close();
    } else {
      onClose();
    }
  }

  async function handleViewReceipt() {
    if (!transaction?.receipt_storage_path || isLoadingReceipt) {
      return;
    }

    setReceiptUrl(null);
    setReceiptError(null);
    setIsLoadingReceipt(true);

    try {
      const supabase = getBrowserSupabaseClient();
      const { data, error } = await supabase.storage
        .from('receipts')
        .createSignedUrl(transaction.receipt_storage_path, SIGNED_URL_TTL_SECONDS);

      if (error || !data?.signedUrl) {
        throw new Error(error?.message ?? 'Signed URL unavailable');
      }

      setReceiptUrl(data.signedUrl);
    } catch {
      setReceiptError('Could not load the receipt photo. Please try again.');
    } finally {
      setIsLoadingReceipt(false);
    }
  }

  const rowState = transaction ? getTransactionRowState(transaction) : null;

  return (
    <dialog
      ref={dialogRef}
      className="admin-drawer-dialog"
      aria-labelledby={headingId}
      {...({ closedby: 'any' } as Record<string, string>)}
      onClose={() => {
        if (dialogRef.current) {
          dialogRef.current.returnValue = '';
        }
        setReceiptUrl(null);
        setReceiptError(null);
        setIsLoadingReceipt(false);
        onClose();
      }}
      data-testid="admin-transaction-detail-drawer"
    >
      <div className="admin-drawer-panel">
        <header className="admin-drawer-header">
          <div className="admin-drawer-title-group">
            <p className="eyebrow">Ledger Entry</p>
            <h1 id={headingId} className="admin-dialog-title">
              Transaction Details
            </h1>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={handleCloseClick}
            data-testid="drawer-close-button"
          >
            Close
          </button>
        </header>

        {transaction && rowState ? (
          <div className="admin-drawer-body">
            {/* Amount & Status Banner */}
            <div className={`detail-amount-banner admin-detail-banner--${rowState}`}>
              <div className="admin-detail-banner-top">
                <span className="detail-tile-label">{formatTransactionType(transaction.type)}</span>
                <div className="admin-status-pills">
                  {rowState === 'deleted' ? (
                    <span
                      className="role-badge role-badge--revoked"
                      data-testid="drawer-status-deleted"
                    >
                      Soft-Deleted
                    </span>
                  ) : rowState === 'flagged' ? (
                    <span
                      className="role-badge role-badge--pending"
                      data-testid="drawer-status-flagged"
                    >
                      Flagged
                    </span>
                  ) : (
                    <span
                      className="role-badge role-badge--active"
                      data-testid="drawer-status-active"
                    >
                      Active
                    </span>
                  )}
                  <span className="code-pill" data-testid="drawer-version">
                    v{transaction.version}
                  </span>
                </div>
              </div>
              <p
                className={`detail-amount-value ledger-card-amount--${transaction.type}${
                  rowState === 'deleted' ? ' admin-amount-deleted' : ''
                }`}
                data-testid="drawer-amount"
              >
                {formatSignedLedgerAmount(transaction.type, transaction.amount_paise)}
              </p>
            </div>

            {/* Soft-Delete Details Alert */}
            {transaction.deleted_at ? (
              <section
                className="alert alert-error"
                aria-label="Soft-delete details"
                data-testid="drawer-delete-details"
              >
                <strong>Soft-Deleted Entry</strong>
                <p>
                  <strong>Reason:</strong>{' '}
                  <span data-testid="drawer-delete-reason">
                    {transaction.delete_reason?.trim() || 'No reason recorded'}
                  </span>
                </p>
                <p className="field-hint">
                  Deleted by {resolveDisplayName(transaction.deleted_by, displayNameLookup)} on{' '}
                  {formatIstTimestamp(transaction.deleted_at)}
                </p>
              </section>
            ) : null}

            {/* Flagged Details Alert + 1-Click Dismiss */}
            {transaction.is_flagged ? (
              <section
                className="alert alert-warning"
                aria-label="Flag details"
                data-testid="drawer-flag-details"
              >
                <strong>Flagged for Admin Review</strong>
                <p>
                  <strong>Flag Note:</strong>{' '}
                  <span data-testid="drawer-flag-note">
                    {transaction.flag_note?.trim() || 'Marked for Admin review'}
                  </span>
                </p>
                <p className="field-hint">
                  Flagged by{' '}
                  <span data-testid="drawer-flagged-by">
                    {resolveDisplayName(transaction.flagged_by, displayNameLookup)}
                  </span>{' '}
                  on {formatIstTimestamp(transaction.flagged_at)}
                </p>
                {transaction.deleted_at === null ? (
                  <div className="actions-row">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => onRequestDismissFlag(transaction)}
                      data-testid="drawer-dismiss-flag-button"
                    >
                      Dismiss Flag
                    </button>
                  </div>
                ) : null}
              </section>
            ) : null}

            {/* Core Metadata */}
            <dl className="detail-meta-list">
              <div className="detail-meta-row">
                <dt>Transaction Date (IST)</dt>
                <dd>{formatLedgerDateIst(transaction.transaction_date)}</dd>
              </div>

              <div className="detail-meta-row">
                <dt>Description</dt>
                <dd data-testid="drawer-description">{transaction.description}</dd>
              </div>

              {transaction.type === 'transfer' ? (
                <div className="detail-meta-row">
                  <dt>Transfer Direction</dt>
                  <dd>
                    {formatTransferDirection(transaction.transfer_direction) ?? 'Internal Transfer'}
                  </dd>
                </div>
              ) : (
                <>
                  <div className="detail-meta-row">
                    <dt>Category</dt>
                    <dd>{transaction.category_name ?? 'Uncategorized'}</dd>
                  </div>
                  <div className="detail-meta-row">
                    <dt>Payment Mode</dt>
                    <dd>{formatPaymentMode(transaction.payment_mode) ?? '—'}</dd>
                  </div>
                </>
              )}

              <div className="detail-meta-row">
                <dt>Recorded by</dt>
                <dd data-testid="drawer-recorded-by">
                  {resolveDisplayName(transaction.created_by, displayNameLookup)}
                </dd>
              </div>

              <div className="detail-meta-row">
                <dt>Created at</dt>
                <dd>{formatIstTimestamp(transaction.created_at)}</dd>
              </div>

              <div className="detail-meta-row">
                <dt>Last Updated by</dt>
                <dd>{resolveDisplayName(transaction.updated_by, displayNameLookup)}</dd>
              </div>

              <div className="detail-meta-row">
                <dt>Updated at</dt>
                <dd>{formatIstTimestamp(transaction.updated_at)}</dd>
              </div>
            </dl>

            {/* Maintenance Allocations */}
            {transaction.allocations.length > 0 ? (
              <section className="detail-allocations-box" aria-label="Maintenance allocations">
                <h2 className="detail-section-heading">Maintenance Allocations</h2>
                <ul className="detail-allocations-list">
                  {transaction.allocations.map((alloc) => (
                    <li key={alloc.id} className="detail-allocation-row">
                      <span>
                        Flat {alloc.flat_number} · {formatAllocationMonthLabel(alloc.billing_month)}
                      </span>
                      <strong className="tabular-amount">
                        {formatPaiseToInr(alloc.amount_paise)}
                      </strong>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            {/* Strictly Lazy 300s Signed-URL Receipt Viewer */}
            <section className="admin-receipt-section" aria-label="Receipt attachment">
              <h2 className="detail-section-heading">Receipt Attachment</h2>
              {transaction.receipt_storage_path !== null ? (
                <div className="admin-receipt-viewer">
                  {!receiptUrl ? (
                    <button
                      type="button"
                      className="btn btn-primary btn-full"
                      onClick={() => void handleViewReceipt()}
                      disabled={isLoadingReceipt}
                      data-testid="admin-view-receipt-button"
                    >
                      {isLoadingReceipt ? 'Loading Receipt...' : 'View Receipt'}
                    </button>
                  ) : (
                    <div className="admin-receipt-preview-box">
                      <img
                        src={receiptUrl}
                        alt={`Receipt for ${transaction.description}`}
                        className="receipt-lightbox-image"
                        data-testid="admin-receipt-image"
                        onError={() => {
                          setReceiptUrl(null);
                          setReceiptError(
                            'Receipt image could not be displayed. Please try again.',
                          );
                        }}
                      />
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => setReceiptUrl(null)}
                        data-testid="admin-hide-receipt-button"
                      >
                        Hide Receipt
                      </button>
                    </div>
                  )}

                  {receiptError ? (
                    <div
                      className="alert alert-error"
                      role="alert"
                      data-testid="admin-receipt-error"
                    >
                      {receiptError}
                    </div>
                  ) : null}
                </div>
              ) : transaction.deleted_at === null && renderAttachReceiptSlot ? (
                renderAttachReceiptSlot(transaction)
              ) : (
                <p className="field-hint" data-testid="admin-no-receipt-note">
                  No receipt photo attached to this entry.
                </p>
              )}
            </section>

            {/* Audit Trail Deep-Link (WEB-15) */}
            <div className="actions-row">
              <Link
                href={buildAuditTrailHref({
                  entity_type: 'transaction',
                  entity_id: transaction.id,
                })}
                className="btn btn-secondary btn-sm"
                data-testid="drawer-audit-trail-link"
              >
                View Audit Trail
              </Link>
            </div>

            {/* WEB-10 / WEB-11 Extension Point */}
            {renderAdminActionsSlot ? (
              <footer className="admin-drawer-footer">{renderAdminActionsSlot(transaction)}</footer>
            ) : null}
          </div>
        ) : null}
      </div>
    </dialog>
  );
}
