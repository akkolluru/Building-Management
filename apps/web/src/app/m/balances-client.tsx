'use client';

import { formatPaiseToInr, type LiveBalancesDto } from '@repo/shared';
import Link from 'next/link';
import { type TouchEvent, useCallback, useEffect, useRef, useState } from 'react';
import {
  buildNegativeBucketWarnings,
  formatAsOfDateIst,
  formatUpdatedTimeIst,
  parseLiveBalances,
} from '@/lib/member/balances';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

interface BalancesClientProps {
  initialBalances: LiveBalancesDto;
  initialFetchedAtIso: string;
}

const PULL_THRESHOLD_PX = 64;
const PULL_MAX_PX = 96;
const FOCUS_REFRESH_DEBOUNCE_MS = 1500;

export function BalancesClient({ initialBalances, initialFetchedAtIso }: BalancesClientProps) {
  const [balances, setBalances] = useState<LiveBalancesDto>(initialBalances);
  const [updatedAtIso, setUpdatedAtIso] = useState<string>(initialFetchedAtIso);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [pullDistancePx, setPullDistancePx] = useState(0);

  const isRefreshingRef = useRef(false);
  const lastFocusRefreshRef = useRef(0);
  const touchStartYRef = useRef<number | null>(null);

  const refreshBalances = useCallback(async (source: 'manual' | 'pull' | 'auto') => {
    if (isRefreshingRef.current) {
      return;
    }

    isRefreshingRef.current = true;
    setIsRefreshing(true);
    setErrorMessage(null);

    try {
      const supabase = getBrowserSupabaseClient();
      const { data, error } = await supabase.rpc('get_live_balances');
      if (error) {
        throw new Error(error.message);
      }

      const nextBalances = parseLiveBalances(data);
      const now = new Date();
      setBalances(nextBalances);
      setUpdatedAtIso(now.toISOString());

      if (source !== 'auto') {
        setStatusMessage(`Balances refreshed at ${formatUpdatedTimeIst(now)}.`);
      }
    } catch {
      setErrorMessage('Could not refresh live balances. Showing the last loaded values.');
    } finally {
      isRefreshingRef.current = false;
      setIsRefreshing(false);
    }
  }, []);

  // Automatically refresh balances when returning to the tab or PWA window (strictly network-only).
  useEffect(() => {
    const triggerDebouncedRefresh = () => {
      const now = Date.now();
      if (now - lastFocusRefreshRef.current < FOCUS_REFRESH_DEBOUNCE_MS) {
        return;
      }
      lastFocusRefreshRef.current = now;
      void refreshBalances('auto');
    };

    const handleFocus = () => {
      triggerDebouncedRefresh();
    };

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
  }, [refreshBalances]);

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
      void refreshBalances('pull');
    }
  }

  const warnings = buildNegativeBucketWarnings(balances);
  const asOfLabel = formatAsOfDateIst(balances.as_of_date);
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
          {pullDistancePx >= PULL_THRESHOLD_PX ? 'Release to refresh balances' : 'Pull to refresh'}
        </div>
      ) : null}

      <div className="balances-header-row">
        <div className="balances-header-meta">
          <h1>Live Balances</h1>
          <p className="balances-as-of">As of {asOfLabel} (IST)</p>
          <p className="balances-updated" data-testid="balances-updated-at">
            Updated {updatedLabel}
          </p>
        </div>

        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => void refreshBalances('manual')}
          disabled={isRefreshing}
        >
          {isRefreshing ? 'Refreshing...' : 'Refresh'}
        </button>
      </div>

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

      {warnings.map((warning) => (
        <div
          key={warning.bucket}
          className="alert alert-warning"
          role="alert"
          data-testid={`negative-${warning.bucket}-warning`}
        >
          <strong>Negative balance warning:</strong> {warning.message}
        </div>
      ))}

      <section className="balance-card balance-card--total" aria-label="Total Balance">
        <span className="balance-card-label">Total Balance</span>
        <p
          className={`balance-card-amount balance-card-amount--hero${
            balances.total_paise < 0 ? ' balance-card-amount--negative' : ''
          }`}
          data-testid="balance-total"
        >
          {formatPaiseToInr(balances.total_paise)}
        </p>
        <p className="balance-card-caption">Cash in Hand + Bank / UPI combined</p>
      </section>

      <div className="balance-buckets-grid">
        <section
          className={`balance-card${
            balances.has_negative_cash || balances.cash_paise < 0 ? ' balance-card--warning' : ''
          }`}
          aria-label="Cash in Hand"
        >
          <span className="balance-card-label">Cash in Hand</span>
          <p
            className={`balance-card-amount${
              balances.has_negative_cash || balances.cash_paise < 0
                ? ' balance-card-amount--negative'
                : ''
            }`}
            data-testid="balance-cash"
          >
            {formatPaiseToInr(balances.cash_paise)}
          </p>
          <p className="balance-card-caption">Physical cash held by Treasurer</p>
        </section>

        <section
          className={`balance-card${
            balances.has_negative_bank || balances.bank_paise < 0 ? ' balance-card--warning' : ''
          }`}
          aria-label="Bank and UPI"
        >
          <span className="balance-card-label">Bank / UPI</span>
          <p
            className={`balance-card-amount${
              balances.has_negative_bank || balances.bank_paise < 0
                ? ' balance-card-amount--negative'
                : ''
            }`}
            data-testid="balance-bank"
          >
            {formatPaiseToInr(balances.bank_paise)}
          </p>
          <p className="balance-card-caption">Apartment bank &amp; UPI account</p>
        </section>
      </div>

      <section className="quick-jump-section" aria-labelledby="quick-jump-heading">
        <h2 id="quick-jump-heading" className="quick-jump-heading">
          Quick Access
        </h2>
        <div className="quick-jump-grid">
          <Link href="/m/ledger" className="quick-jump-card">
            <span className="quick-jump-title">View Ledger</span>
            <span className="quick-jump-subtitle">
              Browse active receipts, expenses, and internal transfers
            </span>
          </Link>

          <Link href="/m/maintenance" className="quick-jump-card">
            <span className="quick-jump-title">20-Flat Maintenance</span>
            <span className="quick-jump-subtitle">
              Check monthly maintenance status and pending dues
            </span>
          </Link>
        </div>
      </section>
    </div>
  );
}
