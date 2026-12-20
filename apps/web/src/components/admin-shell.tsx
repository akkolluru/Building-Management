'use client';

import type { UserRow } from '@repo/shared';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';
import { SignOutButton } from '@/components/sign-out-button';

interface AdminShellProps {
  profile: Pick<UserRow, 'full_name' | 'email' | 'role'>;
  pendingCount: number;
  flaggedCount: number;
  children: ReactNode;
}

const ROADMAP_MODULES: ReadonlyArray<{ label: string; sprint: string }> = [];

const CONFIG_NAV_ITEMS: ReadonlyArray<{ label: string; href: string }> = [
  { label: 'Settings', href: '/admin/config/settings' },
  { label: 'Flats', href: '/admin/config/flats' },
  { label: 'Categories', href: '/admin/config/categories' },
  { label: 'App Release', href: '/admin/config/release' },
];

function isRouteActive(pathname: string, href: string): boolean {
  if (href === '/admin') {
    return pathname === '/admin';
  }
  return pathname === href || pathname.startsWith(`${href}/`);
}

export function AdminShell({ profile, pendingCount, flaggedCount, children }: AdminShellProps) {
  const pathname = usePathname();
  const router = useRouter();
  const sidebarId = useId();
  const navGroupHeadingId = useId();
  const configGroupHeadingId = useId();
  const roadmapHeadingId = useId();

  const [isDrawerOpen, setIsDrawerOpen] = useState(false);

  const sidebarRef = useRef<HTMLElement>(null);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const lastRefreshAtRef = useRef(0);
  const isDesktopRef = useRef(true);

  const displayName = profile.full_name.trim() || profile.email;
  const isOverviewActive = isRouteActive(pathname, '/admin');
  const isLedgerActive = isRouteActive(pathname, '/admin/ledger');
  const isMaintenanceActive = isRouteActive(pathname, '/admin/maintenance');
  const isUsersActive = isRouteActive(pathname, '/admin/users');
  const isAuditActive = isRouteActive(pathname, '/admin/audit');
  const isAiInspectorActive = isRouteActive(pathname, '/admin/ai-inspector');

  const closeDrawer = useCallback((restoreFocus = true) => {
    const sidebar = sidebarRef.current;
    const workspace = workspaceRef.current;

    if (sidebar && typeof sidebar.hidePopover === 'function') {
      try {
        if (sidebar.matches(':popover-open')) {
          sidebar.hidePopover();
        }
      } catch {
        // Ignore if popover was already dismissed or attribute was cleared.
      }
    }

    if (sidebar) {
      sidebar.removeAttribute('aria-modal');
    }
    if (workspace) {
      workspace.inert = false;
    }

    setIsDrawerOpen(false);
    if (restoreFocus && !isDesktopRef.current) {
      menuButtonRef.current?.focus();
    }
  }, []);

  const openDrawer = useCallback(() => {
    if (isDesktopRef.current) {
      return;
    }

    const sidebar = sidebarRef.current;
    const workspace = workspaceRef.current;
    if (!sidebar) {
      return;
    }

    if (workspace) {
      workspace.inert = true;
    }
    sidebar.setAttribute('aria-modal', 'true');

    if (typeof sidebar.showPopover === 'function') {
      try {
        sidebar.showPopover();
      } catch {
        // Fallback class `.is-drawer-open` handles presentation cleanly.
      }
    }

    setIsDrawerOpen(true);
    closeButtonRef.current?.focus({ preventScroll: true });
  }, []);

  // Sync sidebar vs modal drawer semantics with viewport breakpoint.
  useEffect(() => {
    const mediaQuery = window.matchMedia('(min-width: 60rem)');

    const syncViewportMode = (matchesDesktop: boolean) => {
      isDesktopRef.current = matchesDesktop;
      const sidebar = sidebarRef.current;
      const workspace = workspaceRef.current;
      if (!sidebar) {
        return;
      }

      if (matchesDesktop) {
        if (typeof sidebar.hidePopover === 'function') {
          try {
            if (sidebar.matches(':popover-open')) {
              sidebar.hidePopover();
            }
          } catch {
            // Safe no-op.
          }
        }
        sidebar.removeAttribute('popover');
        sidebar.removeAttribute('role');
        sidebar.removeAttribute('aria-modal');
        sidebar.removeAttribute('aria-label');
        if (workspace) {
          workspace.inert = false;
        }
        setIsDrawerOpen(false);
      } else {
        sidebar.setAttribute('popover', 'manual');
        sidebar.setAttribute('role', 'dialog');
        sidebar.setAttribute('aria-label', 'Admin navigation drawer');
      }
    };

    syncViewportMode(mediaQuery.matches);

    const handleMediaChange = (event: MediaQueryListEvent) => {
      syncViewportMode(event.matches);
    };

    mediaQuery.addEventListener('change', handleMediaChange);
    return () => {
      mediaQuery.removeEventListener('change', handleMediaChange);
    };
  }, []);

  // Close mobile drawer on route change.
  useEffect(() => {
    closeDrawer(false);
  }, [pathname, closeDrawer]);

  // Handle Escape and outside clicks when the mobile drawer is open.
  useEffect(() => {
    if (!isDrawerOpen) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeDrawer(true);
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      const sidebar = sidebarRef.current;
      if (!sidebar) {
        return;
      }
      const rect = sidebar.getBoundingClientRect();
      const insideDrawer =
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom;
      if (!insideDrawer) {
        closeDrawer(true);
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('pointerdown', handlePointerDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [isDrawerOpen, closeDrawer]);

  // Refresh server-computed counts cleanly on window focus or tab visibility return (no WebSockets).
  useEffect(() => {
    const triggerRefresh = () => {
      const now = Date.now();
      if (now - lastRefreshAtRef.current < 250) {
        return;
      }
      lastRefreshAtRef.current = now;
      router.refresh();
    };

    const handleFocus = () => {
      triggerRefresh();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        triggerRefresh();
      }
    };

    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [router]);

  return (
    <div className="admin-shell">
      <aside
        ref={sidebarRef}
        id={sidebarId}
        className={`admin-sidebar${isDrawerOpen ? ' is-drawer-open' : ''}`}
      >
        <div className="admin-sidebar-header">
          <div className="admin-sidebar-brand">
            <p className="eyebrow">Building Ledger</p>
            <p className="admin-sidebar-title">Admin Console</p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="btn btn-secondary btn-sm admin-drawer-close"
            onClick={() => closeDrawer(true)}
            aria-label="Close navigation menu"
          >
            Close
          </button>
        </div>

        <nav className="admin-nav" aria-label="Admin navigation">
          <div role="group" aria-labelledby={navGroupHeadingId}>
            <p id={navGroupHeadingId} className="admin-nav-group-label">
              Governance
            </p>
            <ul className="admin-nav-list">
              <li>
                <Link
                  href="/admin"
                  className="admin-nav-link"
                  {...(isOverviewActive ? { 'aria-current': 'page' as const } : {})}
                >
                  <span>Overview</span>
                </Link>
              </li>
              <li>
                <Link
                  href="/admin/ledger"
                  className="admin-nav-link"
                  data-testid="admin-nav-ledger"
                  {...(isLedgerActive ? { 'aria-current': 'page' as const } : {})}
                >
                  <span>Ledger</span>
                  {flaggedCount > 0 ? (
                    <span
                      className="admin-pending-badge admin-pending-badge--active"
                      data-testid="flagged-queue-badge"
                    >
                      <span className="visually-hidden">Flagged Queue: </span>
                      {flaggedCount}
                    </span>
                  ) : null}
                </Link>
              </li>
              <li>
                <Link
                  href="/admin/maintenance"
                  className="admin-nav-link"
                  {...(isMaintenanceActive ? { 'aria-current': 'page' as const } : {})}
                >
                  <span>Maintenance</span>
                </Link>
              </li>
              <li>
                <Link
                  href="/admin/users"
                  className="admin-nav-link"
                  {...(isUsersActive ? { 'aria-current': 'page' as const } : {})}
                >
                  <span>Users &amp; Access</span>
                  <span
                    className={`admin-pending-badge ${
                      pendingCount > 0 ? 'admin-pending-badge--active' : 'admin-pending-badge--zero'
                    }`}
                    data-testid="pending-requests-badge"
                  >
                    <span className="visually-hidden">Pending Requests: </span>
                    {pendingCount}
                  </span>
                </Link>
              </li>
              <li>
                <Link
                  href="/admin/audit"
                  className="admin-nav-link"
                  data-testid="admin-nav-audit"
                  {...(isAuditActive ? { 'aria-current': 'page' as const } : {})}
                >
                  <span>Audit Log</span>
                </Link>
              </li>
              <li>
                <Link
                  href="/admin/ai-inspector"
                  className="admin-nav-link"
                  data-testid="admin-nav-ai-inspector"
                  {...(isAiInspectorActive ? { 'aria-current': 'page' as const } : {})}
                >
                  <span>AI Inspector</span>
                </Link>
              </li>
            </ul>
          </div>

          <div role="group" aria-labelledby={configGroupHeadingId}>
            <p id={configGroupHeadingId} className="admin-nav-group-label">
              Configuration
            </p>
            <ul className="admin-nav-list">
              {CONFIG_NAV_ITEMS.map((item) => {
                const active = isRouteActive(pathname, item.href);
                return (
                  <li key={item.href}>
                    <Link
                      href={item.href}
                      className="admin-nav-link"
                      {...(active ? { 'aria-current': 'page' as const } : {})}
                    >
                      <span>{item.label}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>

          {ROADMAP_MODULES.length > 0 ? (
            <div role="group" aria-labelledby={roadmapHeadingId}>
              <p id={roadmapHeadingId} className="admin-nav-group-label">
                Upcoming Modules
              </p>
              <ul className="admin-nav-list">
                {ROADMAP_MODULES.map((item) => (
                  <li key={item.label}>
                    <span className="admin-nav-roadmap-item" aria-disabled="true">
                      <span>{item.label}</span>
                      <span className="admin-roadmap-tag">{item.sprint}</span>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </nav>

        <div className="admin-sidebar-footer">
          <Link href="/m" className="btn btn-secondary btn-full">
            Member View
          </Link>
          <SignOutButton label="Sign Out" variant="secondary" fullWidth />
        </div>
      </aside>

      <div className="admin-workspace" ref={workspaceRef}>
        <header className="admin-topbar">
          <div className="admin-topbar-left">
            <button
              ref={menuButtonRef}
              type="button"
              className="btn btn-secondary btn-sm admin-menu-trigger"
              aria-expanded={isDrawerOpen}
              aria-controls={sidebarId}
              onClick={openDrawer}
            >
              Menu
            </button>
            <div className="admin-identity-meta">
              <p className="eyebrow">Administration</p>
              <p className="admin-identity-name">{displayName}</p>
              <p className="admin-identity-email">
                Signed in as: <strong className="break-anywhere">{profile.email}</strong>
              </p>
            </div>
          </div>
          <span className="role-badge role-badge--active">{profile.role}</span>
        </header>

        <main className="admin-main">{children}</main>
      </div>
    </div>
  );
}
