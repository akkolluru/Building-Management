'use client';

import {
  formatPaiseToInr,
  type PaymentMode,
  SIGNED_URL_TTL_SECONDS,
  type TransactionType,
} from '@repo/shared';
import {
  type FormEvent,
  type TouchEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { formatUpdatedTimeIst } from '@/lib/member/balances';
import {
  countActiveLedgerFilters,
  EMPTY_LEDGER_FILTER_DRAFT,
  formatAllocationMonthLabel,
  formatLedgerDateIst,
  formatLedgerEntrySubtitle,
  formatPaymentMode,
  formatSignedLedgerAmount,
  formatTransactionType,
  formatTransferDirection,
  type LedgerCategoryOption,
  type LedgerCursor,
  type LedgerFilterDraft,
  type LedgerFlatOption,
  type LedgerItemDto,
  type LedgerPageDto,
  type MemberLedgerFilter,
  mergeLedgerItems,
  parseLedgerPage,
  resolveDisplayName,
  serializeMemberLedgerFilter,
} from '@/lib/member/ledger';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

interface LedgerClientProps {
  initialPage: LedgerPageDto;
  displayNameLookup: Record<string, string>;
  categories: LedgerCategoryOption[];
  flats: LedgerFlatOption[];
  initialFetchedAtIso: string;
}

const LEDGER_PAGE_SIZE = 25;
const PULL_THRESHOLD_PX = 64;
const PULL_MAX_PX = 96;
const FOCUS_REFRESH_DEBOUNCE_MS = 1500;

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

export function LedgerClient({
  initialPage,
  displayNameLookup,
  categories,
  flats,
  initialFetchedAtIso,
}: LedgerClientProps) {
  const [items, setItems] = useState<LedgerItemDto[]>(initialPage.items);
  const [nextCursor, setNextCursor] = useState<LedgerCursor | null>(initialPage.next_cursor);
  const [hasMore, setHasMore] = useState<boolean>(initialPage.has_more);
  const [updatedAtIso, setUpdatedAtIso] = useState<string>(initialFetchedAtIso);

  const [activeFilters, setActiveFilters] = useState<MemberLedgerFilter>({});
  const [filterDraft, setFilterDraft] = useState<LedgerFilterDraft>(EMPTY_LEDGER_FILTER_DRAFT);
  const [filterValidationError, setFilterValidationError] = useState<string | null>(null);

  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [pullDistancePx, setPullDistancePx] = useState(0);

  const [selectedItem, setSelectedItem] = useState<LedgerItemDto | null>(null);
  const [receiptUrl, setReceiptUrl] = useState<string | null>(null);
  const [isLoadingReceipt, setIsLoadingReceipt] = useState(false);
  const [receiptError, setReceiptError] = useState<string | null>(null);

  const filterDialogRef = useRef<HTMLDialogElement | null>(null);
  const detailDialogRef = useRef<HTMLDialogElement | null>(null);
  const receiptDialogRef = useRef<HTMLDialogElement | null>(null);

  const isRefreshingRef = useRef(false);
  const activeFiltersRef = useRef<MemberLedgerFilter>(activeFilters);
  const lastFocusRefreshRef = useRef(0);
  const touchStartYRef = useRef<number | null>(null);

  const filterHeadingId = useId();
  const detailHeadingId = useId();
  const receiptHeadingId = useId();

  useEffect(() => {
    activeFiltersRef.current = activeFilters;
  }, [activeFilters]);

  useEffect(() => {
    const cleanups = [
      attachLightDismissFallback(filterDialogRef.current),
      attachLightDismissFallback(detailDialogRef.current),
      attachLightDismissFallback(receiptDialogRef.current),
    ];
    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }, []);

  const fetchFirstPage = useCallback(
    async (filtersToUse: MemberLedgerFilter, source: 'manual' | 'pull' | 'auto' | 'filter') => {
      if (isRefreshingRef.current) {
        return;
      }

      isRefreshingRef.current = true;
      setIsRefreshing(true);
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
        const now = new Date();
        setItems(page.items);
        setNextCursor(page.next_cursor);
        setHasMore(page.has_more);
        setUpdatedAtIso(now.toISOString());

        if (source !== 'auto') {
          setStatusMessage(
            `Ledger updated at ${formatUpdatedTimeIst(now)} (${page.items.length} entries loaded).`,
          );
        }
      } catch {
        setErrorMessage('Could not load ledger entries. Showing the last loaded results.');
      } finally {
        isRefreshingRef.current = false;
        setIsRefreshing(false);
      }
    },
    [],
  );

  // Debounced window-focus & visibility refresh (strictly network-only).
  useEffect(() => {
    const triggerDebouncedRefresh = () => {
      const now = Date.now();
      if (now - lastFocusRefreshRef.current < FOCUS_REFRESH_DEBOUNCE_MS) {
        return;
      }
      lastFocusRefreshRef.current = now;
      void fetchFirstPage(activeFiltersRef.current, 'auto');
    };

    const handleFocus = () => triggerDebouncedRefresh();
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        triggerDebouncedRefresh();
      }
    };

    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [fetchFirstPage]);

  async function handleLoadMore() {
    if (!hasMore || !nextCursor || isLoadingMore || isRefreshingRef.current) {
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
      setStatusMessage(`Loaded ${page.items.length} more ledger entries.`);
    } catch {
      setErrorMessage('Could not load additional ledger entries. Please try again.');
    } finally {
      setIsLoadingMore(false);
    }
  }

  function openFilterDialog() {
    setFilterValidationError(null);
    const dialog = filterDialogRef.current;
    if (dialog && !dialog.open) {
      dialog.showModal();
    }
  }

  function closeFilterDialog() {
    const dialog = filterDialogRef.current;
    if (dialog?.open) {
      dialog.close();
    }
  }

  async function handleApplyFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = serializeMemberLedgerFilter(filterDraft);
    if (!parsed.ok) {
      setFilterValidationError(parsed.error);
      return;
    }

    setFilterValidationError(null);
    setActiveFilters(parsed.filter);
    activeFiltersRef.current = parsed.filter;
    closeFilterDialog();
    await fetchFirstPage(parsed.filter, 'filter');
  }

  async function handleClearFilters() {
    setFilterDraft(EMPTY_LEDGER_FILTER_DRAFT);
    setFilterValidationError(null);
    setActiveFilters({});
    activeFiltersRef.current = {};
    closeFilterDialog();
    await fetchFirstPage({}, 'filter');
  }

  function openDetailDialog(item: LedgerItemDto) {
    setSelectedItem(item);
    setReceiptUrl(null);
    setReceiptError(null);
    const dialog = detailDialogRef.current;
    if (dialog && !dialog.open) {
      dialog.showModal();
    }
  }

  function closeDetailDialog() {
    const dialog = detailDialogRef.current;
    if (dialog?.open) {
      dialog.close();
    }
  }

  async function handleViewReceipt() {
    if (!selectedItem?.receipt_storage_path) {
      return;
    }

    setReceiptUrl(null);
    setReceiptError(null);
    setIsLoadingReceipt(true);

    const dialog = receiptDialogRef.current;
    if (dialog && !dialog.open) {
      dialog.showModal();
    }

    try {
      const supabase = getBrowserSupabaseClient();
      const { data, error } = await supabase.storage
        .from('receipts')
        .createSignedUrl(selectedItem.receipt_storage_path, SIGNED_URL_TTL_SECONDS);

      if (error || !data?.signedUrl) {
        throw new Error(error?.message ?? 'Signed URL unavailable');
      }

      setReceiptUrl(data.signedUrl);
    } catch {
      setReceiptError('Could not load the receipt photo. Please close and try again.');
    } finally {
      setIsLoadingReceipt(false);
    }
  }

  function closeReceiptDialog() {
    const dialog = receiptDialogRef.current;
    if (dialog?.open) {
      dialog.close();
    }
  }

  function handleTouchStart(event: TouchEvent<HTMLDivElement>) {
    if (window.scrollY > 0 || isRefreshingRef.current) {
      touchStartYRef.current = null;
      return;
    }
    const firstTouch = event.touches[0];
    touchStartYRef.current = firstTouch ? firstTouch.clientY : null;
  }

  function handleTouchMove(event: TouchEvent<HTMLDivElement>) {
    if (touchStartYRef.current === null || window.scrollY > 0) {
      return;
    }
    const firstTouch = event.touches[0];
    if (!firstTouch) {
      return;
    }
    const delta = firstTouch.clientY - touchStartYRef.current;
    if (delta > 0) {
      setPullDistancePx(Math.min(delta, PULL_MAX_PX));
    } else {
      setPullDistancePx(0);
    }
  }

  function handleTouchEnd() {
    if (touchStartYRef.current === null) {
      return;
    }
    const shouldRefresh = pullDistancePx >= PULL_THRESHOLD_PX;
    touchStartYRef.current = null;
    setPullDistancePx(0);
    if (shouldRefresh) {
      void fetchFirstPage(activeFiltersRef.current, 'pull');
    }
  }

  const activeFilterCount = countActiveLedgerFilters(activeFilters);
  const updatedLabel = formatUpdatedTimeIst(new Date(updatedAtIso));

  return (
    <div
      className="member-page-stack"
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchEnd}
    >
      {pullDistancePx > 12 ? (
        <div className="pull-indicator" aria-hidden="true">
          {pullDistancePx >= PULL_THRESHOLD_PX ? 'Release to refresh ledger' : 'Pull to refresh'}
        </div>
      ) : null}

      <div className="balances-header-row">
        <div className="balances-header-meta">
          <h1>Transaction Ledger</h1>
          <p className="balances-updated" data-testid="ledger-updated-at">
            Updated {updatedLabel}
          </p>
        </div>

        <div className="ledger-toolbar-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={openFilterDialog}
            data-testid="open-filters-button"
          >
            Filters
            {activeFilterCount > 0 ? (
              <span className="filter-count-badge" data-testid="active-filter-count">
                {activeFilterCount}
              </span>
            ) : null}
          </button>

          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void fetchFirstPage(activeFilters, 'manual')}
            disabled={isRefreshing}
          >
            {isRefreshing ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>
      </div>

      {activeFilterCount > 0 ? (
        <div className="ledger-active-filters-bar">
          <span className="ledger-active-filters-summary">
            {activeFilterCount} {activeFilterCount === 1 ? 'filter' : 'filters'} active
          </span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void handleClearFilters()}
          >
            Clear Filters
          </button>
        </div>
      ) : null}

      {statusMessage ? (
        <p className="visually-hidden" role="status">
          {statusMessage}
        </p>
      ) : null}

      {errorMessage ? (
        <div className="alert alert-error" role="alert">
          {errorMessage}
        </div>
      ) : null}

      {items.length === 0 ? (
        <section className="card ledger-empty-state" aria-label="Empty ledger">
          <h2>No transactions found</h2>
          <p className="lead">
            {activeFilterCount > 0
              ? 'No active transactions match your current filters.'
              : 'Active apartment credits, expenses, and transfers will appear here.'}
          </p>
          {activeFilterCount > 0 ? (
            <div className="actions-row">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void handleClearFilters()}
              >
                Clear Filters
              </button>
            </div>
          ) : null}
        </section>
      ) : (
        <ul className="ledger-list" data-testid="ledger-list">
          {items.map((item) => {
            const paymentModeLabel = formatPaymentMode(item.payment_mode);
            const subtitle = formatLedgerEntrySubtitle(item);
            const signedAmount = formatSignedLedgerAmount(item.type, item.amount_paise);

            return (
              <li key={item.id} className="ledger-list-item">
                <button
                  type="button"
                  className="ledger-card"
                  onClick={() => openDetailDialog(item)}
                  data-testid={`ledger-item-${item.id}`}
                >
                  <div className="ledger-card-top">
                    <span className="ledger-card-date">
                      {formatLedgerDateIst(item.transaction_date)}
                    </span>
                    <span className={`ledger-card-amount ledger-card-amount--${item.type}`}>
                      {signedAmount}
                    </span>
                  </div>

                  <p className="ledger-card-description">{item.description}</p>

                  <div className="ledger-card-meta">
                    <span className="ledger-pill ledger-pill--category">{subtitle}</span>

                    {paymentModeLabel ? (
                      <span className="ledger-pill ledger-pill--mode">{paymentModeLabel}</span>
                    ) : null}

                    {item.is_flagged ? (
                      <span className="ledger-pill ledger-pill--flagged">Flagged</span>
                    ) : null}

                    {item.receipt_storage_path !== null ? (
                      <span
                        className="ledger-pill ledger-pill--receipt"
                        data-testid={`receipt-indicator-${item.id}`}
                      >
                        <svg
                          aria-hidden="true"
                          viewBox="0 0 20 20"
                          className="ledger-inline-icon"
                          fill="none"
                        >
                          <path
                            d="M5 3.5h10a1 1 0 0 1 1 1v12l-2-1.5-2 1.5-2-1.5-2 1.5-2-1.5-2 1.5v-12a1 1 0 0 1 1-1Z"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinejoin="round"
                          />
                          <path
                            d="M7.5 7.5h5M7.5 10.5h3.5"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinecap="round"
                          />
                        </svg>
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
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {hasMore ? (
        <div className="ledger-load-more-row">
          <button
            type="button"
            className="btn btn-secondary btn-full"
            onClick={() => void handleLoadMore()}
            disabled={isLoadingMore}
            data-testid="load-more-button"
          >
            {isLoadingMore ? 'Loading more...' : 'Load More'}
          </button>
        </div>
      ) : null}

      {/* Filter Drawer (<dialog>) */}
      <dialog
        ref={filterDialogRef}
        className="member-dialog"
        aria-labelledby={filterHeadingId}
        {...({ closedby: 'any' } as Record<string, string>)}
        data-testid="ledger-filter-dialog"
      >
        <div className="member-dialog-panel">
          <header className="member-dialog-header">
            <h1 id={filterHeadingId} className="member-dialog-title">
              Filter Ledger
            </h1>
            <button type="button" className="btn btn-secondary btn-sm" onClick={closeFilterDialog}>
              Close
            </button>
          </header>

          {filterValidationError ? (
            <div className="alert alert-error" role="alert" data-testid="filter-validation-error">
              {filterValidationError}
            </div>
          ) : null}

          <form className="form-stack" onSubmit={(event) => void handleApplyFilters(event)}>
            <div className="field">
              <label htmlFor="filter-search" className="field-label">
                Search description
              </label>
              <input
                id="filter-search"
                type="search"
                className="field-input"
                maxLength={100}
                placeholder="e.g. Water tanker, Flat 101"
                value={filterDraft.search}
                onChange={(event) =>
                  setFilterDraft((prev) => ({ ...prev, search: event.target.value }))
                }
              />
            </div>

            <div className="field">
              <label htmlFor="filter-month" className="field-label">
                Month
              </label>
              <input
                id="filter-month"
                type="month"
                className="field-input"
                value={filterDraft.month}
                onChange={(event) =>
                  setFilterDraft((prev) => ({ ...prev, month: event.target.value }))
                }
              />
            </div>

            <div className="filter-date-row">
              <div className="field">
                <label htmlFor="filter-date-from" className="field-label">
                  Date from
                </label>
                <input
                  id="filter-date-from"
                  type="date"
                  className="field-input"
                  value={filterDraft.date_from}
                  onChange={(event) =>
                    setFilterDraft((prev) => ({ ...prev, date_from: event.target.value }))
                  }
                />
              </div>

              <div className="field">
                <label htmlFor="filter-date-to" className="field-label">
                  Date to
                </label>
                <input
                  id="filter-date-to"
                  type="date"
                  className="field-input"
                  value={filterDraft.date_to}
                  onChange={(event) =>
                    setFilterDraft((prev) => ({ ...prev, date_to: event.target.value }))
                  }
                />
              </div>
            </div>

            <div className="filter-date-row">
              <div className="field">
                <label htmlFor="filter-type" className="field-label">
                  Type
                </label>
                <select
                  id="filter-type"
                  className="field-input"
                  value={filterDraft.type}
                  onChange={(event) =>
                    setFilterDraft((prev) => ({
                      ...prev,
                      type: event.target.value as '' | TransactionType,
                    }))
                  }
                >
                  <option value="">All types</option>
                  <option value="credit">Credit</option>
                  <option value="debit">Debit</option>
                  <option value="transfer">Transfer</option>
                </select>
              </div>

              <div className="field">
                <label htmlFor="filter-mode" className="field-label">
                  Payment mode
                </label>
                <select
                  id="filter-mode"
                  className="field-input"
                  value={filterDraft.payment_mode}
                  onChange={(event) =>
                    setFilterDraft((prev) => ({
                      ...prev,
                      payment_mode: event.target.value as '' | PaymentMode,
                    }))
                  }
                >
                  <option value="">All modes</option>
                  <option value="cash">Cash</option>
                  <option value="upi_bank">UPI / Bank</option>
                </select>
              </div>
            </div>

            <div className="field">
              <label htmlFor="filter-category" className="field-label">
                Category
              </label>
              <select
                id="filter-category"
                className="field-input"
                value={filterDraft.category_id}
                onChange={(event) =>
                  setFilterDraft((prev) => ({ ...prev, category_id: event.target.value }))
                }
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
              <label htmlFor="filter-flat" className="field-label">
                Flat
              </label>
              <select
                id="filter-flat"
                className="field-input"
                value={filterDraft.flat_id}
                onChange={(event) =>
                  setFilterDraft((prev) => ({ ...prev, flat_id: event.target.value }))
                }
              >
                <option value="">All flats</option>
                {flats.map((flat) => (
                  <option key={flat.id} value={flat.id}>
                    Flat {flat.flat_number} — {flat.resident_name}
                  </option>
                ))}
              </select>
            </div>

            <label className="checkbox-field">
              <input
                type="checkbox"
                checked={filterDraft.is_flagged}
                onChange={(event) =>
                  setFilterDraft((prev) => ({ ...prev, is_flagged: event.target.checked }))
                }
              />
              <span>Flagged entries only</span>
            </label>

            <div className="admin-dialog-footer">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void handleClearFilters()}
              >
                Clear Filters
              </button>
              <button type="submit" className="btn btn-primary" data-testid="apply-filters-button">
                Apply Filters
              </button>
            </div>
          </form>
        </div>
      </dialog>

      {/* Transaction Detail Sheet (<dialog>) */}
      <dialog
        ref={detailDialogRef}
        className="member-dialog"
        aria-labelledby={detailHeadingId}
        {...({ closedby: 'any' } as Record<string, string>)}
        onClose={() => {
          setSelectedItem(null);
          setReceiptUrl(null);
          setReceiptError(null);
        }}
        data-testid="ledger-detail-dialog"
      >
        <div className="member-dialog-panel">
          <header className="member-dialog-header">
            <h1 id={detailHeadingId} className="member-dialog-title">
              Transaction Details
            </h1>
            <button type="button" className="btn btn-secondary btn-sm" onClick={closeDetailDialog}>
              Close
            </button>
          </header>

          {selectedItem ? (
            <div className="detail-sheet-body">
              <div className="detail-amount-banner">
                <span className="detail-tile-label">
                  {formatTransactionType(selectedItem.type)}
                </span>
                <p
                  className={`detail-amount-value ledger-card-amount--${selectedItem.type}`}
                  data-testid="detail-amount"
                >
                  {formatSignedLedgerAmount(selectedItem.type, selectedItem.amount_paise)}
                </p>
              </div>

              <dl className="detail-meta-list">
                <div className="detail-meta-row">
                  <dt>Date (IST)</dt>
                  <dd>{formatLedgerDateIst(selectedItem.transaction_date)}</dd>
                </div>

                <div className="detail-meta-row">
                  <dt>Description</dt>
                  <dd>{selectedItem.description}</dd>
                </div>

                {selectedItem.type === 'transfer' ? (
                  <div className="detail-meta-row">
                    <dt>Transfer Direction</dt>
                    <dd>
                      {formatTransferDirection(selectedItem.transfer_direction) ??
                        'Internal Transfer'}
                    </dd>
                  </div>
                ) : (
                  <>
                    <div className="detail-meta-row">
                      <dt>Category</dt>
                      <dd>{selectedItem.category_name ?? 'Uncategorized'}</dd>
                    </div>
                    <div className="detail-meta-row">
                      <dt>Payment Mode</dt>
                      <dd>{formatPaymentMode(selectedItem.payment_mode) ?? '—'}</dd>
                    </div>
                  </>
                )}

                <div className="detail-meta-row">
                  <dt>Recorded by</dt>
                  <dd data-testid="detail-recorded-by">
                    {resolveDisplayName(selectedItem.created_by, displayNameLookup)}
                  </dd>
                </div>

                {selectedItem.is_flagged ? (
                  <>
                    <div className="detail-meta-row">
                      <dt>Flagged by</dt>
                      <dd data-testid="detail-flagged-by">
                        {resolveDisplayName(selectedItem.flagged_by, displayNameLookup)}
                      </dd>
                    </div>
                    <div className="detail-meta-row">
                      <dt>Flag note</dt>
                      <dd data-testid="detail-flag-note">
                        {selectedItem.flag_note?.trim() || 'Marked for Admin review'}
                      </dd>
                    </div>
                  </>
                ) : null}
              </dl>

              {selectedItem.allocations.length > 0 ? (
                <section className="detail-allocations-box" aria-label="Maintenance allocations">
                  <h2 className="detail-section-heading">Maintenance Allocations</h2>
                  <ul className="detail-allocations-list">
                    {selectedItem.allocations.map((alloc) => (
                      <li key={alloc.id} className="detail-allocation-row">
                        <span>
                          Flat {alloc.flat_number} ·{' '}
                          {formatAllocationMonthLabel(alloc.billing_month)}
                        </span>
                        <strong>{formatPaiseToInr(alloc.amount_paise)}</strong>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}

              {selectedItem.receipt_storage_path !== null ? (
                <div className="detail-receipt-cta">
                  <button
                    type="button"
                    className="btn btn-primary btn-full"
                    onClick={() => void handleViewReceipt()}
                    data-testid="view-receipt-button"
                  >
                    View Receipt
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </dialog>

      {/* Lazy On-Demand Receipt Lightbox (<dialog>) */}
      <dialog
        ref={receiptDialogRef}
        className="member-dialog member-dialog--lightbox"
        aria-labelledby={receiptHeadingId}
        {...({ closedby: 'any' } as Record<string, string>)}
        onClose={() => {
          setReceiptUrl(null);
          setReceiptError(null);
          setIsLoadingReceipt(false);
        }}
        data-testid="receipt-lightbox-dialog"
      >
        <div className="member-dialog-panel">
          <header className="member-dialog-header">
            <h1 id={receiptHeadingId} className="member-dialog-title">
              Receipt Photo
            </h1>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={closeReceiptDialog}
              data-testid="close-receipt-button"
            >
              Close
            </button>
          </header>

          <div className="receipt-lightbox-body">
            {isLoadingReceipt ? (
              <p className="lead" role="status">
                Loading receipt photo...
              </p>
            ) : null}

            {receiptError ? (
              <div className="alert alert-error" role="alert">
                {receiptError}
              </div>
            ) : null}

            {!isLoadingReceipt && !receiptError && receiptUrl ? (
              <img
                src={receiptUrl}
                alt={
                  selectedItem
                    ? `Receipt for ${selectedItem.description}`
                    : 'Transaction receipt photo'
                }
                className="receipt-lightbox-image"
                data-testid="receipt-lightbox-image"
                onError={() =>
                  setReceiptError('Receipt image could not be displayed. Please try again.')
                }
              />
            ) : null}
          </div>
        </div>
      </dialog>
    </div>
  );
}
