'use client';

import {
  type ActiveUserRole,
  MAX_REQUESTED_NAME_LENGTH,
  type UserRole,
  type UserRow,
} from '@repo/shared';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import { buildAuditTrailHref } from '@/lib/admin/audit';
import {
  ACTIVE_USER_ROLES,
  formatIstTimestamp,
  MAX_GOVERNANCE_REASON_LENGTH,
  manageUserViaRpc,
  revokeUserViaApi,
  validateGovernanceReason,
} from '@/lib/admin/users';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';
import type { GovernanceFlatOption } from './page';

interface UsersGovernanceClientProps {
  users: UserRow[];
  flats: GovernanceFlatOption[];
  currentAdminId: string;
}

type ManageModalState = {
  mode: 'approve' | 'edit' | 'reactivate';
  user: UserRow;
};

type RevokeModalState = {
  mode: 'reject' | 'revoke';
  user: UserRow;
};

const ROLE_LABELS: Record<UserRole, string> = {
  pending: 'Pending',
  member: 'Member',
  treasurer: 'Treasurer',
  admin: 'Admin',
  revoked: 'Revoked',
};

function getRoleBadgeClass(role: UserRole): string {
  if (role === 'pending') {
    return 'role-badge role-badge--pending';
  }
  if (role === 'revoked') {
    return 'role-badge role-badge--revoked';
  }
  return 'role-badge role-badge--active';
}

function validateFullNameInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length > MAX_REQUESTED_NAME_LENGTH) {
    return `Full name must not exceed ${MAX_REQUESTED_NAME_LENGTH} characters.`;
  }
  return null;
}

export function UsersGovernanceClient({
  users,
  flats,
  currentAdminId,
}: UsersGovernanceClientProps) {
  const router = useRouter();

  const pendingHeadingId = useId();
  const activeHeadingId = useId();
  const revokedHeadingId = useId();

  const manageDialogTitleId = useId();
  const manageNameId = useId();
  const manageNameHintId = useId();
  const manageNameErrorId = useId();
  const manageRoleId = useId();
  const manageFlatId = useId();
  const manageReasonId = useId();
  const manageReasonHintId = useId();
  const manageReasonErrorId = useId();

  const revokeDialogTitleId = useId();
  const revokeReasonId = useId();
  const revokeReasonHintId = useId();
  const revokeReasonErrorId = useId();

  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [politeAnnouncement, setPoliteAnnouncement] = useState('');

  // Manage modal state (Approve / Edit Role & Flat / Re-Activate)
  const [manageModal, setManageModal] = useState<ManageModalState | null>(null);
  const [manageFullName, setManageFullName] = useState('');
  const [manageRole, setManageRole] = useState<ActiveUserRole>('member');
  const [manageFlatIdValue, setManageFlatIdValue] = useState('');
  const [manageReason, setManageReason] = useState('');
  const [manageNameError, setManageNameError] = useState<string | null>(null);
  const [manageReasonError, setManageReasonError] = useState<string | null>(null);
  const [manageSubmitError, setManageSubmitError] = useState<string | null>(null);
  const [isManageSubmitting, setIsManageSubmitting] = useState(false);

  // Revoke modal state (Reject & Revoke / Revoke Access)
  const [revokeModal, setRevokeModal] = useState<RevokeModalState | null>(null);
  const [revokeReason, setRevokeReason] = useState('');
  const [revokeReasonError, setRevokeReasonError] = useState<string | null>(null);
  const [revokeSubmitError, setRevokeSubmitError] = useState<string | null>(null);
  const [isRevokeSubmitting, setIsRevokeSubmitting] = useState(false);

  const manageDialogRef = useRef<HTMLDialogElement>(null);
  const revokeDialogRef = useRef<HTMLDialogElement>(null);
  const manageFirstInputRef = useRef<HTMLInputElement>(null);
  const manageReasonInputRef = useRef<HTMLTextAreaElement>(null);
  const revokeReasonInputRef = useRef<HTMLTextAreaElement>(null);
  const revokeCancelButtonRef = useRef<HTMLButtonElement>(null);

  const dirtyManageNameRef = useRef(false);
  const dirtyManageReasonRef = useRef(false);
  const dirtyRevokeReasonRef = useRef(false);
  const announceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flatById = useMemo(() => new Map(flats.map((flat) => [flat.id, flat])), [flats]);

  const { pendingUsers, activeUsers, revokedUsers } = useMemo(() => {
    const pending: UserRow[] = [];
    const active: UserRow[] = [];
    const revoked: UserRow[] = [];

    for (const user of users) {
      if (user.role === 'pending') {
        pending.push(user);
      } else if (user.role === 'revoked') {
        revoked.push(user);
      } else {
        active.push(user);
      }
    }

    return {
      pendingUsers: pending,
      activeUsers: active,
      revokedUsers: revoked,
    };
  }, [users]);

  useEffect(() => {
    return () => {
      if (announceTimerRef.current !== null) {
        clearTimeout(announceTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const dialog = manageDialogRef.current;
    if (manageModal && dialog && !dialog.open) {
      dialog.returnValue = '';
      dialog.showModal();
      manageFirstInputRef.current?.focus();
    }
  }, [manageModal]);

  useEffect(() => {
    const dialog = revokeDialogRef.current;
    if (revokeModal && dialog && !dialog.open) {
      dialog.returnValue = '';
      dialog.showModal();
      revokeCancelButtonRef.current?.focus();
    }
  }, [revokeModal]);

  function schedulePoliteAnnouncement(label: string, message: string): void {
    if (announceTimerRef.current !== null) {
      clearTimeout(announceTimerRef.current);
    }
    setPoliteAnnouncement('');
    announceTimerRef.current = setTimeout(() => {
      setPoliteAnnouncement(`${label}: ${message}`);
    }, 500);
  }

  function clearPoliteAnnouncement(): void {
    if (announceTimerRef.current !== null) {
      clearTimeout(announceTimerRef.current);
      announceTimerRef.current = null;
    }
    setPoliteAnnouncement('');
  }

  function formatFlatDisplay(flatId: string | null): string {
    if (!flatId) {
      return 'Unassigned';
    }
    const flat = flatById.get(flatId);
    if (!flat) {
      return 'Assigned flat';
    }
    return `Flat ${flat.flat_number}${flat.is_vacant ? ' (Vacant)' : ''}`;
  }

  function openManageModal(mode: ManageModalState['mode'], user: UserRow): void {
    clearPoliteAnnouncement();
    setStatusMessage(null);
    setManageNameError(null);
    setManageReasonError(null);
    setManageSubmitError(null);
    dirtyManageNameRef.current = false;
    dirtyManageReasonRef.current = false;

    const initialName =
      mode === 'approve' ? user.requested_name?.trim() || user.full_name : user.full_name;
    const initialRole: ActiveUserRole =
      mode === 'edit' &&
      (user.role === 'member' || user.role === 'treasurer' || user.role === 'admin')
        ? user.role
        : 'member';

    setManageFullName(initialName);
    setManageRole(initialRole);
    setManageFlatIdValue(user.flat_id ?? '');
    setManageReason('');
    setManageModal({ mode, user });
  }

  function closeManageModal(): void {
    const dialog = manageDialogRef.current;
    if (dialog && dialog.open) {
      dialog.close();
    } else {
      setManageModal(null);
    }
  }

  function openRevokeModal(mode: RevokeModalState['mode'], user: UserRow): void {
    clearPoliteAnnouncement();
    setStatusMessage(null);
    setRevokeReasonError(null);
    setRevokeSubmitError(null);
    dirtyRevokeReasonRef.current = false;
    setRevokeReason('');
    setRevokeModal({ mode, user });
  }

  function closeRevokeModal(): void {
    const dialog = revokeDialogRef.current;
    if (dialog && dialog.open) {
      dialog.close();
    } else {
      setRevokeModal(null);
    }
  }

  function handleManageNameChange(value: string): void {
    dirtyManageNameRef.current = true;
    setManageFullName(value);
    setManageSubmitError(null);
    if (manageNameError !== null) {
      const nextErr = validateFullNameInput(value);
      if (nextErr === null) {
        manageFirstInputRef.current?.setCustomValidity('');
        setManageNameError(null);
        clearPoliteAnnouncement();
      }
    } else {
      manageFirstInputRef.current?.setCustomValidity('');
    }
  }

  function handleManageNameBlur(): void {
    if (!dirtyManageNameRef.current) {
      return;
    }
    const err = validateFullNameInput(manageFullName);
    manageFirstInputRef.current?.setCustomValidity(err ?? '');
    setManageNameError(err);
    if (err) {
      schedulePoliteAnnouncement('Full name', err);
    }
  }

  function handleManageReasonChange(value: string): void {
    dirtyManageReasonRef.current = true;
    setManageReason(value);
    setManageSubmitError(null);
    if (manageReasonError !== null) {
      const check = validateGovernanceReason(value);
      if (check.ok) {
        manageReasonInputRef.current?.setCustomValidity('');
        setManageReasonError(null);
        clearPoliteAnnouncement();
      }
    } else {
      manageReasonInputRef.current?.setCustomValidity('');
    }
  }

  function handleManageReasonBlur(): void {
    if (!dirtyManageReasonRef.current) {
      return;
    }
    const check = validateGovernanceReason(manageReason);
    const err = check.ok ? null : check.error;
    manageReasonInputRef.current?.setCustomValidity(err ?? '');
    setManageReasonError(err);
    if (err) {
      schedulePoliteAnnouncement('Audit reason', err);
    }
  }

  function handleRevokeReasonChange(value: string): void {
    dirtyRevokeReasonRef.current = true;
    setRevokeReason(value);
    setRevokeSubmitError(null);
    if (revokeReasonError !== null) {
      const check = validateGovernanceReason(value);
      if (check.ok) {
        revokeReasonInputRef.current?.setCustomValidity('');
        setRevokeReasonError(null);
        clearPoliteAnnouncement();
      }
    } else {
      revokeReasonInputRef.current?.setCustomValidity('');
    }
  }

  function handleRevokeReasonBlur(): void {
    if (!dirtyRevokeReasonRef.current) {
      return;
    }
    const check = validateGovernanceReason(revokeReason);
    const err = check.ok ? null : check.error;
    revokeReasonInputRef.current?.setCustomValidity(err ?? '');
    setRevokeReasonError(err);
    if (err) {
      schedulePoliteAnnouncement('Revocation reason', err);
    }
  }

  async function handleManageSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!manageModal || isManageSubmitting) {
      return;
    }

    clearPoliteAnnouncement();
    setManageSubmitError(null);

    const nameErr = validateFullNameInput(manageFullName);
    const reasonCheck = validateGovernanceReason(manageReason);
    const reasonErr = reasonCheck.ok ? null : reasonCheck.error;

    manageFirstInputRef.current?.setCustomValidity(nameErr ?? '');
    manageReasonInputRef.current?.setCustomValidity(reasonErr ?? '');
    setManageNameError(nameErr);
    setManageReasonError(reasonErr);

    if (nameErr) {
      manageFirstInputRef.current?.focus();
      return;
    }
    if (reasonErr) {
      manageReasonInputRef.current?.focus();
      return;
    }

    setIsManageSubmitting(true);
    try {
      const supabase = getBrowserSupabaseClient();
      const result = await manageUserViaRpc(supabase, {
        target_user_id: manageModal.user.id,
        role: manageRole,
        flat_id: manageFlatIdValue ? manageFlatIdValue : null,
        full_name: manageFullName,
        reason: manageReason,
      });

      if (!result.ok) {
        setManageSubmitError(result.error);
        return;
      }

      const targetLabel = result.user.full_name.trim() || result.user.email;
      const flatLabel = formatFlatDisplay(result.user.flat_id);
      if (manageModal.mode === 'approve') {
        setStatusMessage(`Approved ${targetLabel} as ${result.user.role} (${flatLabel}).`);
      } else if (manageModal.mode === 'reactivate') {
        setStatusMessage(`Re-activated ${targetLabel} as ${result.user.role} (${flatLabel}).`);
      } else {
        setStatusMessage(`Updated ${targetLabel} to ${result.user.role} (${flatLabel}).`);
      }

      closeManageModal();
      router.refresh();
    } finally {
      setIsManageSubmitting(false);
    }
  }

  async function handleRevokeSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!revokeModal || isRevokeSubmitting) {
      return;
    }

    clearPoliteAnnouncement();
    setRevokeSubmitError(null);

    const reasonCheck = validateGovernanceReason(revokeReason);
    const reasonErr = reasonCheck.ok ? null : reasonCheck.error;
    revokeReasonInputRef.current?.setCustomValidity(reasonErr ?? '');
    setRevokeReasonError(reasonErr);

    if (reasonErr) {
      revokeReasonInputRef.current?.focus();
      return;
    }

    setIsRevokeSubmitting(true);
    try {
      const supabase = getBrowserSupabaseClient();
      const result = await revokeUserViaApi(supabase, {
        target_user_id: revokeModal.user.id,
        reason: revokeReason,
      });

      if (!result.ok) {
        setRevokeSubmitError(result.error);
        return;
      }

      const targetLabel = result.user.full_name.trim() || result.user.email;
      setStatusMessage(
        `Revoked access for ${targetLabel} and invalidated all active web and mobile sessions.`,
      );
      closeRevokeModal();
      router.refresh();
    } finally {
      setIsRevokeSubmitting(false);
    }
  }

  const manageHeading =
    manageModal?.mode === 'approve'
      ? 'Approve Access Request'
      : manageModal?.mode === 'reactivate'
        ? 'Re-Activate Revoked User'
        : 'Edit User Role & Flat';

  const manageSubmitLabel =
    manageModal?.mode === 'approve'
      ? 'Confirm Approval'
      : manageModal?.mode === 'reactivate'
        ? 'Confirm Re-Activation'
        : 'Save Changes';

  return (
    <div className="admin-page-stack">
      <section className="card" aria-labelledby="users-governance-heading">
        <header className="card-header">
          <p className="eyebrow">Governance</p>
          <h1 id="users-governance-heading">Users &amp; Access Control</h1>
          <p className="lead">
            Approve pending residents, assign roles and apartment flats, and atomically revoke
            access across web and mobile sessions.
          </p>
        </header>

        {statusMessage ? (
          <div className="alert alert-success" role="status">
            <strong>Updated:</strong> {statusMessage}
          </div>
        ) : null}
      </section>

      {/* 1. Pending Approval Queue */}
      <section className="card" aria-labelledby={pendingHeadingId}>
        <div className="section-header-row">
          <div className="card-header">
            <h2 id={pendingHeadingId}>Pending Approval Queue</h2>
            <p className="field-hint">
              New Google sign-ins awaiting Admin verification before building data becomes visible.
            </p>
          </div>
          <span className="count-pill" data-testid="pending-section-count">
            {pendingUsers.length} pending
          </span>
        </div>

        {pendingUsers.length === 0 ? (
          <div className="alert alert-info" role="status">
            No pending access requests right now.
          </div>
        ) : (
          <div
            tabIndex={0}
            role="region"
            aria-labelledby={pendingHeadingId}
            className="table-wrapper"
          >
            <table className="admin-table">
              <thead>
                <tr>
                  <th scope="col">Account</th>
                  <th scope="col">Requested Name</th>
                  <th scope="col">Requested Flat</th>
                  <th scope="col">Signed Up (IST)</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {pendingUsers.map((user) => (
                  <tr key={user.id} data-testid={`pending-user-row-${user.email}`}>
                    <th scope="row">
                      <div className="user-cell">
                        <span className="user-cell-name">{user.full_name || '—'}</span>
                        <span className="user-cell-email">{user.email}</span>
                      </div>
                    </th>
                    <td data-label="Requested Name">{user.requested_name?.trim() || '—'}</td>
                    <td data-label="Requested Flat">{user.requested_flat_number?.trim() || '—'}</td>
                    <td data-label="Signed Up (IST)">{formatIstTimestamp(user.created_at)}</td>
                    <td data-label="Actions">
                      <div className="table-actions">
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => openManageModal('approve', user)}
                        >
                          Approve
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger-outline btn-sm"
                          onClick={() => openRevokeModal('reject', user)}
                        >
                          Reject &amp; Revoke
                        </button>
                        <Link
                          href={buildAuditTrailHref({ entity_type: 'user', entity_id: user.id })}
                          className="btn btn-secondary btn-sm"
                          data-testid={`user-audit-trail-${user.email}`}
                        >
                          Audit Trail
                        </Link>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 2. Active Users */}
      <section className="card" aria-labelledby={activeHeadingId}>
        <div className="section-header-row">
          <div className="card-header">
            <h2 id={activeHeadingId}>Active Users</h2>
            <p className="field-hint">
              Residents, treasurers, and administrators with active portal access.
            </p>
          </div>
          <span className="count-pill" data-testid="active-section-count">
            {activeUsers.length} active
          </span>
        </div>

        {activeUsers.length === 0 ? (
          <div className="alert alert-info" role="status">
            No active users found.
          </div>
        ) : (
          <div
            tabIndex={0}
            role="region"
            aria-labelledby={activeHeadingId}
            className="table-wrapper"
          >
            <table className="admin-table">
              <thead>
                <tr>
                  <th scope="col">User</th>
                  <th scope="col">Role</th>
                  <th scope="col">Assigned Flat</th>
                  <th scope="col">Joined (IST)</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {activeUsers.map((user) => (
                  <tr key={user.id} data-testid={`active-user-row-${user.email}`}>
                    <th scope="row">
                      <div className="user-cell">
                        <span className="user-cell-name">
                          {user.full_name || user.email}
                          {user.id === currentAdminId ? ' (You)' : ''}
                        </span>
                        <span className="user-cell-email">{user.email}</span>
                      </div>
                    </th>
                    <td data-label="Role">
                      <span className={getRoleBadgeClass(user.role)}>{user.role}</span>
                    </td>
                    <td data-label="Assigned Flat">{formatFlatDisplay(user.flat_id)}</td>
                    <td data-label="Joined (IST)">{formatIstTimestamp(user.created_at)}</td>
                    <td data-label="Actions">
                      <div className="table-actions">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => openManageModal('edit', user)}
                        >
                          Edit Role / Flat
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger-outline btn-sm"
                          onClick={() => openRevokeModal('revoke', user)}
                        >
                          Revoke Access
                        </button>
                        <Link
                          href={buildAuditTrailHref({ entity_type: 'user', entity_id: user.id })}
                          className="btn btn-secondary btn-sm"
                          data-testid={`user-audit-trail-${user.email}`}
                        >
                          Audit Trail
                        </Link>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 3. Revoked Users */}
      <section className="card" aria-labelledby={revokedHeadingId}>
        <div className="section-header-row">
          <div className="card-header">
            <h2 id={revokedHeadingId}>Revoked Users</h2>
            <p className="field-hint">
              Accounts blocked from all data access and ejected from active sessions.
            </p>
          </div>
          <span className="count-pill" data-testid="revoked-section-count">
            {revokedUsers.length} revoked
          </span>
        </div>

        {revokedUsers.length === 0 ? (
          <div className="alert alert-info" role="status">
            No revoked users.
          </div>
        ) : (
          <div
            tabIndex={0}
            role="region"
            aria-labelledby={revokedHeadingId}
            className="table-wrapper"
          >
            <table className="admin-table">
              <thead>
                <tr>
                  <th scope="col">User</th>
                  <th scope="col">Assigned Flat</th>
                  <th scope="col">Revoked At (IST)</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {revokedUsers.map((user) => (
                  <tr key={user.id} data-testid={`revoked-user-row-${user.email}`}>
                    <th scope="row">
                      <div className="user-cell">
                        <span className="user-cell-name">{user.full_name || user.email}</span>
                        <span className="user-cell-email">{user.email}</span>
                      </div>
                    </th>
                    <td data-label="Assigned Flat">{formatFlatDisplay(user.flat_id)}</td>
                    <td data-label="Revoked At (IST)">{formatIstTimestamp(user.revoked_at)}</td>
                    <td data-label="Actions">
                      <div className="table-actions">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => openManageModal('reactivate', user)}
                        >
                          Re-Activate
                        </button>
                        <Link
                          href={buildAuditTrailHref({ entity_type: 'user', entity_id: user.id })}
                          className="btn btn-secondary btn-sm"
                          data-testid={`user-audit-trail-${user.email}`}
                        >
                          Audit Trail
                        </Link>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Native Modal Dialog 1: Approve / Edit Role & Flat / Re-Activate */}
      <dialog
        ref={manageDialogRef}
        className="admin-dialog"
        aria-labelledby={manageDialogTitleId}
        onCancel={(event) => {
          if (isManageSubmitting) {
            event.preventDefault();
          }
        }}
        onClose={() => {
          if (manageDialogRef.current) {
            manageDialogRef.current.returnValue = '';
          }
          setManageModal(null);
        }}
      >
        {manageModal ? (
          <div className="admin-dialog-panel">
            <header className="admin-dialog-header">
              <p className="eyebrow">User Governance</p>
              <h1 id={manageDialogTitleId} className="admin-dialog-title">
                {manageHeading}
              </h1>
              <p className="field-hint break-anywhere">
                Account: <strong>{manageModal.user.email}</strong> (Current role:{' '}
                {ROLE_LABELS[manageModal.user.role]})
              </p>
              {manageModal.mode === 'approve' && manageModal.user.requested_flat_number ? (
                <p className="field-hint">
                  Resident requested flat: <strong>{manageModal.user.requested_flat_number}</strong>
                </p>
              ) : null}
              {manageModal.mode === 'reactivate' ? (
                <p className="field-hint">
                  Re-activating clears revocation status immediately and records an audit entry.
                </p>
              ) : null}
            </header>

            {manageSubmitError ? (
              <div className="alert alert-error" role="alert">
                <strong>Unable to update user:</strong> {manageSubmitError}
              </div>
            ) : null}

            <form className="form-stack" noValidate onSubmit={handleManageSubmit}>
              <div className="field">
                <label htmlFor={manageNameId} className="field-label">
                  Display full name
                </label>
                <span id={manageNameHintId} className="field-hint">
                  Up to {MAX_REQUESTED_NAME_LENGTH} characters. Leave unchanged to keep existing
                  name.
                </span>
                <input
                  ref={manageFirstInputRef}
                  id={manageNameId}
                  name="full_name"
                  type="text"
                  className="field-input"
                  value={manageFullName}
                  onChange={(event) => handleManageNameChange(event.target.value)}
                  onBlur={handleManageNameBlur}
                  maxLength={MAX_REQUESTED_NAME_LENGTH}
                  aria-invalid={manageNameError ? 'true' : 'false'}
                  aria-describedby={
                    manageNameError ? `${manageNameHintId} ${manageNameErrorId}` : manageNameHintId
                  }
                />
                <p
                  id={manageNameErrorId}
                  className="field-error"
                  aria-hidden={manageNameError ? undefined : 'true'}
                >
                  {manageNameError ?? ''}
                </p>
              </div>

              <div className="field">
                <label htmlFor={manageRoleId} className="field-label">
                  Role <span aria-hidden="true">*</span>
                </label>
                <select
                  id={manageRoleId}
                  name="role"
                  className="field-input"
                  value={manageRole}
                  onChange={(event) => {
                    setManageRole(event.target.value as ActiveUserRole);
                    setManageSubmitError(null);
                  }}
                  required
                >
                  {ACTIVE_USER_ROLES.map((roleOption) => (
                    <option key={roleOption} value={roleOption}>
                      {ROLE_LABELS[roleOption]}
                    </option>
                  ))}
                </select>
              </div>

              <div className="field">
                <label htmlFor={manageFlatId} className="field-label">
                  Assigned flat
                </label>
                <select
                  id={manageFlatId}
                  name="flat_id"
                  className="field-input"
                  value={manageFlatIdValue}
                  onChange={(event) => {
                    setManageFlatIdValue(event.target.value);
                    setManageSubmitError(null);
                  }}
                >
                  <option value="">Unassigned</option>
                  {flats.map((flat) => (
                    <option key={flat.id} value={flat.id}>
                      Flat {flat.flat_number} — {flat.resident_name}
                      {flat.is_vacant ? ' (Vacant)' : ''}
                    </option>
                  ))}
                </select>
              </div>

              <div className="field">
                <label htmlFor={manageReasonId} className="field-label">
                  Audit reason <span aria-hidden="true">*</span>
                </label>
                <span id={manageReasonHintId} className="field-hint">
                  Required for the immutable audit log (1–{MAX_GOVERNANCE_REASON_LENGTH}{' '}
                  characters).
                </span>
                <textarea
                  ref={manageReasonInputRef}
                  id={manageReasonId}
                  name="reason"
                  rows={3}
                  className="field-input"
                  value={manageReason}
                  onChange={(event) => handleManageReasonChange(event.target.value)}
                  onBlur={handleManageReasonBlur}
                  maxLength={MAX_GOVERNANCE_REASON_LENGTH}
                  required
                  aria-invalid={manageReasonError ? 'true' : 'false'}
                  aria-describedby={
                    manageReasonError
                      ? `${manageReasonHintId} ${manageReasonErrorId}`
                      : manageReasonHintId
                  }
                />
                <p
                  id={manageReasonErrorId}
                  className="field-error"
                  aria-hidden={manageReasonError ? undefined : 'true'}
                >
                  {manageReasonError ?? ''}
                </p>
              </div>

              <div className="admin-dialog-footer">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={closeManageModal}
                  disabled={isManageSubmitting}
                >
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={isManageSubmitting}>
                  {isManageSubmitting ? 'Saving...' : manageSubmitLabel}
                </button>
              </div>
            </form>
          </div>
        ) : null}
      </dialog>

      {/* Native Modal Dialog 2: Atomic Revocation Modal (POST /api/admin/revoke-user) */}
      <dialog
        ref={revokeDialogRef}
        className="admin-dialog"
        aria-labelledby={revokeDialogTitleId}
        onCancel={(event) => {
          if (isRevokeSubmitting) {
            event.preventDefault();
          }
        }}
        onClose={() => {
          if (revokeDialogRef.current) {
            revokeDialogRef.current.returnValue = '';
          }
          setRevokeModal(null);
        }}
      >
        {revokeModal ? (
          <div className="admin-dialog-panel">
            <header className="admin-dialog-header">
              <p className="eyebrow">Atomic Session Revocation</p>
              <h1 id={revokeDialogTitleId} className="admin-dialog-title">
                {revokeModal.mode === 'reject'
                  ? 'Reject & Revoke Access Request'
                  : 'Revoke User Access'}
              </h1>
              <p className="field-hint break-anywhere">
                Target account:{' '}
                <strong>{revokeModal.user.full_name.trim() || revokeModal.user.email}</strong> (
                {revokeModal.user.email})
              </p>
            </header>

            <div className="alert alert-info">
              <strong>Immediate Global Ejection:</strong> Confirming revocation sets this
              user&apos;s database role to <code>revoked</code> and immediately invalidates all
              active web and mobile sessions globally.
            </div>

            {revokeSubmitError ? (
              <div className="alert alert-error" role="alert">
                <strong>Revocation blocked:</strong> {revokeSubmitError}
              </div>
            ) : null}

            <form className="form-stack" noValidate onSubmit={handleRevokeSubmit}>
              <div className="field">
                <label htmlFor={revokeReasonId} className="field-label">
                  Revocation reason <span aria-hidden="true">*</span>
                </label>
                <span id={revokeReasonHintId} className="field-hint">
                  Required for the immutable audit log (1–{MAX_GOVERNANCE_REASON_LENGTH}{' '}
                  characters).
                </span>
                <textarea
                  ref={revokeReasonInputRef}
                  id={revokeReasonId}
                  name="reason"
                  rows={3}
                  className="field-input"
                  value={revokeReason}
                  onChange={(event) => handleRevokeReasonChange(event.target.value)}
                  onBlur={handleRevokeReasonBlur}
                  maxLength={MAX_GOVERNANCE_REASON_LENGTH}
                  required
                  aria-invalid={revokeReasonError ? 'true' : 'false'}
                  aria-describedby={
                    revokeReasonError
                      ? `${revokeReasonHintId} ${revokeReasonErrorId}`
                      : revokeReasonHintId
                  }
                />
                <p
                  id={revokeReasonErrorId}
                  className="field-error"
                  aria-hidden={revokeReasonError ? undefined : 'true'}
                >
                  {revokeReasonError ?? ''}
                </p>
              </div>

              <div className="admin-dialog-footer">
                <button
                  ref={revokeCancelButtonRef}
                  type="button"
                  className="btn btn-secondary"
                  onClick={closeRevokeModal}
                  disabled={isRevokeSubmitting}
                >
                  Cancel
                </button>
                <button type="submit" className="btn btn-danger" disabled={isRevokeSubmitting}>
                  {isRevokeSubmitting
                    ? 'Revoking access...'
                    : revokeModal.mode === 'reject'
                      ? 'Confirm Reject & Revoke'
                      : 'Confirm Revocation'}
                </button>
              </div>
            </form>
          </div>
        ) : null}
      </dialog>

      <div className="visually-hidden" aria-live="polite">
        {politeAnnouncement}
      </div>
    </div>
  );
}
