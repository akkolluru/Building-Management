import {
  type AuditAction,
  type AuditEntityType,
  type AuditLogRow,
  formatPaiseToInr,
  UuidSchema,
} from '@repo/shared';
import { formatDeterministicIstDateTime } from '@/lib/format-ist';

export type { AuditAction, AuditEntityType, AuditLogRow };

export const AUDIT_PAGE_SIZE = 25;
export const MAX_AUDIT_PAGE = 10_000;
export const MAX_AUDIT_ENTITY_ID_LENGTH = 64;

export const AUDIT_ENTITY_TYPES: readonly AuditEntityType[] = [
  'transaction',
  'app_settings',
  'app_release_config',
  'flat',
  'category',
  'user',
  'monthly_due',
];

export const AUDIT_ACTIONS: readonly AuditAction[] = [
  'flag',
  'dismiss_flag',
  'attach_receipt',
  'treasurer_undo',
  'edit',
  'soft_delete',
  'restore',
  'maintenance_refund',
  'settings_update',
  'release_config_update',
  'flat_update',
  'category_create',
  'category_update',
  'monthly_due_override',
  'user_approve',
  'user_update',
  'role_change',
  'user_revoke',
];

export const AUDIT_ENTITY_TYPE_LABELS: Readonly<Record<AuditEntityType, string>> = {
  transaction: 'Transaction',
  app_settings: 'App Settings',
  app_release_config: 'App Release',
  flat: 'Flat',
  category: 'Category',
  user: 'User',
  monthly_due: 'Monthly Due',
};

export const AUDIT_ACTION_LABELS: Readonly<Record<AuditAction, string>> = {
  flag: 'Flagged',
  dismiss_flag: 'Flag Dismissed',
  attach_receipt: 'Receipt Attached',
  treasurer_undo: 'Treasurer Undo',
  edit: 'Edited',
  soft_delete: 'Soft-Deleted',
  restore: 'Restored',
  maintenance_refund: 'Maintenance Refund',
  settings_update: 'Settings Updated',
  release_config_update: 'Release Updated',
  flat_update: 'Flat Updated',
  category_create: 'Category Created',
  category_update: 'Category Updated',
  monthly_due_override: 'Due Overridden',
  user_approve: 'User Approved',
  user_update: 'User Updated',
  role_change: 'Role Changed',
  user_revoke: 'User Revoked',
};

export type AuditActionTone = 'info' | 'success' | 'warning' | 'danger';

export function getAuditActionTone(action: AuditAction): AuditActionTone {
  switch (action) {
    case 'soft_delete':
    case 'treasurer_undo':
    case 'user_revoke':
    case 'maintenance_refund':
      return 'danger';
    case 'flag':
    case 'edit':
    case 'monthly_due_override':
    case 'role_change':
      return 'warning';
    case 'restore':
    case 'dismiss_flag':
    case 'user_approve':
    case 'category_create':
      return 'success';
    default:
      return 'info';
  }
}

export interface AuditFilters {
  entity_type?: AuditEntityType | undefined;
  action?: AuditAction | undefined;
  actor_id?: string | undefined;
  entity_id?: string | undefined;
}

export interface AuditActorOption {
  id: string;
  full_name: string;
  email: string;
  role: string;
}

export interface AuditPageResult {
  rows: AuditLogRow[];
  hasMore: boolean;
  totalCount: number;
  page: number;
  pageSize: number;
}

export type AuditDiffStatus = 'added' | 'removed' | 'changed' | 'unchanged';

export interface AuditAllocationItem {
  id?: string | undefined;
  flat_id: string;
  flat_number?: string | undefined;
  billing_month: string;
  amount_paise: number;
  amountInr: string;
}

export interface AuditAllocationDiffEntry {
  key: string;
  flat_id: string;
  flat_number?: string | undefined;
  billing_month: string;
  status: AuditDiffStatus;
  before: AuditAllocationItem | null;
  after: AuditAllocationItem | null;
}

export interface AuditDiffEntry {
  key: string;
  label: string;
  status: AuditDiffStatus;
  isPaiseField: boolean;
  before: unknown;
  after: unknown;
  beforeDisplay: string;
  afterDisplay: string;
  beforeInr: string | null;
  afterInr: string | null;
  allocationDiffs?: AuditAllocationDiffEntry[] | undefined;
}

export interface AuditDiffResult {
  entries: AuditDiffEntry[];
  changedCount: number;
  unchangedCount: number;
  mode: 'create' | 'delete' | 'update' | 'empty';
}

interface AuditPostgrestError {
  message?: string | undefined;
  code?: string | undefined;
  status?: number | undefined;
}

interface AuditQueryResult {
  data: AuditLogRow[] | null;
  error: AuditPostgrestError | null;
  count: number | null;
}

interface AuditQueryBuilder extends PromiseLike<AuditQueryResult> {
  eq(column: string, value: string): AuditQueryBuilder;
  order(column: string, options: { ascending: boolean }): AuditQueryBuilder;
  range(from: number, to: number): AuditQueryBuilder;
}

export interface AuditLogsQueryClient {
  from(table: 'audit_logs'): {
    select(columns: string, options: { count: 'exact' }): AuditQueryBuilder;
  };
}

const AUDIT_LOG_SELECT =
  'id, entity_type, entity_id, action, reason, before_json, after_json, actor_id, created_at';

const AUDIT_ENTITY_TYPE_SET = new Set<string>(AUDIT_ENTITY_TYPES);
const AUDIT_ACTION_SET = new Set<string>(AUDIT_ACTIONS);

export function isAuditEntityType(value: string): value is AuditEntityType {
  return AUDIT_ENTITY_TYPE_SET.has(value);
}

export function isAuditAction(value: string): value is AuditAction {
  return AUDIT_ACTION_SET.has(value);
}

export function formatAuditTimestampIst(iso: string | null | undefined): string {
  if (!iso) {
    return '—';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return formatDeterministicIstDateTime(date, { includeSeconds: true });
}

export function formatAuditEntityType(entityType: AuditEntityType): string {
  return AUDIT_ENTITY_TYPE_LABELS[entityType] ?? entityType;
}

export function formatAuditAction(action: AuditAction): string {
  return AUDIT_ACTION_LABELS[action] ?? action;
}

function stripNullBytes(value: string): string {
  return value.replace(/\0/g, '');
}

/**
 * Builds a canonical `/admin/audit` deep-link href with optional pre-populated filters.
 */
export function buildAuditTrailHref(filters: AuditFilters): string {
  const params = new URLSearchParams();
  if (filters.entity_type) {
    params.set('entity_type', filters.entity_type);
  }
  if (filters.action) {
    params.set('action', filters.action);
  }
  const actorId = filters.actor_id ? stripNullBytes(filters.actor_id).trim() : '';
  if (actorId) {
    params.set('actor_id', actorId);
  }
  const entityId = filters.entity_id ? stripNullBytes(filters.entity_id).trim() : '';
  if (entityId) {
    params.set('entity_id', entityId);
  }
  const query = params.toString();
  return query.length > 0 ? `/admin/audit?${query}` : '/admin/audit';
}

function getFirstParam(value: string | string[] | undefined): string {
  if (Array.isArray(value)) {
    return stripNullBytes(value[0] ?? '').trim();
  }
  return stripNullBytes(value ?? '').trim();
}

/**
 * Parses URL `searchParams` into validated `AuditFilters` and a 1-indexed page number.
 */
export function parseAuditSearchParams(
  searchParams: Record<string, string | string[] | undefined>,
): { filters: AuditFilters; page: number } {
  const filters: AuditFilters = {};

  const rawEntityType = getFirstParam(searchParams.entity_type);
  if (rawEntityType && isAuditEntityType(rawEntityType)) {
    filters.entity_type = rawEntityType;
  }

  const rawAction = getFirstParam(searchParams.action);
  if (rawAction && isAuditAction(rawAction)) {
    filters.action = rawAction;
  }

  const rawActorId = getFirstParam(searchParams.actor_id);
  if (rawActorId && UuidSchema.safeParse(rawActorId).success) {
    filters.actor_id = rawActorId;
  }

  const rawEntityId = getFirstParam(searchParams.entity_id);
  if (rawEntityId) {
    const boundedEntityId = rawEntityId.slice(0, MAX_AUDIT_ENTITY_ID_LENGTH).trim();
    if (boundedEntityId) {
      filters.entity_id = boundedEntityId;
    }
  }

  const rawPage = getFirstParam(searchParams.page);
  let page = 1;
  if (/^\d+$/.test(rawPage)) {
    const parsedPage = Number.parseInt(rawPage, 10);
    if (Number.isFinite(parsedPage) && parsedPage >= 1) {
      page = Math.min(parsedPage, MAX_AUDIT_PAGE);
    }
  }

  return { filters, page };
}

function isRangeNotSatisfiableError(error: AuditPostgrestError): boolean {
  return error.code === 'PGRST103' || error.status === 416;
}

/**
 * Fetches a paginated slice of `public.audit_logs` ordered `created_at DESC, id DESC`
 * with exact filters (`entity_type`, `action`, `actor_id`, `entity_id`).
 */
export async function fetchAuditLogsPage(
  supabase: AuditLogsQueryClient,
  filters: AuditFilters,
  page = 1,
  pageSize = AUDIT_PAGE_SIZE,
): Promise<AuditPageResult> {
  const safePage = Number.isInteger(page) && page >= 1 ? Math.min(page, MAX_AUDIT_PAGE) : 1;
  const safePageSize =
    Number.isInteger(pageSize) && pageSize >= 1 ? Math.min(pageSize, 100) : AUDIT_PAGE_SIZE;
  const from = (safePage - 1) * safePageSize;
  const to = from + safePageSize - 1;

  let query = supabase
    .from('audit_logs')
    .select(AUDIT_LOG_SELECT, { count: 'exact' })
    .order('created_at', { ascending: false })
    .order('id', { ascending: false });

  if (filters.entity_type) {
    query = query.eq('entity_type', filters.entity_type);
  }
  if (filters.action) {
    query = query.eq('action', filters.action);
  }
  const actorId = filters.actor_id ? stripNullBytes(filters.actor_id).trim() : '';
  if (actorId) {
    query = query.eq('actor_id', actorId);
  }
  const boundedEntityId = filters.entity_id
    ? stripNullBytes(filters.entity_id).trim().slice(0, MAX_AUDIT_ENTITY_ID_LENGTH).trim()
    : '';
  if (boundedEntityId) {
    query = query.eq('entity_id', boundedEntityId);
  }

  const { data, error, count } = await query.range(from, to);

  if (error) {
    if (isRangeNotSatisfiableError(error)) {
      return {
        rows: [],
        hasMore: false,
        totalCount: 0,
        page: safePage,
        pageSize: safePageSize,
      };
    }
    throw new Error(`Failed to fetch audit logs: ${error.message ?? 'unknown error'}`);
  }

  const rows = Array.isArray(data) ? data : [];
  const totalCount = typeof count === 'number' ? count : rows.length;
  const hasMore = from + rows.length < totalCount;

  return {
    rows,
    hasMore,
    totalCount,
    page: safePage,
    pageSize: safePageSize,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafePaiseInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (typeof a !== typeof b || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  if (isPlainRecord(a) && isPlainRecord(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) {
      return false;
    }
    for (const key of keysA) {
      if (!Object.prototype.hasOwnProperty.call(b, key)) {
        return false;
      }
      if (!deepEqual(a[key], b[key])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function humanizeFieldKey(key: string): string {
  return key
    .split('_')
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function annotateNestedPaiseValues(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => annotateNestedPaiseValues(item));
  }
  if (isPlainRecord(value)) {
    const annotated: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k.endsWith('_paise') && isSafePaiseInteger(v)) {
        annotated[k] = `${formatPaiseToInr(v)} (${v} paise)`;
      } else {
        annotated[k] = annotateNestedPaiseValues(v);
      }
    }
    return annotated;
  }
  return value;
}

function formatFieldDisplay(
  value: unknown,
  isPaiseField: boolean,
): {
  display: string;
  inr: string | null;
} {
  if (value === undefined) {
    return { display: '—', inr: null };
  }
  if (value === null) {
    return { display: 'null', inr: null };
  }
  if (isPaiseField && isSafePaiseInteger(value)) {
    const inr = formatPaiseToInr(value);
    return {
      display: `${inr} (${value} paise)`,
      inr,
    };
  }
  if (typeof value === 'boolean') {
    return { display: value ? 'true' : 'false', inr: null };
  }
  if (typeof value === 'number') {
    return { display: String(value), inr: null };
  }
  if (typeof value === 'string') {
    return { display: value.length > 0 ? value : '(empty)', inr: null };
  }
  const annotated = annotateNestedPaiseValues(value);
  return { display: JSON.stringify(annotated), inr: null };
}

function parseAllocationItem(raw: unknown): AuditAllocationItem | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const flatId = typeof raw.flat_id === 'string' ? raw.flat_id : null;
  const billingMonth = typeof raw.billing_month === 'string' ? raw.billing_month : null;
  const amountPaise = isSafePaiseInteger(raw.amount_paise) ? raw.amount_paise : null;

  if (!flatId || !billingMonth || amountPaise === null) {
    return null;
  }

  return {
    id: typeof raw.id === 'string' ? raw.id : undefined,
    flat_id: flatId,
    flat_number: typeof raw.flat_number === 'string' ? raw.flat_number : undefined,
    billing_month: billingMonth,
    amount_paise: amountPaise,
    amountInr: formatPaiseToInr(amountPaise),
  };
}

function buildAllocationKeyedMap(items: AuditAllocationItem[]): Map<string, AuditAllocationItem> {
  const result = new Map<string, AuditAllocationItem>();
  const occurrenceCounts = new Map<string, number>();

  for (const item of items) {
    const baseKey = `${item.flat_id}:${item.billing_month}`;
    const count = occurrenceCounts.get(baseKey) ?? 0;
    occurrenceCounts.set(baseKey, count + 1);
    const uniqueKey = count === 0 ? baseKey : `${baseKey}#${count + 1}`;
    result.set(uniqueKey, item);
  }

  return result;
}

function computeAllocationDiffs(
  beforeVal: unknown,
  afterVal: unknown,
): AuditAllocationDiffEntry[] | undefined {
  const beforeArr = Array.isArray(beforeVal) ? beforeVal : [];
  const afterArr = Array.isArray(afterVal) ? afterVal : [];

  if (!Array.isArray(beforeVal) && !Array.isArray(afterVal)) {
    return undefined;
  }

  const parsedBefore: AuditAllocationItem[] = [];
  for (const item of beforeArr) {
    const parsed = parseAllocationItem(item);
    if (!parsed) {
      return undefined;
    }
    parsedBefore.push(parsed);
  }

  const parsedAfter: AuditAllocationItem[] = [];
  for (const item of afterArr) {
    const parsed = parseAllocationItem(item);
    if (!parsed) {
      return undefined;
    }
    parsedAfter.push(parsed);
  }

  const beforeMap = buildAllocationKeyedMap(parsedBefore);
  const afterMap = buildAllocationKeyedMap(parsedAfter);
  const allKeys = Array.from(new Set([...beforeMap.keys(), ...afterMap.keys()])).sort();

  return allKeys.map((key) => {
    const before = beforeMap.get(key) ?? null;
    const after = afterMap.get(key) ?? null;

    let status: AuditDiffStatus;
    if (before === null && after !== null) {
      status = 'added';
    } else if (before !== null && after === null) {
      status = 'removed';
    } else if (
      before !== null &&
      after !== null &&
      before.amount_paise === after.amount_paise &&
      before.flat_id === after.flat_id &&
      before.billing_month === after.billing_month
    ) {
      status = 'unchanged';
    } else {
      status = 'changed';
    }

    const ref = after ?? before!;
    return {
      key,
      flat_id: ref.flat_id,
      flat_number: after?.flat_number ?? before?.flat_number,
      billing_month: ref.billing_month,
      status,
      before,
      after,
    };
  });
}

function formatAllocationSummary(items: unknown): string {
  if (!Array.isArray(items)) {
    return items === undefined ? '—' : items === null ? 'null' : JSON.stringify(items);
  }
  if (items.length === 0) {
    return 'No allocations (0)';
  }
  return `${items.length} allocation${items.length === 1 ? '' : 's'}`;
}

/**
 * Pure function that computes a structured field-by-field Before/After diff across
 * top-level fields and nested `allocations` arrays, annotating any `*_paise` integer
 * field with formatted Indian Rupees (`₹`) via `@repo/shared`'s `formatPaiseToInr`.
 */
export function computeAuditDiff(
  beforeJson: Record<string, unknown> | null | undefined,
  afterJson: Record<string, unknown> | null | undefined,
): AuditDiffResult {
  const beforeObj = isPlainRecord(beforeJson) ? beforeJson : null;
  const afterObj = isPlainRecord(afterJson) ? afterJson : null;

  if (beforeObj === null && afterObj === null) {
    return {
      entries: [],
      changedCount: 0,
      unchangedCount: 0,
      mode: 'empty',
    };
  }

  const mode: AuditDiffResult['mode'] =
    beforeObj === null ? 'create' : afterObj === null ? 'delete' : 'update';

  const keySet = new Set<string>([
    ...(beforeObj ? Object.keys(beforeObj) : []),
    ...(afterObj ? Object.keys(afterObj) : []),
  ]);

  const sortedKeys = Array.from(keySet).sort((a, b) => a.localeCompare(b));

  const entries: AuditDiffEntry[] = [];
  let changedCount = 0;
  let unchangedCount = 0;

  for (const key of sortedKeys) {
    const inBefore = beforeObj !== null && Object.prototype.hasOwnProperty.call(beforeObj, key);
    const inAfter = afterObj !== null && Object.prototype.hasOwnProperty.call(afterObj, key);

    const beforeVal = inBefore ? beforeObj[key] : undefined;
    const afterVal = inAfter ? afterObj[key] : undefined;

    const isAllocationsKey = key === 'allocations' || key === 'maintenance_allocations';
    const allocationDiffs = isAllocationsKey
      ? computeAllocationDiffs(beforeVal, afterVal)
      : undefined;

    let status: AuditDiffStatus;
    if (!inBefore && inAfter) {
      status = 'added';
    } else if (inBefore && !inAfter) {
      status = 'removed';
    } else if (allocationDiffs !== undefined) {
      const anyAllocChanged = allocationDiffs.some((entry) => entry.status !== 'unchanged');
      status = anyAllocChanged ? 'changed' : 'unchanged';
    } else if (deepEqual(beforeVal, afterVal)) {
      status = 'unchanged';
    } else {
      status = 'changed';
    }

    if (status === 'unchanged') {
      unchangedCount += 1;
    } else {
      changedCount += 1;
    }

    const isPaiseField = key.endsWith('_paise');

    if (allocationDiffs !== undefined) {
      entries.push({
        key,
        label: humanizeFieldKey(key),
        status,
        isPaiseField: false,
        before: beforeVal,
        after: afterVal,
        beforeDisplay: formatAllocationSummary(beforeVal),
        afterDisplay: formatAllocationSummary(afterVal),
        beforeInr: null,
        afterInr: null,
        allocationDiffs,
      });
      continue;
    }

    const formattedBefore = formatFieldDisplay(beforeVal, isPaiseField);
    const formattedAfter = formatFieldDisplay(afterVal, isPaiseField);

    entries.push({
      key,
      label: humanizeFieldKey(key),
      status,
      isPaiseField,
      before: beforeVal,
      after: afterVal,
      beforeDisplay: formattedBefore.display,
      afterDisplay: formattedAfter.display,
      beforeInr: formattedBefore.inr,
      afterInr: formattedAfter.inr,
    });
  }

  return {
    entries,
    changedCount,
    unchangedCount,
    mode,
  };
}
