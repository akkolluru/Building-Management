'use client';

import { APK_RELEASES_URL_PREFIX, type AppReleaseConfigRow } from '@repo/shared';
import { useRouter } from 'next/navigation';
import { type FormEvent, useId, useMemo, useRef, useState } from 'react';
import {
  hasReleaseBinaryOrNameChanged,
  isPlaceholderSha256,
  MAX_RELEASE_NOTES_LENGTH,
  MAX_RELEASE_REASON_LENGTH,
  MAX_VERSION_NAME_LENGTH,
  mapReleaseRpcError,
  type ReleaseFieldErrors,
  type ReleaseFieldName,
  type ReleaseFormValues,
  releaseRowToFormValues,
  validateAndBuildReleaseUpdate,
  validateReleaseField,
} from '@/lib/admin/release';
import { formatIstTimestamp } from '@/lib/admin/users';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

interface ReleaseConfigClientProps {
  initialConfig: AppReleaseConfigRow;
}

export function ReleaseConfigClient({ initialConfig }: ReleaseConfigClientProps) {
  const router = useRouter();
  const idPrefix = useId();

  const [persistedConfig, setPersistedConfig] = useState<AppReleaseConfigRow>(initialConfig);
  const [values, setValues] = useState<ReleaseFormValues>(() =>
    releaseRowToFormValues(initialConfig),
  );
  const [fieldErrors, setFieldErrors] = useState<ReleaseFieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const fieldRefs = useRef<
    Partial<Record<ReleaseFieldName, HTMLInputElement | HTMLTextAreaElement | null>>
  >({});

  const binaryOrNameChanged = useMemo(
    () => hasReleaseBinaryOrNameChanged(values, persistedConfig),
    [values, persistedConfig],
  );

  const minAllowedVersionCode = binaryOrNameChanged
    ? persistedConfig.latest_apk_version_code + 1
    : persistedConfig.latest_apk_version_code;

  const setFieldRef =
    (field: ReleaseFieldName) => (el: HTMLInputElement | HTMLTextAreaElement | null) => {
      fieldRefs.current[field] = el;
    };

  const handleFieldChange = (field: ReleaseFieldName, nextValue: string) => {
    const nextValues: ReleaseFormValues = { ...values, [field]: nextValue };
    setValues(nextValues);
    setFormError(null);
    setFormSuccess(null);

    if (fieldErrors[field]) {
      const nextErr = validateReleaseField(field, nextValues, persistedConfig);
      if (nextErr === null) {
        setFieldErrors((prev) => {
          const copy = { ...prev };
          delete copy[field];
          return copy;
        });
      }
    }

    // Re-check versionCode error dynamically when binary/name fields change
    if (
      (field === 'apkUrl' || field === 'sha256' || field === 'versionName') &&
      fieldErrors.versionCode
    ) {
      const vcErr = validateReleaseField('versionCode', nextValues, persistedConfig);
      if (vcErr === null) {
        setFieldErrors((prev) => {
          const copy = { ...prev };
          delete copy.versionCode;
          return copy;
        });
      }
    }
  };

  const handleFieldBlur = (field: ReleaseFieldName) => {
    const err = validateReleaseField(field, values, persistedConfig);
    setFieldErrors((prev) => {
      if (err === null) {
        if (!prev[field]) {
          return prev;
        }
        const copy = { ...prev };
        delete copy[field];
        return copy;
      }
      return { ...prev, [field]: err };
    });
  };

  const handleReset = () => {
    setValues(releaseRowToFormValues(persistedConfig));
    setFieldErrors({});
    setFormError(null);
    setFormSuccess(null);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmitting) {
      return;
    }

    setFormError(null);
    setFormSuccess(null);

    const validation = validateAndBuildReleaseUpdate(values, persistedConfig);
    if (!validation.ok) {
      setFieldErrors(validation.fieldErrors);
      setFormError(validation.summaryError);
      if (validation.firstInvalidField) {
        fieldRefs.current[validation.firstInvalidField]?.focus();
      }
      return;
    }

    setFieldErrors({});
    setIsSubmitting(true);

    try {
      const supabase = getBrowserSupabaseClient();
      const { data, error } = await supabase.rpc('admin_update_release_config', validation.params);

      if (error || !data) {
        setFormError(mapReleaseRpcError(error));
        return;
      }

      const updated = data as AppReleaseConfigRow;
      setPersistedConfig(updated);
      setValues(releaseRowToFormValues(updated));
      setFormSuccess(
        validation.binaryOrNameChanged
          ? `Published Android APK release v${updated.latest_apk_version_name} (code ${updated.latest_apk_version_code}) and recorded it in the audit log.`
          : `Updated release notes for v${updated.latest_apk_version_name} (code ${updated.latest_apk_version_code}) and recorded it in the audit log.`,
      );
      router.refresh();
    } catch (err) {
      setFormError(
        err instanceof Error
          ? err.message
          : 'Unexpected network error while updating release configuration. Please try again.',
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const fieldId = (name: string) => `${idPrefix}-${name}`;
  const hintId = (name: string) => `${idPrefix}-${name}-hint`;
  const errorId = (name: string) => `${idPrefix}-${name}-error`;

  const describedBy = (name: ReleaseFieldName) => {
    const ids = [hintId(name)];
    if (fieldErrors[name]) {
      ids.push(errorId(name));
    }
    return ids.join(' ');
  };

  const headingId = `${idPrefix}-heading`;

  return (
    <div className="admin-page-stack">
      <section className="card" aria-labelledby={headingId}>
        <header className="card-header">
          <p className="eyebrow">Configuration</p>
          <h1 id={headingId}>Android APK Release Config</h1>
          <p className="lead">
            Manage the public Android APK version metadata returned by{' '}
            <code className="code-pill">/api/app-version</code>. Enforces the pinned GitHub Releases
            URL prefix, 64-character hexadecimal SHA-256 checksum, and monotonic version codes.
          </p>
        </header>

        <div className="detail-grid" aria-label="Current published APK release">
          <div className="detail-tile">
            <span className="detail-tile-label">Version Code</span>
            <span className="detail-tile-value tabular-amount" data-testid="saved-version-code">
              {persistedConfig.latest_apk_version_code}
            </span>
          </div>
          <div className="detail-tile">
            <span className="detail-tile-label">Version Name</span>
            <span className="detail-tile-value" data-testid="saved-version-name">
              v{persistedConfig.latest_apk_version_name}
            </span>
          </div>
          <div className="detail-tile">
            <span className="detail-tile-label">Checksum Status</span>
            <span className="detail-tile-value" data-testid="saved-sha256-status">
              {isPlaceholderSha256(persistedConfig.latest_apk_sha256)
                ? 'Placeholder (Needs Real Build)'
                : 'Verified 64-Hex SHA-256'}
            </span>
          </div>
        </div>

        <div className="saved-summary" aria-label="Published release artifact details">
          <dl>
            <div className="saved-summary-item">
              <dt>APK URL:</dt>
              <dd>
                <code className="code-pill" data-testid="saved-apk-url">
                  {persistedConfig.latest_apk_url}
                </code>
              </dd>
            </div>
            <div className="saved-summary-item">
              <dt>SHA-256:</dt>
              <dd>
                <code className="code-pill" data-testid="saved-apk-sha256">
                  {persistedConfig.latest_apk_sha256}
                </code>
              </dd>
            </div>
            <div className="saved-summary-item">
              <dt>Release Notes:</dt>
              <dd data-testid="saved-release-notes">
                {persistedConfig.release_notes || 'No release notes published yet.'}
              </dd>
            </div>
          </dl>
        </div>

        <p className="field-hint">
          Last updated: <strong>{formatIstTimestamp(persistedConfig.updated_at)}</strong>
        </p>

        {formError ? (
          <div className="alert alert-error" role="alert" data-testid="release-error-banner">
            <strong>Could not update release config:</strong>
            <span>{formError}</span>
          </div>
        ) : null}

        {formSuccess ? (
          <div className="alert alert-success" role="status" data-testid="release-success-banner">
            <strong>Release config updated:</strong>
            <span>{formSuccess}</span>
          </div>
        ) : null}

        <form
          className="form-stack"
          method="post"
          noValidate
          aria-labelledby={headingId}
          onSubmit={handleSubmit}
        >
          <fieldset className="settings-fieldset">
            <legend className="settings-legend">Version &amp; Monotonicity</legend>

            <div className="settings-grid">
              <div className="field">
                <label className="field-label" htmlFor={fieldId('versionCode')}>
                  Latest APK Version Code <span aria-hidden="true">*</span>
                </label>
                <span id={hintId('versionCode')} className="field-hint">
                  {binaryOrNameChanged
                    ? `Binary or version name changed — must be strictly greater than ${persistedConfig.latest_apk_version_code} (min ${minAllowedVersionCode}).`
                    : `Release-notes-only edit — may stay at ${persistedConfig.latest_apk_version_code} or increase.`}
                </span>
                <input
                  ref={setFieldRef('versionCode')}
                  id={fieldId('versionCode')}
                  name="latest_apk_version_code"
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                  className="field-input tabular-amount"
                  value={values.versionCode}
                  aria-invalid={fieldErrors.versionCode ? 'true' : 'false'}
                  aria-describedby={describedBy('versionCode')}
                  onChange={(e) => handleFieldChange('versionCode', e.target.value)}
                  onBlur={() => handleFieldBlur('versionCode')}
                />
                {fieldErrors.versionCode ? (
                  <p id={errorId('versionCode')} className="field-error">
                    Error: {fieldErrors.versionCode}
                  </p>
                ) : null}
              </div>

              <div className="field">
                <label className="field-label" htmlFor={fieldId('versionName')}>
                  Latest APK Version Name <span aria-hidden="true">*</span>
                </label>
                <span id={hintId('versionName')} className="field-hint">
                  Semantic version label (e.g., 1.1.0, max {MAX_VERSION_NAME_LENGTH} characters).
                </span>
                <input
                  ref={setFieldRef('versionName')}
                  id={fieldId('versionName')}
                  name="latest_apk_version_name"
                  type="text"
                  maxLength={MAX_VERSION_NAME_LENGTH}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                  className="field-input"
                  value={values.versionName}
                  aria-invalid={fieldErrors.versionName ? 'true' : 'false'}
                  aria-describedby={describedBy('versionName')}
                  onChange={(e) => handleFieldChange('versionName', e.target.value)}
                  onBlur={() => handleFieldBlur('versionName')}
                />
                {fieldErrors.versionName ? (
                  <p id={errorId('versionName')} className="field-error">
                    Error: {fieldErrors.versionName}
                  </p>
                ) : null}
              </div>
            </div>
          </fieldset>

          <fieldset className="settings-fieldset">
            <legend className="settings-legend">Pinned GitHub Release Artifact</legend>

            <div className="field">
              <label className="field-label" htmlFor={fieldId('apkUrl')}>
                Latest APK Download URL <span aria-hidden="true">*</span>
              </label>
              <span id={hintId('apkUrl')} className="field-hint">
                Must start with <code className="code-pill">{APK_RELEASES_URL_PREFIX}</code>, end
                with <code className="code-pill">.apk</code>, and omit query/hash,{' '}
                <code className="code-pill">..</code>, or <code className="code-pill">@</code>.
              </span>
              <input
                ref={setFieldRef('apkUrl')}
                id={fieldId('apkUrl')}
                name="latest_apk_url"
                type="url"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                required
                className="field-input"
                value={values.apkUrl}
                aria-invalid={fieldErrors.apkUrl ? 'true' : 'false'}
                aria-describedby={describedBy('apkUrl')}
                onChange={(e) => handleFieldChange('apkUrl', e.target.value)}
                onBlur={() => handleFieldBlur('apkUrl')}
              />
              {fieldErrors.apkUrl ? (
                <p id={errorId('apkUrl')} className="field-error">
                  Error: {fieldErrors.apkUrl}
                </p>
              ) : null}
            </div>

            <div className="field">
              <label className="field-label" htmlFor={fieldId('sha256')}>
                APK SHA-256 Checksum <span aria-hidden="true">*</span>
              </label>
              <span id={hintId('sha256')} className="field-hint">
                Exactly 64 hexadecimal characters (normalized to lowercase on save). Verified by the
                Android app before installing updates.
              </span>
              <input
                ref={setFieldRef('sha256')}
                id={fieldId('sha256')}
                name="latest_apk_sha256"
                type="text"
                maxLength={64}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                required
                className="field-input"
                value={values.sha256}
                aria-invalid={fieldErrors.sha256 ? 'true' : 'false'}
                aria-describedby={describedBy('sha256')}
                onChange={(e) => handleFieldChange('sha256', e.target.value)}
                onBlur={() => handleFieldBlur('sha256')}
              />
              <p className="field-hint">{values.sha256.trim().length}/64 hex characters</p>
              {fieldErrors.sha256 ? (
                <p id={errorId('sha256')} className="field-error">
                  Error: {fieldErrors.sha256}
                </p>
              ) : null}
            </div>

            <div className="field">
              <label className="field-label" htmlFor={fieldId('releaseNotes')}>
                Release Notes
              </label>
              <span id={hintId('releaseNotes')} className="field-hint">
                Shown in the Android update banner (max {MAX_RELEASE_NOTES_LENGTH} characters).
                Editing notes alone does not require incrementing version code.
              </span>
              <textarea
                ref={setFieldRef('releaseNotes')}
                id={fieldId('releaseNotes')}
                name="release_notes"
                rows={4}
                maxLength={MAX_RELEASE_NOTES_LENGTH}
                className="field-input field-textarea"
                value={values.releaseNotes}
                aria-invalid={fieldErrors.releaseNotes ? 'true' : 'false'}
                aria-describedby={describedBy('releaseNotes')}
                onChange={(e) => handleFieldChange('releaseNotes', e.target.value)}
                onBlur={() => handleFieldBlur('releaseNotes')}
              />
              <p className="field-hint">
                {values.releaseNotes.length}/{MAX_RELEASE_NOTES_LENGTH} characters
              </p>
              {fieldErrors.releaseNotes ? (
                <p id={errorId('releaseNotes')} className="field-error">
                  Error: {fieldErrors.releaseNotes}
                </p>
              ) : null}
            </div>
          </fieldset>

          <fieldset className="settings-fieldset">
            <legend className="settings-legend">Audit Log Reason</legend>

            <div className="field">
              <label className="field-label" htmlFor={fieldId('reason')}>
                Reason for Change <span aria-hidden="true">*</span>
              </label>
              <span id={hintId('reason')} className="field-hint">
                Required ({MAX_RELEASE_REASON_LENGTH} characters max). Stored permanently in the
                append-only audit log.
              </span>
              <textarea
                ref={setFieldRef('reason')}
                id={fieldId('reason')}
                name="reason"
                rows={3}
                maxLength={MAX_RELEASE_REASON_LENGTH}
                required
                className="field-input field-textarea"
                placeholder="e.g., Published v1.1.0 signed APK with receipt compression fix"
                value={values.reason}
                aria-invalid={fieldErrors.reason ? 'true' : 'false'}
                aria-describedby={describedBy('reason')}
                onChange={(e) => handleFieldChange('reason', e.target.value)}
                onBlur={() => handleFieldBlur('reason')}
              />
              {fieldErrors.reason ? (
                <p id={errorId('reason')} className="field-error">
                  Error: {fieldErrors.reason}
                </p>
              ) : null}
            </div>
          </fieldset>

          <div className="actions-row">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={isSubmitting}
              data-testid="release-save-button"
            >
              {isSubmitting ? 'Publishing…' : 'Save Release Config'}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={isSubmitting}
              onClick={handleReset}
            >
              Reset Changes
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
