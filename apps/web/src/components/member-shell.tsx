'use client';

import type { UserRow } from '@repo/shared';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { SignOutButton } from '@/components/sign-out-button';

interface MemberShellProps {
  profile: Pick<UserRow, 'full_name' | 'email' | 'role'>;
  children: ReactNode;
}

interface NavItem {
  href: string;
  label: string;
  isActive: (pathname: string) => boolean;
  icon: ReactNode;
}

const MEMBER_NAV_ITEMS: readonly NavItem[] = [
  {
    href: '/m',
    label: 'Balances',
    isActive: (pathname) => pathname === '/m',
    icon: (
      <svg aria-hidden="true" viewBox="0 0 24 24" className="member-nav-icon" fill="none">
        <path
          d="M3 7.5A2.5 2.5 0 0 1 5.5 5h13A2.5 2.5 0 0 1 21 7.5v9a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 16.5v-9Z"
          stroke="currentColor"
          strokeWidth="1.8"
        />
        <path d="M15.5 12h5.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        <circle cx="15.5" cy="12" r="1.25" fill="currentColor" />
      </svg>
    ),
  },
  {
    href: '/m/ledger',
    label: 'Ledger',
    isActive: (pathname) => pathname === '/m/ledger' || pathname.startsWith('/m/ledger/'),
    icon: (
      <svg aria-hidden="true" viewBox="0 0 24 24" className="member-nav-icon" fill="none">
        <path
          d="M6 4.5h12A1.5 1.5 0 0 1 19.5 6v12a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 18V6A1.5 1.5 0 0 1 6 4.5Z"
          stroke="currentColor"
          strokeWidth="1.8"
        />
        <path
          d="M8 9h8M8 12.5h8M8 16h5"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      </svg>
    ),
  },
  {
    href: '/m/maintenance',
    label: 'Flats',
    isActive: (pathname) => pathname === '/m/maintenance' || pathname.startsWith('/m/maintenance/'),
    icon: (
      <svg aria-hidden="true" viewBox="0 0 24 24" className="member-nav-icon" fill="none">
        <path
          d="M5 20V5.5A1.5 1.5 0 0 1 6.5 4h11A1.5 1.5 0 0 1 19 5.5V20M3 20h18"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
        <path
          d="M9 8h2M13 8h2M9 12h2M13 12h2M10.5 20v-4h3v4"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      </svg>
    ),
  },
];

export function MemberShell({ profile, children }: MemberShellProps) {
  const pathname = usePathname();
  const displayName = profile.full_name.trim() || profile.email;

  return (
    <div className="member-shell">
      <header className="member-topbar">
        <div className="member-topbar-row">
          <div className="member-brand">
            <p className="eyebrow">Apt Ledger</p>
            <div className="member-identity-row">
              <span className="member-identity-name">{displayName}</span>
              <span className="role-badge role-badge--active">{profile.role}</span>
            </div>
            <p className="member-identity-email">
              Signed in as: <strong className="break-anywhere">{profile.email}</strong>
            </p>
          </div>

          <div className="member-topbar-actions">
            {profile.role === 'admin' ? (
              <Link href="/admin" className="btn btn-secondary btn-sm">
                Admin Console
              </Link>
            ) : null}
            <SignOutButton label="Sign Out" variant="secondary" />
          </div>
        </div>
      </header>

      <main className="member-main">{children}</main>

      <nav className="member-bottom-nav" aria-label="Member">
        <ul className="member-bottom-nav-list">
          {MEMBER_NAV_ITEMS.map((item) => {
            const active = item.isActive(pathname);
            return (
              <li key={item.href} className="member-bottom-nav-item">
                <Link
                  href={item.href}
                  className="member-bottom-nav-link"
                  {...(active ? { 'aria-current': 'page' as const } : {})}
                >
                  {item.icon}
                  <span>{item.label}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
    </div>
  );
}
