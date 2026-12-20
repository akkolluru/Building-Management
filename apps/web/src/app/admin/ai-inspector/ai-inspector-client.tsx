'use client';

import { useRouter } from 'next/navigation';
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AI_INPUT_MODE_OPTIONS,
  AI_INSPECTOR_PAGE_SIZE,
  AI_PARSE_STATUS_OPTIONS,
  type AiInspectorFilters,
  type AiInspectorInputModeFilter,
  type AiInspectorPageResult,
  type AiInspectorStatusFilter,
  type AiParseLogRow,
  type AiParseLogsQueryClient,
  type AudioLoadGuard,
  buildAiInspectorHref,
  createAudioLoadGuard,
  createVoiceNoteSignedUrl,
  DEFAULT_AI_INSPECTOR_FILTERS,
  fetchAiParseLogsPage,
  formatAiInputMode,
  formatAiInspectorTimestampIst,
  formatAiParseStatus,
  formatConfirmedDiffEntries,
  formatLatencyMs,
  formatRawAiResponseJson,
  formatSkippedEntryIndices,
  getAiLogPreviewText,
  getAiParseStatusTone,
  getVoiceAudioState,
  VOICE_NOTE_SIGNED_URL_TTL_SECONDS,
} from '@/lib/admin/ai-inspector';
import { resolveDisplayName } from '@/lib/member/ledger';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

interface AiInspectorClientProps {
  initialPage: AiInspectorPageResult;
  initialFilters: AiInspectorFilters;
  displayNameLookup: Readonly<Record<string, string>>;
  initialSelectedLog?: AiParseLogRow | null;
}

interface FilterDraft {
  status: AiInspectorStatusFilter;
  input_mode: AiInspectorInputModeFilter;
  search: string;
}

function filtersToDraft(filters: AiInspectorFilters): FilterDraft {
  return {
    status: filters.status,
    input_mode: filters.input_mode,
    search: filters.search,
  };
}

function countActiveFilters(filters: AiInspectorFilters): number {
  let count = 0;
  if (filters.status !== 'all') count += 1;
  if (filters.input_mode !== 'all') count += 1;
  if (filters.search.trim().length > 0) count += 1;
  return count;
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

export function AiInspectorClient({
  initialPage,
  initialFilters,
  displayNameLookup,
  initialSelectedLog = null,
}: AiInspectorClientProps) {
  const router = useRouter();
  const idPrefix = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const audioLoadGuardRef = useRef<AudioLoadGuard>(
    createAudioLoadGuard(initialSelectedLog?.id ?? null),
  );

  const [pageData, setPageData] = useState<AiInspectorPageResult>(initialPage);
  const [appliedFilters, setAppliedFilters] = useState<AiInspectorFilters>(initialFilters);
  const [draft, setDraft] = useState<FilterDraft>(() => filtersToDraft(initialFilters));
  const [selectedLog, setSelectedLog] = useState<AiParseLogRow | null>(initialSelectedLog);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [signedAudioUrl, setSignedAudioUrl] = useState<string | null>(null);
  const [isLoadingAudio, setIsLoadingAudio] = useState(false);
  const [audioError, setAudioError] = useState<string | null>(null);

  useEffect(() => {
    setPageData(initialPage);
    setAppliedFilters(initialFilters);
    setDraft(filtersToDraft(initialFilters));
    setSelectedLog(initialSelectedLog);
    setErrorMessage(null);
  }, [initialPage, initialFilters, initialSelectedLog]);

  useEffect(() => {
    return attachLightDismissFallback(dialogRef.current);
  }, []);

  useEffect(() => {
    const guard = audioLoadGuardRef.current;
    return () => {
      guard.invalidate(null);
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    // Invalidate any in-flight signed-URL request and reset audio state whenever selection changes.
    audioLoadGuardRef.current.invalidate(selectedLog?.id ?? null);
    setSignedAudioUrl(null);
    setAudioError(null);
    setIsLoadingAudio(false);

    if (!dialog) {
      return;
    }

    if (selectedLog) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [selectedLog]);

  const activeFilterCount = useMemo(() => countActiveFilters(appliedFilters), [appliedFilters]);

  const totalPages = Math.max(1, Math.ceil(pageData.totalCount / pageData.pageSize));
  const rangeStart = pageData.rows.length === 0 ? 0 : (pageData.page - 1) * pageData.pageSize + 1;
  const rangeEnd = rangeStart === 0 ? 0 : rangeStart + pageData.rows.length - 1;

  async function loadPage(nextFilters: AiInspectorFilters): Promise<void> {
    setIsLoading(true);
    setErrorMessage(null);

    try {
      const supabase = getBrowserSupabaseClient();
      const result = await fetchAiParseLogsPage(
        supabase as unknown as AiParseLogsQueryClient,
        nextFilters,
        AI_INSPECTOR_PAGE_SIZE,
      );
      setPageData(result);
      setAppliedFilters(nextFilters);
      setSelectedLog(null);
      router.replace(buildAiInspectorHref(nextFilters), { scroll: false });
    } catch (err) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : 'Unable to load AI parser logs. Please try again.',
      );
    } finally {
      setIsLoading(false);
    }
  }

  function handleFilterSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const nextFilters: AiInspectorFilters = {
      status: draft.status,
      input_mode: draft.input_mode,
      search: draft.search.trim(),
      page: 1,
    };
    void loadPage(nextFilters);
  }

  function handleResetFilters(): void {
    setDraft(filtersToDraft(DEFAULT_AI_INSPECTOR_FILTERS));
    void loadPage(DEFAULT_AI_INSPECTOR_FILTERS);
  }

  function handleCloseDrawer(): void {
    const dialog = dialogRef.current;
    if (dialog?.open) {
      dialog.close();
    } else {
      setSelectedLog(null);
    }
  }

  async function handleLoadAudio(): Promise<void> {
    const targetLogId = selectedLog?.id ?? null;
    const storagePath = selectedLog?.audio_storage_path ?? null;
    if (!targetLogId || !storagePath || isLoadingAudio) {
      return;
    }

    const requestToken = audioLoadGuardRef.current.begin(targetLogId);

    setSignedAudioUrl(null);
    setAudioError(null);
    setIsLoadingAudio(true);

    try {
      const supabase = getBrowserSupabaseClient();
      const result = await createVoiceNoteSignedUrl(supabase, storagePath);
      if (!audioLoadGuardRef.current.isCurrent(requestToken, targetLogId)) {
        return;
      }
      if (!result.ok) {
        setAudioError(result.error);
        return;
      }
      setSignedAudioUrl(result.signedUrl);
    } finally {
      if (audioLoadGuardRef.current.isCurrent(requestToken, targetLogId)) {
        setIsLoadingAudio(false);
      }
    }
  }

  const selectedAudioState = selectedLog ? getVoiceAudioState(selectedLog) : null;
  const selectedSkippedIndices = useMemo(
    () => (selectedLog ? formatSkippedEntryIndices(selectedLog.skipped_entry_indices) : []),
    [selectedLog],
  );
  const selectedConfirmedDiffs = useMemo(
    () => (selectedLog ? formatConfirmedDiffEntries(selectedLog.final_confirmed_diff) : []),
    [selectedLog],
  );
  const selectedRawJson = useMemo(
    () => (selectedLog ? formatRawAiResponseJson(selectedLog.raw_ai_response) : null),
    [selectedLog],
  );

  const headingId = `${idPrefix}-heading`;
  const tableCaptionId = `${idPrefix}-table-caption`;
  const statusFieldId = `${idPrefix}-status`;
  const inputModeFieldId = `${idPrefix}-input-mode`;
  const searchFieldId = `${idPrefix}-search`;
  const drawerHeadingId = `${idPrefix}-drawer-heading`;

  return (
    <div className="admin-page-stack">
      <section className="card" aria-labelledby={headingId}>
        <div className="section-header-row">
          <header className="card-header">
            <p className="eyebrow">Governance &amp; Diagnostics</p>
            <h1 id={headingId}>AI Parser Debug Inspector</h1>
            <p className="lead">
              Inspect voice and text AI parsing logs, verbatim transcripts, user edits, skipped
              entries, and raw model JSON responses. Voice recordings load lazily on demand.
            </p>
          </header>
          <span className="count-pill" data-testid="ai-inspector-total-count">
            {pageData.totalCount} log{pageData.totalCount === 1 ? '' : 's'}
          </span>
        </div>

        <form
          className="audit-filter-form"
          onSubmit={handleFilterSubmit}
          aria-label="Filter AI parse logs"
          data-testid="ai-inspector-filter-form"
        >
          <div className="audit-filter-grid">
            <div className="field">
              <label htmlFor={statusFieldId} className="field-label">
                Status
              </label>
              <select
                id={statusFieldId}
                name="status"
                className="field-input"
                value={draft.status}
                onChange={(event) =>
                  setDraft((prev) => ({
                    ...prev,
                    status: event.target.value as AiInspectorStatusFilter,
                  }))
                }
                data-testid="ai-inspector-filter-status"
              >
                {AI_PARSE_STATUS_OPTIONS.map((option) => (
                  <option key={option} value={option}>
                    {option === 'all' ? 'All statuses' : formatAiParseStatus(option)}
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label htmlFor={inputModeFieldId} className="field-label">
                Input Mode
              </label>
              <select
                id={inputModeFieldId}
                name="input_mode"
                className="field-input"
                value={draft.input_mode}
                onChange={(event) =>
                  setDraft((prev) => ({
                    ...prev,
                    input_mode: event.target.value as AiInspectorInputModeFilter,
                  }))
                }
                data-testid="ai-inspector-filter-input-mode"
              >
                {AI_INPUT_MODE_OPTIONS.map((option) => (
                  <option key={option} value={option}>
                    {option === 'all' ? 'All modes' : formatAiInputMode(option)}
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label htmlFor={searchFieldId} className="field-label">
                Search
              </label>
              <input
                id={searchFieldId}
                name="search"
                type="search"
                className="field-input"
                placeholder="Transcript, raw text, or error message…"
                autoComplete="off"
                value={draft.search}
                onChange={(event) =>
                  setDraft((prev) => ({
                    ...prev,
                    search: event.target.value,
                  }))
                }
                data-testid="ai-inspector-filter-search"
              />
            </div>
          </div>

          <div className="audit-filter-actions">
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={isLoading}
              data-testid="ai-inspector-filter-apply"
            >
              {isLoading ? 'Loading…' : 'Apply Filters'}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={
                isLoading ||
                (activeFilterCount === 0 &&
                  draft.status === 'all' &&
                  draft.input_mode === 'all' &&
                  draft.search.trim().length === 0)
              }
              onClick={handleResetFilters}
              data-testid="ai-inspector-filter-reset"
            >
              Reset
            </button>
            {activeFilterCount > 0 ? (
              <span className="field-hint" data-testid="ai-inspector-active-filter-count">
                {activeFilterCount} active filter{activeFilterCount === 1 ? '' : 's'}
              </span>
            ) : null}
          </div>
        </form>

        {errorMessage ? (
          <div className="alert alert-error" role="alert" data-testid="ai-inspector-error-banner">
            <strong>Could not load AI parser logs:</strong> {errorMessage}
          </div>
        ) : null}
      </section>

      <section className="card" aria-labelledby={tableCaptionId}>
        <div className="section-header-row">
          <div>
            <h2 id={tableCaptionId}>Parse Logs</h2>
            <p className="field-hint">
              Ordered newest first. Click any row to open the debug inspector drawer.
            </p>
          </div>
          {pageData.totalCount > 0 ? (
            <span className="field-hint tabular-amount" data-testid="ai-inspector-page-summary">
              Showing {rangeStart}–{rangeEnd} of {pageData.totalCount} · Page {pageData.page} of{' '}
              {totalPages}
            </span>
          ) : null}
        </div>

        {pageData.rows.length === 0 ? (
          <div className="alert alert-info" role="status" data-testid="ai-inspector-empty-state">
            {activeFilterCount > 0
              ? 'No AI parse logs match the selected filters.'
              : 'No AI parse logs recorded yet.'}
          </div>
        ) : (
          <div
            tabIndex={0}
            role="region"
            aria-labelledby={tableCaptionId}
            className="table-wrapper"
          >
            <table className="admin-table" data-testid="ai-inspector-list">
              <thead>
                <tr>
                  <th scope="col">Timestamp (IST)</th>
                  <th scope="col">Creator</th>
                  <th scope="col">Mode</th>
                  <th scope="col">Status</th>
                  <th scope="col">Entries</th>
                  <th scope="col">Model</th>
                  <th scope="col">Latency</th>
                  <th scope="col">Preview</th>
                  <th scope="col">Inspect</th>
                </tr>
              </thead>
              <tbody>
                {pageData.rows.map((row) => {
                  const statusTone = getAiParseStatusTone(row.status);
                  const creatorName = resolveDisplayName(row.created_by, displayNameLookup);
                  const previewText = getAiLogPreviewText(row);
                  const isSelected = selectedLog?.id === row.id;

                  return (
                    <tr
                      key={row.id}
                      className={isSelected ? 'audit-log-row--expanded' : undefined}
                      onClick={() => setSelectedLog(row)}
                      style={{ cursor: 'pointer' }}
                      data-testid={`ai-inspector-row-${row.id}`}
                    >
                      <td data-label="Timestamp (IST)" className="tabular-amount">
                        {formatAiInspectorTimestampIst(row.created_at)}
                      </td>
                      <td data-label="Creator">{creatorName}</td>
                      <td data-label="Mode">
                        <span
                          className={`config-badge ${
                            row.input_mode === 'voice'
                              ? 'config-badge--credit'
                              : 'config-badge--default'
                          }`}
                        >
                          {formatAiInputMode(row.input_mode)}
                        </span>
                      </td>
                      <td data-label="Status">
                        <span className={`audit-action-badge audit-action-badge--${statusTone}`}>
                          {formatAiParseStatus(row.status)}
                        </span>
                      </td>
                      <td data-label="Entries" className="tabular-amount">
                        {row.parsed_entry_count}
                      </td>
                      <td data-label="Model">
                        <span className="code-pill">{row.model_name ?? '—'}</span>
                      </td>
                      <td data-label="Latency" className="tabular-amount">
                        {formatLatencyMs(row.latency_ms)}
                      </td>
                      <td data-label="Preview">
                        <span className="audit-reason-text break-anywhere">{previewText}</span>
                      </td>
                      <td data-label="Inspect">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={(event) => {
                            event.stopPropagation();
                            setSelectedLog(row);
                          }}
                          data-testid={`ai-inspector-inspect-${row.id}`}
                        >
                          Inspect
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <nav className="audit-pagination" aria-label="AI parser logs pagination">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={isLoading || pageData.page <= 1}
            onClick={() => void loadPage({ ...appliedFilters, page: pageData.page - 1 })}
            data-testid="ai-inspector-prev-page"
          >
            Previous
          </button>
          <span className="field-hint tabular-amount">
            Page {pageData.page} of {totalPages}
          </span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={isLoading || !pageData.hasMore}
            onClick={() => void loadPage({ ...appliedFilters, page: pageData.page + 1 })}
            data-testid="ai-inspector-next-page"
          >
            Next
          </button>
        </nav>
      </section>

      <dialog
        ref={dialogRef}
        className="admin-drawer-dialog"
        aria-labelledby={drawerHeadingId}
        {...({ closedby: 'any' } as Record<string, string>)}
        onClose={() => {
          if (dialogRef.current) {
            dialogRef.current.returnValue = '';
          }
          audioLoadGuardRef.current.invalidate(null);
          setSignedAudioUrl(null);
          setAudioError(null);
          setIsLoadingAudio(false);
          setSelectedLog(null);
        }}
        data-testid="ai-inspector-detail"
      >
        <div className="admin-drawer-panel">
          <header className="admin-drawer-header">
            <div className="admin-drawer-title-group">
              <p className="eyebrow">AI Parse Log</p>
              <h1 id={drawerHeadingId} className="admin-dialog-title">
                Parse Inspector Detail
              </h1>
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={handleCloseDrawer}
              data-testid="ai-inspector-drawer-close"
            >
              Close
            </button>
          </header>

          {selectedLog ? (
            <div className="admin-drawer-body">
              <div className="admin-status-pills">
                <span
                  className={`config-badge ${
                    selectedLog.input_mode === 'voice'
                      ? 'config-badge--credit'
                      : 'config-badge--default'
                  }`}
                >
                  {formatAiInputMode(selectedLog.input_mode)}
                </span>
                <span
                  className={`audit-action-badge audit-action-badge--${getAiParseStatusTone(
                    selectedLog.status,
                  )}`}
                >
                  {formatAiParseStatus(selectedLog.status)}
                </span>
                <span className="code-pill">{selectedLog.model_name ?? 'No model'}</span>
              </div>

              <div className="detail-grid">
                <div className="detail-tile">
                  <span className="detail-tile-label">Log ID</span>
                  <code className="audit-entity-id break-anywhere">{selectedLog.id}</code>
                </div>
                <div className="detail-tile">
                  <span className="detail-tile-label">Client Request ID</span>
                  <code className="audit-entity-id break-anywhere">
                    {selectedLog.client_request_id}
                  </code>
                </div>
                <div className="detail-tile">
                  <span className="detail-tile-label">Creator</span>
                  <span className="detail-tile-value">
                    {resolveDisplayName(selectedLog.created_by, displayNameLookup)}
                  </span>
                </div>
                <div className="detail-tile">
                  <span className="detail-tile-label">Created At (IST)</span>
                  <span className="detail-tile-value tabular-amount">
                    {formatAiInspectorTimestampIst(selectedLog.created_at)}
                  </span>
                </div>
                <div className="detail-tile">
                  <span className="detail-tile-label">Latency</span>
                  <span className="detail-tile-value tabular-amount">
                    {formatLatencyMs(selectedLog.latency_ms)}
                  </span>
                </div>
                <div className="detail-tile">
                  <span className="detail-tile-label">Parsed Entries</span>
                  <span className="detail-tile-value tabular-amount">
                    {selectedLog.parsed_entry_count}
                  </span>
                </div>
              </div>

              {selectedAudioState !== 'text' ? (
                <section className="admin-receipt-section" aria-label="Voice audio recording">
                  <span className="detail-tile-label">Voice Audio Recording</span>

                  {selectedAudioState === 'purged' ? (
                    <div>
                      <p data-testid="audio-purged-state">Audio purged</p>
                      {selectedLog.audio_purged_at ? (
                        <p className="field-hint tabular-amount">
                          Purged at {formatAiInspectorTimestampIst(selectedLog.audio_purged_at)}
                        </p>
                      ) : null}
                    </div>
                  ) : (
                    <div className="admin-receipt-viewer">
                      {!signedAudioUrl ? (
                        <div>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={isLoadingAudio}
                            onClick={() => void handleLoadAudio()}
                            data-testid="load-audio-btn"
                          >
                            {isLoadingAudio ? 'Loading Audio…' : 'Load & Play Audio'}
                          </button>
                          <p className="field-hint">
                            Generates a private {Math.floor(VOICE_NOTE_SIGNED_URL_TTL_SECONDS / 60)}
                            -minute signed link on demand.
                          </p>
                        </div>
                      ) : (
                        <div className="admin-receipt-preview-box">
                          <audio
                            key={signedAudioUrl}
                            controls
                            preload="metadata"
                            data-testid="voice-audio-player"
                          >
                            <source src={signedAudioUrl} type="audio/mp4" />
                          </audio>
                          <div>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              disabled={isLoadingAudio}
                              onClick={() => void handleLoadAudio()}
                              data-testid="refresh-audio-btn"
                            >
                              {isLoadingAudio ? 'Refreshing…' : 'Refresh Audio Link'}
                            </button>
                          </div>
                        </div>
                      )}

                      {audioError ? (
                        <div className="alert alert-error" role="alert" data-testid="audio-error">
                          <strong>Audio load failed:</strong> {audioError}
                        </div>
                      ) : null}
                    </div>
                  )}
                </section>
              ) : null}

              {selectedLog.error_message ? (
                <div className="alert alert-error" role="alert" data-testid="ai-log-error-message">
                  <strong>Parse Error:</strong>{' '}
                  <span className="break-anywhere">{selectedLog.error_message}</span>
                </div>
              ) : null}

              {selectedLog.transcript ? (
                <section className="admin-receipt-section" aria-label="Verbatim transcript">
                  <span className="detail-tile-label">Verbatim Transcript</span>
                  <p className="break-anywhere" data-testid="ai-log-transcript">
                    {selectedLog.transcript}
                  </p>
                </section>
              ) : null}

              {selectedLog.raw_text_input ? (
                <section className="admin-receipt-section" aria-label="Raw text input">
                  <span className="detail-tile-label">Raw Text Input</span>
                  <p className="break-anywhere" data-testid="ai-log-raw-text">
                    {selectedLog.raw_text_input}
                  </p>
                </section>
              ) : null}

              <section className="admin-receipt-section" aria-label="Skipped entry indices">
                <span className="detail-tile-label">Skipped Entry Indices</span>
                <div className="admin-status-pills" data-testid="skipped-indices">
                  {selectedSkippedIndices.length === 0 ? (
                    <span className="field-hint">None</span>
                  ) : (
                    selectedSkippedIndices.map((idx) => (
                      <span
                        key={idx}
                        className="audit-action-badge audit-action-badge--warning"
                      >
                        Entry #{idx}
                      </span>
                    ))
                  )}
                </div>
              </section>

              <section className="admin-receipt-section" aria-label="Confirmed entry diffs">
                <span className="detail-tile-label">Final Confirmed Diffs</span>
                <div className="audit-diff-viewer" data-testid="confirmed-diffs">
                  {selectedConfirmedDiffs.length === 0 ? (
                    <span className="field-hint">No confirmed entry diffs recorded.</span>
                  ) : (
                    selectedConfirmedDiffs.map((entry) => (
                      <div key={entry.entryKey} className="detail-tile">
                        <span className="detail-tile-label">
                          {entry.entryIndex !== null
                            ? `Entry #${entry.entryIndex}`
                            : `Entry ${entry.entryKey}`}
                        </span>
                        {entry.confirmedWithoutEdits ? (
                          <span className="field-hint">Confirmed without edits</span>
                        ) : (
                          <div className="table-wrapper">
                            <table className="admin-table allocation-preview-table">
                              <thead>
                                <tr>
                                  <th scope="col">Field</th>
                                  <th scope="col">Before</th>
                                  <th scope="col">After</th>
                                </tr>
                              </thead>
                              <tbody>
                                {entry.fields.map((field) => (
                                  <tr key={field.field}>
                                    <td data-label="Field">{field.label}</td>
                                    <td data-label="Before" className="break-anywhere">
                                      {field.beforeDisplay}
                                    </td>
                                    <td data-label="After" className="break-anywhere">
                                      {field.afterDisplay}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </section>

              <section className="audit-raw-json-pane" aria-label="Raw AI response JSON">
                <span className="audit-raw-json-label">Raw AI Response JSON</span>
                {selectedRawJson ? (
                  <pre className="audit-raw-json-pre" data-testid="raw-ai-json">
                    {selectedRawJson}
                  </pre>
                ) : (
                  <p className="field-hint" data-testid="raw-ai-json">
                    No raw AI response recorded.
                  </p>
                )}
              </section>
            </div>
          ) : null}

          <footer className="admin-drawer-footer">
            <button type="button" className="btn btn-secondary btn-sm" onClick={handleCloseDrawer}>
              Close
            </button>
          </footer>
        </div>
      </dialog>
    </div>
  );
}
