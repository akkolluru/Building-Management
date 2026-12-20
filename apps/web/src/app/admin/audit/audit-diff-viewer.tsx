'use client';

import { useMemo, useState } from 'react';
import {
  type AuditAllocationDiffEntry,
  type AuditDiffEntry,
  type AuditDiffStatus,
  computeAuditDiff,
} from '@/lib/admin/audit';
import { formatAllocationMonthLabel } from '@/lib/member/ledger';

interface AuditDiffViewerProps {
  beforeJson: Record<string, unknown> | null;
  afterJson: Record<string, unknown> | null;
  flatNumberLookup?: Readonly<Record<string, string>> | undefined;
}

const STATUS_LABELS: Readonly<Record<AuditDiffStatus, string>> = {
  added: 'Added',
  removed: 'Removed',
  changed: 'Changed',
  unchanged: 'Unchanged',
};

function resolveFlatLabel(
  flatId: string,
  embeddedFlatNumber: string | undefined,
  flatNumberLookup: Readonly<Record<string, string>> | undefined,
): string {
  const flatNum = embeddedFlatNumber ?? flatNumberLookup?.[flatId];
  if (flatNum) {
    return `Flat ${flatNum}`;
  }
  return `Flat ${flatId.slice(0, 8)}…`;
}

function renderScalarValue(
  display: string,
  inr: string | null,
  raw: unknown,
  isPaiseField: boolean,
) {
  if (isPaiseField && inr !== null && typeof raw === 'number') {
    return (
      <span className="audit-paise-value">
        <strong className="tabular-amount">{inr}</strong>
        <span className="audit-paise-raw tabular-amount">({raw} paise)</span>
      </span>
    );
  }
  return <span className="audit-diff-value break-anywhere">{display}</span>;
}

function AllocationsDiffTable({
  allocations,
  flatNumberLookup,
}: {
  allocations: AuditAllocationDiffEntry[];
  flatNumberLookup?: Readonly<Record<string, string>> | undefined;
}) {
  if (allocations.length === 0) {
    return <p className="field-hint">No maintenance allocations recorded.</p>;
  }

  return (
    <div className="table-wrapper audit-alloc-table-wrap">
      <table className="admin-table audit-alloc-table" data-testid="audit-allocations-diff-table">
        <thead>
          <tr>
            <th scope="col">Flat</th>
            <th scope="col">Billing Month</th>
            <th scope="col">Status</th>
            <th scope="col">Before</th>
            <th scope="col">After</th>
          </tr>
        </thead>
        <tbody>
          {allocations.map((alloc) => (
            <tr
              key={alloc.key}
              className={`audit-diff-row audit-diff-row--${alloc.status}`}
              data-testid={`audit-alloc-row-${alloc.status}`}
            >
              <th scope="row">
                {resolveFlatLabel(alloc.flat_id, alloc.flat_number, flatNumberLookup)}
              </th>
              <td data-label="Billing Month">
                {formatAllocationMonthLabel(alloc.billing_month)} ({alloc.billing_month})
              </td>
              <td data-label="Status">
                <span className={`audit-diff-badge audit-diff-badge--${alloc.status}`}>
                  {STATUS_LABELS[alloc.status]}
                </span>
              </td>
              <td data-label="Before">
                {alloc.before ? (
                  <span className="audit-paise-value">
                    <strong className="tabular-amount">{alloc.before.amountInr}</strong>
                    <span className="audit-paise-raw tabular-amount">
                      ({alloc.before.amount_paise} paise)
                    </span>
                  </span>
                ) : (
                  <span className="audit-diff-empty">—</span>
                )}
              </td>
              <td data-label="After">
                {alloc.after ? (
                  <span className="audit-paise-value">
                    <strong className="tabular-amount">{alloc.after.amountInr}</strong>
                    <span className="audit-paise-raw tabular-amount">
                      ({alloc.after.amount_paise} paise)
                    </span>
                  </span>
                ) : (
                  <span className="audit-diff-empty">—</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function renderFieldRow(entry: AuditDiffEntry) {
  return (
    <tr
      key={entry.key}
      className={`audit-diff-row audit-diff-row--${entry.status}`}
      data-testid={`audit-diff-field-${entry.key}`}
    >
      <th scope="row">
        <div className="audit-field-cell">
          <span className="audit-field-label">{entry.label}</span>
          <code className="audit-field-key">{entry.key}</code>
        </div>
      </th>
      <td data-label="Status">
        <span className={`audit-diff-badge audit-diff-badge--${entry.status}`}>
          {STATUS_LABELS[entry.status]}
        </span>
      </td>
      <td data-label="Before">
        {entry.status === 'added' ? (
          <span className="audit-diff-empty">—</span>
        ) : (
          renderScalarValue(entry.beforeDisplay, entry.beforeInr, entry.before, entry.isPaiseField)
        )}
      </td>
      <td data-label="After">
        {entry.status === 'removed' ? (
          <span className="audit-diff-empty">—</span>
        ) : (
          renderScalarValue(entry.afterDisplay, entry.afterInr, entry.after, entry.isPaiseField)
        )}
      </td>
    </tr>
  );
}

export function AuditDiffViewer({
  beforeJson,
  afterJson,
  flatNumberLookup,
}: AuditDiffViewerProps) {
  const [showUnchanged, setShowUnchanged] = useState(false);
  const [showRawJson, setShowRawJson] = useState(false);

  const diff = useMemo(() => computeAuditDiff(beforeJson, afterJson), [beforeJson, afterJson]);

  const visibleEntries = useMemo(() => {
    if (showUnchanged || diff.changedCount === 0) {
      return diff.entries;
    }
    return diff.entries.filter((entry) => entry.status !== 'unchanged');
  }, [diff.entries, diff.changedCount, showUnchanged]);

  const allocationEntries = useMemo(
    () => visibleEntries.filter((entry) => entry.allocationDiffs !== undefined),
    [visibleEntries],
  );

  if (diff.mode === 'empty') {
    return (
      <div className="audit-diff-viewer" data-testid="audit-diff-viewer">
        <p className="field-hint">No Before/After payload recorded for this audit event.</p>
      </div>
    );
  }

  return (
    <div className="audit-diff-viewer" data-testid="audit-diff-viewer">
      <div className="audit-diff-toolbar">
        <div className="audit-diff-summary">
          <span className="count-pill">
            {diff.changedCount} changed field{diff.changedCount === 1 ? '' : 's'}
          </span>
          {diff.unchangedCount > 0 ? (
            <span className="field-hint">{diff.unchangedCount} unchanged</span>
          ) : null}
        </div>
        <div className="audit-diff-toggles">
          {diff.unchangedCount > 0 && diff.changedCount > 0 ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              aria-pressed={showUnchanged}
              onClick={() => setShowUnchanged((prev) => !prev)}
              data-testid="audit-toggle-unchanged"
            >
              {showUnchanged
                ? 'Hide unchanged fields'
                : `Show unchanged (${diff.unchangedCount})`}
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            aria-pressed={showRawJson}
            onClick={() => setShowRawJson((prev) => !prev)}
            data-testid="audit-toggle-raw-json"
          >
            {showRawJson ? 'Hide Raw JSON' : 'Show Raw JSON'}
          </button>
        </div>
      </div>

      <div className="table-wrapper">
        <table className="admin-table audit-diff-table">
          <thead>
            <tr>
              <th scope="col">Field</th>
              <th scope="col">Change</th>
              <th scope="col">Before</th>
              <th scope="col">After</th>
            </tr>
          </thead>
          <tbody>{visibleEntries.map((entry) => renderFieldRow(entry))}</tbody>
        </table>
      </div>

      {allocationEntries.map((entry) =>
        entry.allocationDiffs ? (
          <div key={`${entry.key}-details`} className="audit-alloc-section">
            <h3 className="audit-alloc-heading">Maintenance Allocations Diff</h3>
            <AllocationsDiffTable
              allocations={entry.allocationDiffs}
              flatNumberLookup={flatNumberLookup}
            />
          </div>
        ) : null,
      )}

      {showRawJson ? (
        <div className="audit-raw-json-grid" data-testid="audit-raw-json">
          <div className="audit-raw-json-pane">
            <p className="audit-raw-json-label">Before JSON</p>
            <pre className="audit-raw-json-pre">
              {beforeJson === null ? 'null' : JSON.stringify(beforeJson, null, 2)}
            </pre>
          </div>
          <div className="audit-raw-json-pane">
            <p className="audit-raw-json-label">After JSON</p>
            <pre className="audit-raw-json-pre">
              {afterJson === null ? 'null' : JSON.stringify(afterJson, null, 2)}
            </pre>
          </div>
        </div>
      ) : null}
    </div>
  );
}
