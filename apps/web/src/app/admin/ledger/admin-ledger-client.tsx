'use client';

import type { LedgerFilter, PaymentMode, TransactionType } from '@repo/shared';
import { useRouter } from 'next/navigation';
import {
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useId,
  useRef,
  useState,
} from 'react';
import {
  AppendReceiptControl,
  type AttachedReceiptPatch,
} from '@/app/admin/ledger/append-receipt-control';
import { DismissFlagDialog } from '@/app/admin/ledger/dismiss-flag-dialog';
import { EditTransactionDialog } from '@/app/admin/ledger/edit-transaction-dialog';
import { FlagTransactionDialog } from '@/app/admin/ledger/flag-transaction-dialog';
import { ManualEntryDialog } from '@/app/admin/ledger/manual-entry-dialog';
import { RestoreTransactionDialog } from '@/app/admin/ledger/restore-transaction-dialog';
import { SoftDeleteTransactionDialog } from '@/app/admin/ledger/soft-delete-transaction-dialog';
import { TransactionDetailDrawer } from '@/app/admin/ledger/transaction-detail-drawer';
import {
  MaintenanceRefundDialog,
  type MaintenanceRefundSuccessPayload,
} from '@/components/maintenance-refund-dialog';
import {
  type AdminLedgerFilterDraft,
  countActiveAdminLedgerFilters,
  EMPTY_ADMIN_LEDGER_FILTER_DRAFT,
  FLAGGED_QUEUE_SELECT,
  formatIstTimestamp,
  getTransactionRowState,
  parseFlaggedTransactions,
  serializeAdminLedgerFilter,
} from '@/lib/admin/ledger';
import type { AdminLedgerSettings } from '@/lib/admin/manual-entry';
import {
  isMaintenanceRefundTransaction,
  MAINTENANCE_REFUND_EDIT_LOCK_MESSAGE,
} from '@/lib/admin/transaction-mutations';
import {
  formatAllocationMonthLabel,
  formatLedgerDateIst,
  formatLedgerEntrySubtitle,
  formatPaymentMode,
  formatSignedLedgerAmount,
  formatTransactionType,
  type LedgerCategoryOption,
  type LedgerCursor,
  type LedgerFlatOption,
  type LedgerItemDto,
  type LedgerPageDto,
  mergeLedgerItems,
  parseLedgerPage,
  resolveDisplayName,
} from '@/lib/member/ledger';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

type LedgerTabId = 'all' | 'flagged';

interface AdminLedgerClientProps {
  initialPage: LedgerPageDto;
  initialFlaggedItems: LedgerItemDto[];
  displayNameLookup: Readonly<Record<string, string>>;
  categories: readonly LedgerCategoryOption[];
  flats: readonly LedgerFlatOption[];
  settings: AdminLedgerSettings;
  currentUserId: string;
  /** Clean WEB-10 extension point for the "Add Entry" primary button. */
  renderHeaderActions?: (() => ReactNode) | undefined;
  /** Clean WEB-10 extension point for post-save "Attach Receipt" inside the Detail Drawer. */
  renderAttachReceiptSlot?: ((transaction: LedgerItemDto) => ReactNode) | undefined;
  /** Clean WEB-10/WEB-11 extension point for Edit / Soft-Delete / Restore inside the Detail Drawer. */
  renderAdminActionsSlot?: ((transaction: LedgerItemDto) => ReactNode) | undefined;
}

const LEDGER_PAGE_SIZE = 25;

export function AdminLedgerClient({
  initialPage,
  initialFlaggedItems,
  displayNameLookup,
  categories,
  flats,
  settings,
  currentUserId,
  renderHeaderActions,
  renderAttachReceiptSlot,
  renderAdminActionsSlot,
}: AdminLedgerClientProps) {
  const router = useRouter();

  const [activeTab, setActiveTab] = useState<LedgerTabId>('all');

  // All Ledger state
  const [items, setItems] = useState<LedgerItemDto[]>(initialPage.items);
  const [nextCursor, setNextCursor] = useState<LedgerCursor | null>(initialPage.next_cursor);
  const [hasMore, setHasMore] = useState<boolean>(initialPage.has_more);
  const [activeFilters, setActiveFilters] = useState<LedgerFilter>({});
  const [filterDraft, setFilterDraft] = useState<AdminLedgerFilterDraft>(
    EMPTY_ADMIN_LEDGER_FILTER_DRAFT,
  );
  const [filterValidationError, setFilterValidationError] = useState<string | null>(null);
  const [isLoadingLedger, setIsLoadingLedger] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);

  // Flagged Queue state (ordered strictly `flagged_at DESC`)
  const [flaggedItems, setFlaggedItems] = useState<LedgerItemDto[]>(initialFlaggedItems);
  const [isLoadingFlagged, setIsLoadingFlagged] = useState(false);

  // Feedback & modal/drawer selection state
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [selectedTransaction, setSelectedTransaction] = useState<LedgerItemDto | null>(null);
  const [dismissTarget, setDismissTarget] = useState<LedgerItemDto | null>(null);
  const [editTarget, setEditTarget] = useState<LedgerItemDto | null>(null);
  const [softDeleteTarget, setSoftDeleteTarget] = useState<LedgerItemDto | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<LedgerItemDto | null>(null);
  const [flagTarget, setFlagTarget] = useState<LedgerItemDto | null>(null);
  const [isManualEntryOpen, setIsManualEntryOpen] = useState(false);
  const [isRefundDialogOpen, setIsRefundDialogOpen] = useState(false);

  const allTabRef = useRef<HTMLButtonElement | null>(null);
  const flaggedTabRef = useRef<HTMLButtonElement | null>(null);

  const allTabId = useId();
  const flaggedTabId = useId();
  const ledgerTableCaptionId = useId();
  const flaggedTableCaptionId = useId();

  const fetchAllLedgerFirstPage = useCallback(async (filtersToUse: LedgerFilter) => {
    setIsLoadingLedger(true);
    setErrorMessage(null);

    try {
      const supabase = getBrowserSupabaseClient();
      const { data, error } = await supabase.rpc('get_ledger_page', {
        p_filters: filtersToUse,
        p_cursor: null,
        p_limit: LEDGER_PAGE_SIZE,
      });

      if (error) {
        throw new Error(error.message);
      }

      const page = parseLedgerPage(data);
      setItems(page.items);
      setNextCursor(page.next_cursor);
      setHasMore(page.has_more);
      return page.items;
    } catch {
      setErrorMessage('Could not load ledger entries. Showing the last loaded results.');
      return null;
    } finally {
      setIsLoadingLedger(false);
    }
  }, []);

  const fetchFlaggedQueue = useCallback(async () => {
    setIsLoadingFlagged(true);
    setErrorMessage(null);

    try {
      const supabase = getBrowserSupabaseClient();
      const { data, error } = await supabase
        .from('transactions')
        .select(FLAGGED_QUEUE_SELECT)
        .is('deleted_at', null)
        .eq('is_flagged', true)
        .order('flagged_at', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false })
        .order('id', { ascending: false });

      if (error) {
        throw new Error(error.message);
      }

      const parsed = parseFlaggedTransactions(data);
      setFlaggedItems(parsed);
      return parsed;
    } catch {
      setErrorMessage('Could not load the Flagged Queue. Please try refreshing.');
      return null;
    } finally {
      setIsLoadingFlagged(false);
    }
  }, []);

  const refreshAllData = useCallback(async () => {
    const [freshLedger] = await Promise.all([
      fetchAllLedgerFirstPage(activeFilters),
      fetchFlaggedQueue(),
    ]);

    if (selectedTransaction && freshLedger) {
      const updated = freshLedger.find((row) => row.id === selectedTransaction.id) ?? null;
      setSelectedTransaction(updated);
    }

    router.refresh();
  }, [activeFilters, fetchAllLedgerFirstPage, fetchFlaggedQueue, router, selectedTransaction]);

  async function handleLoadMore() {
    if (!hasMore || !nextCursor || isLoadingMore || isLoadingLedger) {
      return;
    }

    setIsLoadingMore(true);
    setErrorMessage(null);

    try {
      const supabase = getBrowserSupabaseClient();
      const { data, error } = await supabase.rpc('get_ledger_page', {
        p_filters: activeFilters,
        p_cursor: nextCursor,
        p_limit: LEDGER_PAGE_SIZE,
      });

      if (error) {
        throw new Error(error.message);
      }

      const page = parseLedgerPage(data);
      setItems((prev) => mergeLedgerItems(prev, page.items));
      setNextCursor(page.next_cursor);
      setHasMore(page.has_more);
    } catch {
      setErrorMessage('Could not load more ledger entries. Please try again.');
    } finally {
      setIsLoadingMore(false);
    }
  }

  async function handleApplyFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = serializeAdminLedgerFilter(filterDraft);
    if (!parsed.ok) {
      setFilterValidationError(parsed.error);
      return;
    }

    setFilterValidationError(null);
    setSuccessMessage(null);
    setActiveFilters(parsed.filter);
    setNextCursor(null);
    await fetchAllLedgerFirstPage(parsed.filter);
  }

  async function handleClearFilters() {
    setFilterDraft(EMPTY_ADMIN_LEDGER_FILTER_DRAFT);
    setFilterValidationError(null);
    setSuccessMessage(null);
    setActiveFilters({});
    setNextCursor(null);
    await fetchAllLedgerFirstPage({});
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const tabs: Array<{ id: LedgerTabId; ref: typeof allTabRef }> = [
      { id: 'all', ref: allTabRef },
      { id: 'flagged', ref: flaggedTabRef },
    ];
    const currentIndex = tabs.findIndex((t) => t.id === activeTab);
    if (currentIndex === -1) {
      return;
    }

    let nextIndex: number;
    if (event.key === 'ArrowRight') {
      nextIndex = (currentIndex + 1) % tabs.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = tabs.length - 1;
    } else {
      return;
    }

    event.preventDefault();
    const nextTab = tabs[nextIndex];
    if (nextTab) {
      setActiveTab(nextTab.id);
      nextTab.ref.current?.focus();
    }
  }

  async function handleFlagDismissed(transactionId: string) {
    setDismissTarget(null);
    setNextCursor(null);
    setSuccessMessage('Flag dismissed and logged in the audit trail.');
    if (selectedTransaction?.id === transactionId) {
      setSelectedTransaction(null);
    }
    await Promise.all([fetchAllLedgerFirstPage(activeFilters), fetchFlaggedQueue()]);
    router.refresh();
  }

  async function handleTransactionEdited(transactionId: string) {
    setEditTarget(null);
    setNextCursor(null);
    setSuccessMessage('Transaction updated and logged in the audit trail.');
    const [freshLedger] = await Promise.all([
      fetchAllLedgerFirstPage(activeFilters),
      fetchFlaggedQueue(),
    ]);
    if (selectedTransaction?.id === transactionId) {
      const updated = freshLedger?.find((row) => row.id === transactionId) ?? null;
      setSelectedTransaction(updated);
    }
    router.refresh();
  }

  async function handleTransactionSoftDeleted(transactionId: string) {
    setSoftDeleteTarget(null);
    setNextCursor(null);
    setSuccessMessage('Transaction soft-deleted and logged in the audit trail.');
    const [freshLedger] = await Promise.all([
      fetchAllLedgerFirstPage(activeFilters),
      fetchFlaggedQueue(),
    ]);
    if (selectedTransaction?.id === transactionId) {
      const updated = freshLedger?.find((row) => row.id === transactionId) ?? null;
      setSelectedTransaction(updated);
    }
    router.refresh();
  }

  async function handleTransactionRestored(transactionId: string) {
    setRestoreTarget(null);
    setNextCursor(null);
    setSuccessMessage('Transaction restored to the active ledger and logged in the audit trail.');
    const [freshLedger] = await Promise.all([
      fetchAllLedgerFirstPage(activeFilters),
      fetchFlaggedQueue(),
    ]);
    if (selectedTransaction?.id === transactionId) {
      const updated = freshLedger?.find((row) => row.id === transactionId) ?? null;
      setSelectedTransaction(updated);
    }
    router.refresh();
  }

  async function handleTransactionFlagged(transactionId: string) {
    setFlagTarget(null);
    setNextCursor(null);
    setSuccessMessage('Transaction flagged for review and added to the Flagged Queue.');
    const [freshLedger] = await Promise.all([
      fetchAllLedgerFirstPage(activeFilters),
      fetchFlaggedQueue(),
    ]);
    if (selectedTransaction?.id === transactionId) {
      const updated = freshLedger?.find((row) => row.id === transactionId) ?? null;
      setSelectedTransaction(updated);
    }
    router.refresh();
  }

  async function handleManualEntryCreated(result: { transactionId: string; isDuplicate: boolean }) {
    setIsManualEntryOpen(false);
    setSuccessMessage(
      result.isDuplicate
        ? 'Transaction already recorded (duplicate submission prevented).'
        : 'Transaction saved to the society ledger.',
    );
    await Promise.all([fetchAllLedgerFirstPage(activeFilters), fetchFlaggedQueue()]);
    router.refresh();
  }

  async function handleRefundCreated(result: MaintenanceRefundSuccessPayload) {
    setIsRefundDialogOpen(false);
    setSuccessMessage(
      result.isDuplicate
        ? 'Maintenance refund already recorded (duplicate submission prevented).'
        : 'Maintenance refund recorded in the society ledger and audit trail.',
    );
    await Promise.all([fetchAllLedgerFirstPage(activeFilters), fetchFlaggedQueue()]);
    router.refresh();
  }

  async function handleReceiptAttached(patch: AttachedReceiptPatch) {
    setSuccessMessage('Receipt photo attached and logged in the audit trail.');
    setSelectedTransaction((prev) =>
      prev && prev.id === patch.id
        ? {
            ...prev,
            receipt_storage_path: patch.receipt_storage_path,
            version: patch.version,
            updated_at: patch.updated_at,
            updated_by: currentUserId,
          }
        : prev,
    );
    const [freshLedger] = await Promise.all([
      fetchAllLedgerFirstPage(activeFilters),
      fetchFlaggedQueue(),
    ]);
    if (freshLedger) {
      const updated = freshLedger.find((row) => row.id === patch.id);
      if (updated) {
        setSelectedTransaction(updated);
      }
    }
    router.refresh();
  }

  const effectiveHeaderActions =
    renderHeaderActions ??
    (() => (
      <button
        type="button"
        className="btn btn-primary btn-sm"
        onClick={() => {
          setSuccessMessage(null);
          setErrorMessage(null);
          setIsManualEntryOpen(true);
        }}
        data-testid="admin-add-entry-button"
      >
        + Add Entry
      </button>
    ));

  const effectiveAttachReceiptSlot =
    renderAttachReceiptSlot ??
    ((tx: LedgerItemDto) => (
      <AppendReceiptControl
        transaction={tx}
        currentUserId={currentUserId}
        onReceiptAttached={handleReceiptAttached}
        onReloadRequired={refreshAllData}
      />
    ));

  const effectiveAdminActionsSlot =
    renderAdminActionsSlot ??
    ((tx: LedgerItemDto) => {
      if (tx.deleted_at !== null && tx.deleted_at !== undefined) {
        return (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => setRestoreTarget(tx)}
            data-testid="drawer-restore-button"
          >
            Restore Transaction
          </button>
        );
      }

      const isRefundLocked = isMaintenanceRefundTransaction(tx);

      return (
        <>
          {isRefundLocked ? (
            <p className="field-hint" data-testid="drawer-refund-edit-lock-note">
              {MAINTENANCE_REFUND_EDIT_LOCK_MESSAGE}
            </p>
          ) : null}
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setEditTarget(tx)}
            disabled={isRefundLocked}
            title={isRefundLocked ? MAINTENANCE_REFUND_EDIT_LOCK_MESSAGE : undefined}
            data-testid="drawer-edit-button"
          >
            Edit
          </button>
          {!tx.is_flagged ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setFlagTarget(tx)}
              data-testid="drawer-flag-button"
            >
              Flag
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-danger-outline btn-sm"
            onClick={() => setSoftDeleteTarget(tx)}
            data-testid="drawer-soft-delete-button"
          >
            Soft-Delete
          </button>
        </>
      );
    });

  const activeFilterCount = countActiveAdminLedgerFilters(activeFilters);

  return (
    <div className="admin-page-stack">
      <section className="card">
        <div className="admin-maintenance-header-row">
          <div className="card-header">
            <p className="eyebrow">Governance Ledger</p>
            <h1>Admin Ledger &amp; Flagged Queue</h1>
            <p className="lead">
              Cursor-paginated society ledger with soft-delete audit visibility, lazy 300s receipt
              inspection, and 1-click flag resolution.
            </p>
          </div>

          <div className="admin-maintenance-header-actions">
            {effectiveHeaderActions()}
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                setSuccessMessage(null);
                setErrorMessage(null);
                setIsRefundDialogOpen(true);
              }}
              data-testid="admin-issue-refund-button"
            >
              Issue Refund
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void refreshAllData()}
              disabled={isLoadingLedger || isLoadingFlagged}
              data-testid="admin-ledger-refresh-button"
            >
              {isLoadingLedger || isLoadingFlagged ? 'Refreshing...' : 'Refresh'}
            </button>
          </div>
        </div>

        {/* Accessible Tabs (modern-web-guidance: tabs) */}
        <div
          role="tablist"
          aria-label="Ledger views"
          className="admin-tablist"
          onKeyDown={handleTabKeyDown}
        >
          <button
            ref={allTabRef}
            type="button"
            role="tab"
            id={allTabId}
            aria-selected={activeTab === 'all'}
            tabIndex={activeTab === 'all' ? 0 : -1}
            className="admin-tab"
            onClick={() => setActiveTab('all')}
            data-testid="tab-all-ledger"
          >
            <span>All Ledger</span>
            <span className="count-pill">
              {items.length}
              {hasMore ? '+' : ''}
            </span>
          </button>

          <button
            ref={flaggedTabRef}
            type="button"
            role="tab"
            id={flaggedTabId}
            aria-selected={activeTab === 'flagged'}
            tabIndex={activeTab === 'flagged' ? 0 : -1}
            className="admin-tab"
            onClick={() => setActiveTab('flagged')}
            data-testid="tab-flagged-queue"
          >
            <span>Flagged Queue</span>
            <span
              className={`admin-pending-badge ${
                flaggedItems.length > 0
                  ? 'admin-pending-badge--active'
                  : 'admin-pending-badge--zero'
              }`}
              data-testid="tab-flagged-count"
            >
              {flaggedItems.length}
            </span>
          </button>
        </div>

        {successMessage ? (
          <div className="alert alert-success" role="status" data-testid="admin-ledger-success">
            {successMessage}
          </div>
        ) : null}

        {errorMessage ? (
          <div className="alert alert-error" role="alert" data-testid="admin-ledger-error">
            {errorMessage}
          </div>
        ) : null}

        {/* TAB PANEL 1: ALL LEDGER */}
        <div
          role="tabpanel"
          aria-labelledby={allTabId}
          hidden={activeTab !== 'all'}
          data-testid="panel-all-ledger"
        >
          <div className="admin-tab-panel-body">
            {/* Full LedgerFilterSchema Filter Form */}
            <form
              className="admin-ledger-filter-bar"
              onSubmit={(event) => void handleApplyFilters(event)}
              data-testid="admin-ledger-filter-form"
            >
              <div className="field">
                <label htmlFor="admin-filter-search" className="field-label">
                  Search description
                </label>
                <input
                  id="admin-filter-search"
                  type="search"
                  className="field-input"
                  maxLength={100}
                  placeholder="e.g. Water tanker, Flat 101"
                  value={filterDraft.search}
                  onChange={(event) =>
                    setFilterDraft((prev) => ({ ...prev, search: event.target.value }))
                  }
                  data-testid="admin-filter-search"
                />
              </div>

              <div className="field">
                <label htmlFor="admin-filter-date-from" className="field-label">
                  Date from
                </label>
                <input
                  id="admin-filter-date-from"
                  type="date"
                  className="field-input"
                  value={filterDraft.date_from}
                  onChange={(event) =>
                    setFilterDraft((prev) => ({ ...prev, date_from: event.target.value }))
                  }
                  data-testid="admin-filter-date-from"
                />
              </div>

              <div className="field">
                <label htmlFor="admin-filter-date-to" className="field-label">
                  Date to
                </label>
                <input
                  id="admin-filter-date-to"
                  type="date"
                  className="field-input"
                  value={filterDraft.date_to}
                  onChange={(event) =>
                    setFilterDraft((prev) => ({ ...prev, date_to: event.target.value }))
                  }
                  data-testid="admin-filter-date-to"
                />
              </div>

              <div className="field">
                <label htmlFor="admin-filter-type" className="field-label">
                  Type
                </label>
                <select
                  id="admin-filter-type"
                  className="field-input"
                  value={filterDraft.type}
                  onChange={(event) =>
                    setFilterDraft((prev) => ({
                      ...prev,
                      type: event.target.value as '' | TransactionType,
                    }))
                  }
                  data-testid="admin-filter-type"
                >
                  <option value="">All types</option>
                  <option value="credit">Credit</option>
                  <option value="debit">Debit</option>
                  <option value="transfer">Transfer</option>
                </select>
              </div>

              <div className="field">
                <label htmlFor="admin-filter-mode" className="field-label">
                  Payment mode
                </label>
                <select
                  id="admin-filter-mode"
                  className="field-input"
                  value={filterDraft.payment_mode}
                  onChange={(event) =>
                    setFilterDraft((prev) => ({
                      ...prev,
                      payment_mode: event.target.value as '' | PaymentMode,
                    }))
                  }
                  data-testid="admin-filter-mode"
                >
                  <option value="">All modes</option>
                  <option value="cash">Cash</option>
                  <option value="upi_bank">UPI / Bank</option>
                </select>
              </div>

              <div className="field">
                <label htmlFor="admin-filter-category" className="field-label">
                  Category
                </label>
                <select
                  id="admin-filter-category"
                  className="field-input"
                  value={filterDraft.category_id}
                  onChange={(event) =>
                    setFilterDraft((prev) => ({ ...prev, category_id: event.target.value }))
                  }
                  data-testid="admin-filter-category"
                >
                  <option value="">All categories</option>
                  {categories.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.name}
                      {cat.is_active ? '' : ' (Retired)'}
                    </option>
                  ))}
                </select>
              </div>

              <div className="field">
                <label htmlFor="admin-filter-flat" className="field-label">
                  Flat
                </label>
                <select
                  id="admin-filter-flat"
                  className="field-input"
                  value={filterDraft.flat_id}
                  onChange={(event) =>
                    setFilterDraft((prev) => ({ ...prev, flat_id: event.target.value }))
                  }
                  data-testid="admin-filter-flat"
                >
                  <option value="">All flats</option>
                  {flats.map((flat) => (
                    <option key={flat.id} value={flat.id}>
                      Flat {flat.flat_number} — {flat.resident_name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="admin-ledger-filter-toggles">
                <label className="checkbox-field">
                  <input
                    type="checkbox"
                    checked={filterDraft.is_flagged}
                    onChange={(event) =>
                      setFilterDraft((prev) => ({ ...prev, is_flagged: event.target.checked }))
                    }
                    data-testid="admin-filter-flagged-only"
                  />
                  <span>Flagged only</span>
                </label>

                <label className="checkbox-field">
                  <input
                    type="checkbox"
                    checked={filterDraft.include_deleted}
                    onChange={(event) =>
                      setFilterDraft((prev) => ({
                        ...prev,
                        include_deleted: event.target.checked,
                      }))
                    }
                    data-testid="admin-filter-include-deleted"
                  />
                  <span>Include soft-deleted</span>
                </label>
              </div>

              {filterValidationError ? (
                <div
                  className="alert alert-error admin-ledger-filter-fullrow"
                  role="alert"
                  data-testid="admin-filter-validation-error"
                >
                  {filterValidationError}
                </div>
              ) : null}

              <div className="admin-ledger-filter-actions">
                <span className="field-hint" data-testid="admin-active-filter-summary">
                  {activeFilterCount > 0
                    ? `${activeFilterCount} ${activeFilterCount === 1 ? 'filter' : 'filters'} active`
                    : 'Showing all active transactions'}
                </span>

                <div className="table-actions">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void handleClearFilters()}
                    disabled={isLoadingLedger}
                    data-testid="admin-filter-clear-button"
                  >
                    Clear Filters
                  </button>
                  <button
                    type="submit"
                    className="btn btn-primary btn-sm"
                    disabled={isLoadingLedger}
                    data-testid="admin-filter-apply-button"
                  >
                    {isLoadingLedger ? 'Applying...' : 'Apply Filters'}
                  </button>
                </div>
              </div>
            </form>

            {/* All Ledger Table */}
            <div
              tabIndex={0}
              role="region"
              aria-labelledby={ledgerTableCaptionId}
              className="table-wrapper"
            >
              <table className="admin-table admin-ledger-table" data-testid="admin-ledger-table">
                <caption id={ledgerTableCaptionId} className="visually-hidden">
                  Admin cursor-paginated transaction ledger
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Date</th>
                    <th scope="col">Entry &amp; Details</th>
                    <th scope="col">Mode / Type</th>
                    <th scope="col">Amount</th>
                    <th scope="col">Status</th>
                    <th scope="col">Recorded By</th>
                    <th scope="col">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {items.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="admin-empty-table-cell">
                        {activeFilterCount > 0
                          ? 'No transactions match your current filters.'
                          : 'No transactions recorded yet.'}
                      </td>
                    </tr>
                  ) : (
                    items.map((item) => {
                      const rowState = getTransactionRowState(item);
                      const subtitle = formatLedgerEntrySubtitle(item);
                      const paymentModeLabel = formatPaymentMode(item.payment_mode);
                      const signedAmount = formatSignedLedgerAmount(item.type, item.amount_paise);

                      return (
                        <tr
                          key={item.id}
                          className={`admin-ledger-row admin-ledger-row--${rowState}`}
                          data-testid={`admin-ledger-row-${item.id}`}
                          data-row-state={rowState}
                        >
                          <th scope="row" className="tabular-amount">
                            {formatLedgerDateIst(item.transaction_date)}
                          </th>

                          <td data-label="Entry & Details">
                            <div className="admin-ledger-entry-cell">
                              <p
                                className={`admin-ledger-description${
                                  rowState === 'deleted' ? ' admin-text-deleted' : ''
                                }`}
                              >
                                {item.description}
                              </p>
                              <div className="ledger-card-meta">
                                <span className="ledger-pill ledger-pill--category">
                                  {subtitle}
                                </span>
                                {item.receipt_storage_path !== null ? (
                                  <span
                                    className="ledger-pill ledger-pill--receipt"
                                    data-testid={`admin-receipt-badge-${item.id}`}
                                  >
                                    Receipt
                                  </span>
                                ) : null}
                              </div>

                              {item.allocations.length > 0 ? (
                                <div className="ledger-allocation-chips">
                                  {item.allocations.map((alloc) => (
                                    <span key={alloc.id} className="ledger-allocation-chip">
                                      Flat {alloc.flat_number} ·{' '}
                                      {formatAllocationMonthLabel(alloc.billing_month)}
                                    </span>
                                  ))}
                                </div>
                              ) : null}

                              {rowState === 'flagged' && item.flag_note ? (
                                <p
                                  className="admin-row-note admin-row-note--flagged"
                                  data-testid={`admin-flag-note-preview-${item.id}`}
                                >
                                  Flag: {item.flag_note}
                                </p>
                              ) : null}

                              {rowState === 'deleted' ? (
                                <p
                                  className="admin-row-note admin-row-note--deleted"
                                  data-testid={`admin-delete-reason-${item.id}`}
                                >
                                  Delete reason:{' '}
                                  {item.delete_reason?.trim() || 'No reason recorded'}
                                </p>
                              ) : null}
                            </div>
                          </td>

                          <td data-label="Mode / Type">
                            <div className="admin-status-override-cell">
                              <span>{formatTransactionType(item.type)}</span>
                              {paymentModeLabel ? (
                                <span className="field-hint">{paymentModeLabel}</span>
                              ) : null}
                            </div>
                          </td>

                          <td data-label="Amount">
                            <span
                              className={`tabular-amount ledger-card-amount--${item.type}${
                                rowState === 'deleted' ? ' admin-text-deleted' : ''
                              }`}
                            >
                              {signedAmount}
                            </span>
                          </td>

                          <td data-label="Status">
                            {rowState === 'deleted' ? (
                              <span
                                className="role-badge role-badge--revoked"
                                data-testid={`admin-status-badge-${item.id}`}
                              >
                                Deleted
                              </span>
                            ) : rowState === 'flagged' ? (
                              <span
                                className="role-badge role-badge--pending"
                                data-testid={`admin-status-badge-${item.id}`}
                              >
                                Flagged
                              </span>
                            ) : (
                              <span
                                className="role-badge role-badge--active"
                                data-testid={`admin-status-badge-${item.id}`}
                              >
                                Active
                              </span>
                            )}
                          </td>

                          <td data-label="Recorded By">
                            {resolveDisplayName(item.created_by, displayNameLookup)}
                          </td>

                          <td data-label="Actions">
                            <div className="table-actions">
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => setSelectedTransaction(item)}
                                data-testid={`admin-view-details-${item.id}`}
                              >
                                Details
                              </button>
                              {rowState === 'deleted' ? (
                                <button
                                  type="button"
                                  className="btn btn-primary btn-sm"
                                  onClick={() => setRestoreTarget(item)}
                                  data-testid={`admin-restore-${item.id}`}
                                >
                                  Restore
                                </button>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    onClick={() => setEditTarget(item)}
                                    disabled={isMaintenanceRefundTransaction(item)}
                                    title={
                                      isMaintenanceRefundTransaction(item)
                                        ? MAINTENANCE_REFUND_EDIT_LOCK_MESSAGE
                                        : undefined
                                    }
                                    data-testid={`admin-edit-${item.id}`}
                                  >
                                    Edit
                                  </button>
                                  {rowState === 'flagged' ? (
                                    <button
                                      type="button"
                                      className="btn btn-primary btn-sm"
                                      onClick={() => setDismissTarget(item)}
                                      data-testid={`admin-dismiss-flag-${item.id}`}
                                    >
                                      Dismiss Flag
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      className="btn btn-secondary btn-sm"
                                      onClick={() => setFlagTarget(item)}
                                      data-testid={`admin-flag-${item.id}`}
                                    >
                                      Flag
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className="btn btn-danger-outline btn-sm"
                                    onClick={() => setSoftDeleteTarget(item)}
                                    data-testid={`admin-soft-delete-${item.id}`}
                                  >
                                    Delete
                                  </button>
                                </>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            {hasMore ? (
              <div className="ledger-load-more-row">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void handleLoadMore()}
                  disabled={isLoadingMore}
                  data-testid="admin-ledger-load-more"
                >
                  {isLoadingMore ? 'Loading more...' : 'Load More'}
                </button>
              </div>
            ) : null}
          </div>
        </div>

        {/* TAB PANEL 2: FLAGGED QUEUE */}
        <div
          role="tabpanel"
          aria-labelledby={flaggedTabId}
          hidden={activeTab !== 'flagged'}
          data-testid="panel-flagged-queue"
        >
          <div className="admin-tab-panel-body">
            <div className="admin-flagged-queue-header">
              <p className="lead">
                Active flagged entries ordered newest flag first (<code>flagged_at DESC</code>).
              </p>
            </div>

            <div
              tabIndex={0}
              role="region"
              aria-labelledby={flaggedTableCaptionId}
              className="table-wrapper"
            >
              <table className="admin-table admin-ledger-table" data-testid="flagged-queue-table">
                <caption id={flaggedTableCaptionId} className="visually-hidden">
                  Flagged transactions awaiting admin review, ordered by flagged time descending
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Flagged At (IST)</th>
                    <th scope="col">Entry &amp; Flag Note</th>
                    <th scope="col">Amount</th>
                    <th scope="col">Flagged By</th>
                    <th scope="col">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {flaggedItems.length === 0 ? (
                    <tr>
                      <td
                        colSpan={5}
                        className="admin-empty-table-cell"
                        data-testid="flagged-queue-empty"
                      >
                        All clear — no flagged transactions awaiting review.
                      </td>
                    </tr>
                  ) : (
                    flaggedItems.map((item) => {
                      const subtitle = formatLedgerEntrySubtitle(item);
                      const signedAmount = formatSignedLedgerAmount(item.type, item.amount_paise);

                      return (
                        <tr
                          key={item.id}
                          className="admin-ledger-row admin-ledger-row--flagged"
                          data-testid={`flagged-queue-row-${item.id}`}
                          data-flagged-tx-id={item.id}
                        >
                          <th scope="row" className="tabular-amount">
                            <div className="admin-status-override-cell">
                              <span>{formatIstTimestamp(item.flagged_at)}</span>
                              <span className="field-hint">
                                Tx Date: {formatLedgerDateIst(item.transaction_date)}
                              </span>
                            </div>
                          </th>

                          <td data-label="Entry & Flag Note">
                            <div className="admin-ledger-entry-cell">
                              <p className="admin-ledger-description">{item.description}</p>
                              <div className="ledger-card-meta">
                                <span className="ledger-pill ledger-pill--category">
                                  {subtitle}
                                </span>
                                {item.receipt_storage_path !== null ? (
                                  <span className="ledger-pill ledger-pill--receipt">Receipt</span>
                                ) : null}
                              </div>
                              <p
                                className="admin-row-note admin-row-note--flagged"
                                data-testid={`flagged-queue-note-${item.id}`}
                              >
                                {item.flag_note?.trim() || 'Marked for Admin review'}
                              </p>
                            </div>
                          </td>

                          <td data-label="Amount">
                            <span className={`tabular-amount ledger-card-amount--${item.type}`}>
                              {signedAmount}
                            </span>
                          </td>

                          <td data-label="Flagged By">
                            {resolveDisplayName(item.flagged_by, displayNameLookup)}
                          </td>

                          <td data-label="Actions">
                            <div className="table-actions">
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => setSelectedTransaction(item)}
                                data-testid={`flagged-view-details-${item.id}`}
                              >
                                Details
                              </button>
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                onClick={() => setDismissTarget(item)}
                                data-testid={`flagged-dismiss-button-${item.id}`}
                              >
                                Dismiss Flag
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </section>

      {/* Transaction Detail Slide-Over Drawer (<dialog>) */}
      <TransactionDetailDrawer
        transaction={selectedTransaction}
        displayNameLookup={displayNameLookup}
        onClose={() => setSelectedTransaction(null)}
        onRequestDismissFlag={(tx) => setDismissTarget(tx)}
        renderAttachReceiptSlot={effectiveAttachReceiptSlot}
        renderAdminActionsSlot={effectiveAdminActionsSlot}
      />

      {/* 1-Click Dismiss Flag Modal (<dialog>) */}
      <DismissFlagDialog
        transaction={dismissTarget}
        displayNameLookup={displayNameLookup}
        onClose={() => setDismissTarget(null)}
        onDismissed={handleFlagDismissed}
        onReloadRequired={refreshAllData}
      />

      {/* Admin Audited Edit Transaction Modal (<dialog>) */}
      <EditTransactionDialog
        transaction={editTarget}
        settings={settings}
        categories={categories}
        flats={flats}
        onClose={() => setEditTarget(null)}
        onUpdated={handleTransactionEdited}
        onReloadRequired={refreshAllData}
      />

      {/* Admin Audited Soft-Delete Transaction Modal (<dialog>) */}
      <SoftDeleteTransactionDialog
        transaction={softDeleteTarget}
        onClose={() => setSoftDeleteTarget(null)}
        onDeleted={handleTransactionSoftDeleted}
        onReloadRequired={refreshAllData}
      />

      {/* Admin Audited Restore Transaction Modal (<dialog>) */}
      <RestoreTransactionDialog
        transaction={restoreTarget}
        displayNameLookup={displayNameLookup}
        onClose={() => setRestoreTarget(null)}
        onRestored={handleTransactionRestored}
        onReloadRequired={refreshAllData}
      />

      {/* Admin Flag Transaction Modal (<dialog>) */}
      <FlagTransactionDialog
        transaction={flagTarget}
        onClose={() => setFlagTarget(null)}
        onFlagged={handleTransactionFlagged}
        onReloadRequired={refreshAllData}
      />

      {/* Admin Backdated Manual Entry Modal (<dialog>) */}
      <ManualEntryDialog
        isOpen={isManualEntryOpen}
        currentUserId={currentUserId}
        settings={settings}
        categories={categories}
        flats={flats}
        onClose={() => setIsManualEntryOpen(false)}
        onCreated={handleManualEntryCreated}
      />

      {/* Admin Maintenance Refund Modal (<dialog>) */}
      <MaintenanceRefundDialog
        open={isRefundDialogOpen}
        onClose={() => setIsRefundDialogOpen(false)}
        flats={flats}
        openingBalanceDate={settings.opening_balance_date}
        highAmountWarningPaise={settings.high_amount_warning_paise}
        onSuccess={handleRefundCreated}
      />
    </div>
  );
}
