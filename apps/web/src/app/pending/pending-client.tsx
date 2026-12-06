'use client';

import {
  MAX_REQUESTED_FLAT_LENGTH,
  MAX_REQUESTED_NAME_LENGTH,
  SubmitAccessRequestSchema,
  type UserRow,
} from '@repo/shared';
import { useRouter } from 'next/navigation';
import { type FormEvent, useEffect, useId, useRef, useState, useTransition } from 'react';
import { SignOutButton } from '@/components/sign-out-button';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

interface PendingClientProps {
  email: string;
  initialRequestedName: string | null;
  initialRequestedFlatNumber: string | null;
}

type FieldKey = 'requested_name' | 'requested_flat_number';

function validateRequestedName(rawValue: string): string | null {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return 'Please enter your full name.';
  }
  if (trimmed.length > MAX_REQUESTED_NAME_LENGTH) {
    return `Full name must not exceed ${MAX_REQUESTED_NAME_LENGTH} characters.`;
  }
  return null;
}

function validateRequestedFlat(rawValue: string): string | null {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return 'Please enter your flat number (e.g., 302).';
  }
  if (trimmed.length > MAX_REQUESTED_FLAT_LENGTH) {
    return `Flat number must not exceed ${MAX_REQUESTED_FLAT_LENGTH} characters.`;
  }
  return null;
}

export function PendingClient({
  email,
  initialRequestedName,
  initialRequestedFlatNumber,
}: PendingClientProps) {
  const router = useRouter();
  const [isCheckingStatus, startStatusTransition] = useTransition();

  const [requestedName, setRequestedName] = useState(initialRequestedName ?? '');
  const [requestedFlatNumber, setRequestedFlatNumber] = useState(initialRequestedFlatNumber ?? '');

  const [savedName, setSavedName] = useState<string | null>(initialRequestedName);
  const [savedFlatNumber, setSavedFlatNumber] = useState<string | null>(initialRequestedFlatNumber);

  const [nameError, setNameError] = useState<string | null>(null);
  const [flatError, setFlatError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitSuccess, setSubmitSuccess] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const [politeAnnouncement, setPoliteAnnouncement] = useState('');
  const announceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dirtyFieldsRef = useRef<Record<FieldKey, boolean>>({
    requested_name: false,
    requested_flat_number: false,
  });
  const wasCheckingStatusRef = useRef(false);

  const nameInputRef = useRef<HTMLInputElement>(null);
  const flatInputRef = useRef<HTMLInputElement>(null);

  const nameInputId = useId();
  const nameHintId = useId();
  const nameErrorId = useId();
  const flatInputId = useId();
  const flatHintId = useId();
  const flatErrorId = useId();

  useEffect(() => {
    return () => {
      if (announceTimerRef.current !== null) {
        clearTimeout(announceTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (wasCheckingStatusRef.current && !isCheckingStatus) {
      setStatusNote('Status checked — your account is still awaiting administrator approval.');
    }
    wasCheckingStatusRef.current = isCheckingStatus;
  }, [isCheckingStatus]);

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

  function handleNameChange(value: string): void {
    dirtyFieldsRef.current.requested_name = true;
    setRequestedName(value);
    setSubmitSuccess(null);
    setSubmitError(null);
    if (nameError !== null) {
      const nextErr = validateRequestedName(value);
      if (nextErr === null) {
        nameInputRef.current?.setCustomValidity('');
        setNameError(null);
        clearPoliteAnnouncement();
      }
    } else {
      nameInputRef.current?.setCustomValidity('');
    }
  }

  function handleNameBlur(): void {
    if (!dirtyFieldsRef.current.requested_name) {
      return;
    }
    const err = validateRequestedName(requestedName);
    nameInputRef.current?.setCustomValidity(err ?? '');
    setNameError(err);
    if (err) {
      schedulePoliteAnnouncement('Your full name', err);
    }
  }

  function handleFlatChange(value: string): void {
    dirtyFieldsRef.current.requested_flat_number = true;
    setRequestedFlatNumber(value);
    setSubmitSuccess(null);
    setSubmitError(null);
    if (flatError !== null) {
      const nextErr = validateRequestedFlat(value);
      if (nextErr === null) {
        flatInputRef.current?.setCustomValidity('');
        setFlatError(null);
        clearPoliteAnnouncement();
      }
    } else {
      flatInputRef.current?.setCustomValidity('');
    }
  }

  function handleFlatBlur(): void {
    if (!dirtyFieldsRef.current.requested_flat_number) {
      return;
    }
    const err = validateRequestedFlat(requestedFlatNumber);
    flatInputRef.current?.setCustomValidity(err ?? '');
    setFlatError(err);
    if (err) {
      schedulePoliteAnnouncement('Flat number', err);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (isSubmitting) {
      return;
    }

    clearPoliteAnnouncement();
    setSubmitError(null);
    setSubmitSuccess(null);
    setStatusNote(null);

    const nextNameError = validateRequestedName(requestedName);
    const nextFlatError = validateRequestedFlat(requestedFlatNumber);

    nameInputRef.current?.setCustomValidity(nextNameError ?? '');
    flatInputRef.current?.setCustomValidity(nextFlatError ?? '');
    setNameError(nextNameError);
    setFlatError(nextFlatError);

    if (nextNameError) {
      nameInputRef.current?.focus();
      return;
    }
    if (nextFlatError) {
      flatInputRef.current?.focus();
      return;
    }

    const parsed = SubmitAccessRequestSchema.safeParse({
      requested_name: requestedName,
      requested_flat_number: requestedFlatNumber,
    });

    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const pathKey = firstIssue?.path[0];
      if (pathKey === 'requested_name') {
        const msg = firstIssue?.message ?? 'Invalid name.';
        nameInputRef.current?.setCustomValidity(msg);
        setNameError(msg);
        nameInputRef.current?.focus();
      } else {
        const msg = firstIssue?.message ?? 'Invalid flat number.';
        flatInputRef.current?.setCustomValidity(msg);
        setFlatError(msg);
        flatInputRef.current?.focus();
      }
      return;
    }

    setIsSubmitting(true);

    try {
      const supabase = getBrowserSupabaseClient();
      const { data, error } = await supabase
        .rpc('submit_access_request', {
          p_requested_name: parsed.data.requested_name,
          p_requested_flat_number: parsed.data.requested_flat_number,
        })
        .single<UserRow>();

      if (error) {
        if (error.code === '42501') {
          setSubmitError(
            'Your account status may have changed. Click "Check approval status" to refresh.',
          );
        } else {
          setSubmitError('Unable to save your access request right now. Please try again.');
        }
        return;
      }

      const persistedName = data?.requested_name ?? parsed.data.requested_name;
      const persistedFlat = data?.requested_flat_number ?? parsed.data.requested_flat_number;

      setSavedName(persistedName);
      setSavedFlatNumber(persistedFlat);
      setRequestedName(persistedName ?? '');
      setRequestedFlatNumber(persistedFlat ?? '');
      setSubmitSuccess(
        'Access request saved. Your building administrator will review your details.',
      );
      router.refresh();
    } catch {
      setSubmitError('Network error while saving your access request. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  }

  function handleCheckApprovalStatus(): void {
    setStatusNote(null);
    startStatusTransition(() => {
      router.refresh();
    });
  }

  return (
    <main className="auth-shell">
      <section className="card auth-card" aria-labelledby="pending-heading">
        <header className="card-header">
          <div>
            <span className="role-badge role-badge--pending">Pending Approval</span>
          </div>
          <h1 id="pending-heading">Account Approval Pending</h1>
          <p className="lead">
            An administrator must verify your flat and approve your account before building finances
            or resident records become visible.
          </p>
        </header>

        <p className="identity-banner">
          <span className="identity-label">Signed in as: </span>
          <strong className="break-anywhere">{email}</strong>
        </p>

        <SignOutButton
          label="Use a different Google account (Sign Out)"
          pendingLabel="Signing out..."
          variant="secondary"
          fullWidth
        />

        {savedName || savedFlatNumber ? (
          <div className="saved-summary" aria-label="Submitted access request details">
            <strong>Saved Request Details</strong>
            <dl>
              <div className="saved-summary-item">
                <dt>Name:</dt>
                <dd>{savedName ?? 'Not provided'}</dd>
              </div>
              <div className="saved-summary-item">
                <dt>Flat number:</dt>
                <dd>{savedFlatNumber ?? 'Not provided'}</dd>
              </div>
            </dl>
          </div>
        ) : null}

        {submitError ? (
          <div className="alert alert-error" role="alert">
            <strong>Submission error:</strong> {submitError}
          </div>
        ) : null}

        {submitSuccess ? (
          <div className="alert alert-success" role="status">
            <strong>Saved:</strong> {submitSuccess}
          </div>
        ) : null}

        {statusNote ? (
          <div className="alert alert-info" role="status">
            {statusNote}
          </div>
        ) : null}

        <form
          className="form-stack"
          noValidate
          onSubmit={handleSubmit}
          aria-labelledby="access-request-heading"
        >
          <h2 id="access-request-heading">Tell the Administrator Who You Are</h2>

          <div className="field">
            <label htmlFor={nameInputId} className="field-label">
              Your full name <span aria-hidden="true">*</span>
            </label>
            <span id={nameHintId} className="field-hint">
              Up to {MAX_REQUESTED_NAME_LENGTH} characters (for example, Priya Sharma).
            </span>
            <input
              ref={nameInputRef}
              id={nameInputId}
              name="requested_name"
              type="text"
              className="field-input"
              value={requestedName}
              onChange={(event) => handleNameChange(event.target.value)}
              onBlur={handleNameBlur}
              maxLength={MAX_REQUESTED_NAME_LENGTH}
              autoComplete="name"
              enterKeyHint="next"
              required
              aria-invalid={nameError ? 'true' : 'false'}
              aria-describedby={nameError ? `${nameHintId} ${nameErrorId}` : nameHintId}
            />
            <p
              id={nameErrorId}
              className="field-error"
              aria-hidden={nameError ? undefined : 'true'}
            >
              {nameError ?? ''}
            </p>
          </div>

          <div className="field">
            <label htmlFor={flatInputId} className="field-label">
              Flat number <span aria-hidden="true">*</span>
            </label>
            <span id={flatHintId} className="field-hint">
              Free-text unit identifier, up to {MAX_REQUESTED_FLAT_LENGTH} characters (for example,
              302).
            </span>
            <input
              ref={flatInputRef}
              id={flatInputId}
              name="requested_flat_number"
              type="text"
              className="field-input"
              value={requestedFlatNumber}
              onChange={(event) => handleFlatChange(event.target.value)}
              onBlur={handleFlatBlur}
              maxLength={MAX_REQUESTED_FLAT_LENGTH}
              autoComplete="off"
              enterKeyHint="done"
              required
              aria-invalid={flatError ? 'true' : 'false'}
              aria-describedby={flatError ? `${flatHintId} ${flatErrorId}` : flatHintId}
            />
            <p
              id={flatErrorId}
              className="field-error"
              aria-hidden={flatError ? undefined : 'true'}
            >
              {flatError ?? ''}
            </p>
          </div>

          <div className="actions-row">
            <button type="submit" className="btn btn-primary btn-full" disabled={isSubmitting}>
              {isSubmitting ? 'Saving request...' : 'Submit Access Request'}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-full"
              onClick={handleCheckApprovalStatus}
              disabled={isCheckingStatus}
            >
              {isCheckingStatus ? 'Checking status...' : 'Check approval status'}
            </button>
          </div>
        </form>

        <div className="visually-hidden" aria-live="polite">
          {politeAnnouncement}
        </div>
      </section>
    </main>
  );
}
