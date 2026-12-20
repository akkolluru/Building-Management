'use client';

import { useRouter } from 'next/navigation';
import { Fragment, type FormEvent, useEffect, useId, useMemo, useState } from 'react';
import { AuditDiffViewer } from '@/app/admin/audit/audit-diff-viewer';
import {
  AUDIT_ACTIONS,
  AUDIT_ENTITY_TYPES,
  AUDIT_PAGE_SIZE,
  type AuditAction,
  type AuditActorOption,
  type AuditEntityType,
  type AuditFilters,
  type AuditLogsQueryClient,
  type AuditPageResult,
  buildAuditTrailHref,
  fetchAuditLogsPage,
  formatAuditAction,
  formatAuditEntityType,
  formatAuditTimestampIst,
  getAuditActionTone,
} from '@/lib/admin/audit';
import { getBrowserSupabaseClient } from '@/lib/supabase/browser';

interface AuditLogClientProps {
  initialPage: AuditPageResult;
  initialFilters: AuditFilters;
  actors: AuditActorOption[];
  flatNumberLookup: Readonly<Record<string, string>>;
}

interface FilterDraft {
  entity_type: AuditEntityType | '';
  action: AuditAction | '';
  actor_id: string;
  entity_id: string;
}

function filtersToDraft(filters: AuditFilters): FilterDraft {
  return {
    entity_type: filters.entity_type ?? '',
    action: filters.action ?? '',
    actor_id: filters.actor_id ?? '',
    entity_id: filters.entity_id ?? '',
  };
}

function draftToFilters(draft: FilterDraft): AuditFilters {
  const next: AuditFilters = {};
  if (draft.entity_type) {
    next.entity_type = draft.entity_type;
  }
  if (draft.action) {
    next.action = draft.action;
  }
  if (draft.actor_id.trim()) {
    next.actor_id = draft.actor_id.trim();
  }
  if (draft.entity_id.trim()) {
    next.entity_id = draft.entity_id.trim();
  }
  return next;
}

function buildAuditPageUrl(filters: AuditFilters, page: number): string {
  const baseHref = buildAuditTrailHref(filters);
  if (page <= 1) {
    return baseHref;
  }
  return baseHref.includes('?') ? `${baseHref}&page=${page}` : `${baseHref}?page=${page}`;
}

function countActiveFilters(filters: AuditFilters): number {
  let count = 0;
  if (filters.entity_type) count += 1;
  if (filters.action) count += 1;
  if (filters.actor_id) count += 1;
  if (filters.entity_id) count += 1;
  return count;
}

export function AuditLogClient({
  initialPage,
  initialFilters,
  actors,
  flatNumberLookup,
}: AuditLogClientProps) {
  const router = useRouter();
  const idPrefix = useId();

  const [pageData, setPageData] = useState<AuditPageResult>(initialPage);
  const [appliedFilters, setAppliedFilters] = useState<AuditFilters>(initialFilters);
  const [draft, setDraft] = useState<FilterDraft>(() => filtersToDraft(initialFilters));
  const [expandedRowIds, setExpandedRowIds] = useState<ReadonlySet<string>>(() => new Set());
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    setPageData(initialPage);
    setAppliedFilters(initialFilters);
    setDraft(filtersToDraft(initialFilters));
    setExpandedRowIds(new Set());
    setErrorMessage(null);
  }, [initialPage, initialFilters]);

  const actorById = useMemo(() => {
    const map = new Map<string, AuditActorOption>();
    for (const actor of actors) {
      map.set(actor.id, actor);
    }
    return map;
  }, [actors]);

  const activeFilterCount = useMemo(() => countActiveFilters(appliedFilters), [appliedFilters]);

  const totalPages = Math.max(1, Math.ceil(pageData.totalCount / pageData.pageSize));
  const rangeStart = pageData.rows.length === 0 ? 0 : (pageData.page - 1) * pageData.pageSize + 1;
  const rangeEnd = rangeStart === 0 ? 0 : rangeStart + pageData.rows.length - 1;

  async function loadAuditPage(nextFilters: AuditFilters, nextPage: number): Promise<void> {
    setIsLoading(true);
    setErrorMessage(null);

    try {
      const supabase = getBrowserSupabaseClient();
      const result = await fetchAuditLogsPage(
        supabase as unknown as AuditLogsQueryClient,
        nextFilters,
        nextPage,
        AUDIT_PAGE_SIZE,
      );
      setPageData(result);
      setAppliedFilters(nextFilters);
      setExpandedRowIds(new Set());
      router.replace(buildAuditPageUrl(nextFilters, result.page), { scroll: false });
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Unable to load audit log entries. Please try again.',
      );
    } finally {
      setIsLoading(false);
    }
  }

  function handleFilterSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const nextFilters = draftToFilters(draft);
    void loadAuditPage(nextFilters, 1);
  }

  function handleClearFilters(): void {
    const emptyDraft: FilterDraft = {
      entity_type: '',
      action: '',
      actor_id: '',
      entity_id: '',
    };
    setDraft(emptyDraft);
    void loadAuditPage({}, 1);
  }

  function toggleRowExpanded(rowId: string): void {
    setExpandedRowIds((prev) => {
      const next = new Set(prev);
      if (next.has(rowId)) {
        next.delete(rowId);
      } else {
        next.add(rowId);
      }
      return next;
    });
  }

  function resolveActorDisplay(actorId: string): { primary: string; secondary: string | null } {
    const actor = actorById.get(actorId);
    if (!actor) {
      return { primary: `${actorId.slice(0, 8)}…`, secondary: null };
    }
    const name = actor.full_name.trim() || actor.email;
    return {
      primary: name,
      secondary: actor.full_name.trim() ? actor.email : null,
    };
  }

  const headingId = `${idPrefix}-heading`;
  const tableCaptionId = `${idPrefix}-table-caption`;
  const entityTypeId = `${idPrefix}-entity-type`;
  const actionId = `${idPrefix}-action`;
  const actorIdField = `${idPrefix}-actor-id`;
  const entityIdField = `${idPrefix}-entity-id`;

  return (
    <div className="admin-page-stack">
      <section className="card" aria-labelledby={headingId}>
        <div className="section-header-row">
          <header className="card-header">
            <p className="eyebrow">Governance &amp; Compliance</p>
            <h1 id={headingId}>Immutable Audit Log</h1>
            <p className="lead">
              Append-only record of every financial mutation, configuration change, and access
              governance action with structured Before/After diffs.
            </p>
          </header>
          <span className="count-pill" data-testid="audit-total-count">
            {pageData.totalCount} entr{pageData.totalCount === 1 ? 'y' : 'ies'}
          </span>
        </div>

        <form
          className="audit-filter-form"
          onSubmit={handleFilterSubmit}
          aria-label="Filter audit log entries"
          data-testid="audit-filter-form"
        >
          <div className="audit-filter-grid">
            <div className="field">
              <label htmlFor={entityTypeId} className="field-label">
                Entity Type
              </label>
              <select
                id={entityTypeId}
                name="entity_type"
                className="field-input"
                value={draft.entity_type}
                onChange={(event) =>
                  setDraft((prev) => ({
                    ...prev,
                    entity_type: event.target.value as AuditEntityType | '',
                  }))
                }
                data-testid="audit-filter-entity-type"
              >
                <option value="">All entity types</option>
                {AUDIT_ENTITY_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {formatAuditEntityType(type)}
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label htmlFor={actionId} className="field-label">
                Action
              </label>
              <select
                id={actionId}
                name="action"
                className="field-input"
                value={draft.action}
                onChange={(event) =>
                  setDraft((prev) => ({
                    ...prev,
                    action: event.target.value as AuditAction | '',
                  }))
                }
                data-testid="audit-filter-action"
              >
                <option value="">All actions</option>
                {AUDIT_ACTIONS.map((action) => (
                  <option key={action} value={action}>
                    {formatAuditAction(action)}
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label htmlFor={actorIdField} className="field-label">
                Actor
              </label>
              <select
                id={actorIdField}
                name="actor_id"
                className="field-input"
                value={draft.actor_id}
                onChange={(event) =>
                  setDraft((prev) => ({
                    ...prev,
                    actor_id: event.target.value,
                  }))
                }
                data-testid="audit-filter-actor"
              >
                <option value="">All actors</option>
                {actors.map((actor) => {
                  const label = actor.full_name.trim()
                    ? `${actor.full_name} (${actor.email})`
                    : actor.email;
                  return (
                    <option key={actor.id} value={actor.id}>
                      {label}
                    </option>
                  );
                })}
              </select>
            </div>

            <div className="field">
              <label htmlFor={entityIdField} className="field-label">
                Entity ID
              </label>
              <input
                id={entityIdField}
                name="entity_id"
                type="text"
                className="field-input"
                placeholder="Exact UUID or singleton ID (e.g. 1)"
                autoComplete="off"
                spellCheck={false}
                value={draft.entity_id}
                onChange={(event) =>
                  setDraft((prev) => ({
                    ...prev,
                    entity_id: event.target.value,
                  }))
                }
                data-testid="audit-filter-entity-id"
              />
            </div>
          </div>

          <div className="audit-filter-actions">
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={isLoading}
              data-testid="audit-filter-apply"
            >
              {isLoading ? 'Loading…' : 'Apply Filters'}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={
                isLoading ||
                (activeFilterCount === 0 &&
                  !draft.entity_type &&
                  !draft.action &&
                  !draft.actor_id &&
                  !draft.entity_id)
              }
              onClick={handleClearFilters}
              data-testid="audit-filter-clear"
            >
              Clear Filters
            </button>
            {activeFilterCount > 0 ? (
              <span className="field-hint" data-testid="audit-active-filter-count">
                {activeFilterCount} active filter{activeFilterCount === 1 ? '' : 's'}
              </span>
            ) : null}
          </div>
        </form>

        {errorMessage ? (
          <div className="alert alert-error" role="alert" data-testid="audit-error-banner">
            <strong>Could not load audit logs:</strong> {errorMessage}
          </div>
        ) : null}
      </section>

      <section className="card" aria-labelledby={tableCaptionId}>
        <div className="section-header-row">
          <div>
            <h2 id={tableCaptionId}>Audit Trail</h2>
            <p className="field-hint">
              Ordered newest first. Click <strong>Inspect Diff</strong> on any entry to view the
              field-by-field Before vs After diff.
            </p>
          </div>
          {pageData.totalCount > 0 ? (
            <span className="field-hint tabular-amount" data-testid="audit-page-summary">
              Showing {rangeStart}–{rangeEnd} of {pageData.totalCount} · Page {pageData.page} of{' '}
              {totalPages}
            </span>
          ) : null}
        </div>

        {pageData.rows.length === 0 ? (
          <div className="alert alert-info" role="status" data-testid="audit-empty-state">
            {activeFilterCount > 0
              ? 'No audit log entries match the selected filters.'
              : 'No audit log entries recorded yet.'}
          </div>
        ) : (
          <div
            tabIndex={0}
            role="region"
            aria-labelledby={tableCaptionId}
            className="table-wrapper"
          >
            <table className="admin-table audit-log-table" data-testid="audit-log-table">
              <thead>
                <tr>
                  <th scope="col">Timestamp (IST)</th>
                  <th scope="col">Action</th>
                  <th scope="col">Entity</th>
                  <th scope="col">Actor</th>
                  <th scope="col">Reason</th>
                  <th scope="col">Diff</th>
                </tr>
              </thead>
              <tbody>
                {pageData.rows.map((row) => {
                  const isExpanded = expandedRowIds.has(row.id);
                  const tone = getAuditActionTone(row.action);
                  const actor = resolveActorDisplay(row.actor_id);

                  return (
                    <Fragment key={row.id}>
                      <tr
                        className={
                          isExpanded ? 'audit-log-row audit-log-row--expanded' : 'audit-log-row'
                        }
                        data-testid={`audit-row-${row.id}`}
                      >
                        <td data-label="Timestamp (IST)" className="tabular-amount">
                          {formatAuditTimestampIst(row.created_at)}
                        </td>
                        <td data-label="Action">
                          <span className={`audit-action-badge audit-action-badge--${tone}`}>
                            {formatAuditAction(row.action)}
                          </span>
                        </td>
                        <td data-label="Entity">
                          <div className="audit-entity-cell">
                            <span className="audit-entity-type">
                              {formatAuditEntityType(row.entity_type)}
                            </span>
                            <code className="audit-entity-id">{row.entity_id}</code>
                          </div>
                        </td>
                        <td data-label="Actor">
                          <div className="user-cell">
                            <span className="user-cell-name">{actor.primary}</span>
                            {actor.secondary ? (
                              <span className="user-cell-email">{actor.secondary}</span>
                            ) : null}
                          </div>
                        </td>
                        <td data-label="Reason">
                          <span className="audit-reason-text break-anywhere">{row.reason}</span>
                        </td>
                        <td data-label="Diff">
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            aria-expanded={isExpanded}
                            onClick={() => toggleRowExpanded(row.id)}
                            data-testid={`audit-inspect-${row.id}`}
                          >
                            {isExpanded ? 'Hide Diff' : 'Inspect Diff'}
                          </button>
                        </td>
                      </tr>
                      {isExpanded ? (
                        <tr
                          className="audit-diff-expand-row"
                          data-testid={`audit-diff-row-${row.id}`}
                        >
                          <td colSpan={6}>
                            <AuditDiffViewer
                              beforeJson={row.before_json}
                              afterJson={row.after_json}
                              flatNumberLookup={flatNumberLookup}
                            />
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <nav className="audit-pagination" aria-label="Audit log pagination">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={isLoading || pageData.page <= 1}
            onClick={() => void loadAuditPage(appliedFilters, pageData.page - 1)}
            data-testid="audit-prev-page"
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
            onClick={() => void loadAuditPage(appliedFilters, pageData.page + 1)}
            data-testid="audit-next-page"
          >
            Next
          </button>
        </nav>
      </section>
    </div>
  );
}
