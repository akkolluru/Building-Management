import type { AdminManageCategoryPayload, CategoryKind, CategoryRow } from '@repo/shared';

export const MAX_CATEGORY_NAME_LENGTH = 100;
export const MAX_CATEGORY_SLUG_LENGTH = 64;
export const MAX_CATEGORY_REASON_LENGTH = 500;
export const CATEGORY_SLUG_REGEX = /^[a-z0-9_]{1,64}$/;

export interface CategoryFormValues {
  name: string;
  slug: string;
  kind: CategoryKind;
  sortOrder: string;
  reason: string;
}

export type CategoryFieldName = 'name' | 'slug' | 'kind' | 'sortOrder' | 'reason';
export type CategoryFieldErrors = Partial<Record<CategoryFieldName, string>>;

export type CategoryValidationResult =
  | {
      ok: true;
      payload: AdminManageCategoryPayload;
      reason: string;
    }
  | {
      ok: false;
      fieldErrors: CategoryFieldErrors;
      firstInvalidField: CategoryFieldName | null;
      summaryError: string;
    };

export type CategoryToggleValidationResult =
  | {
      ok: true;
      payload: AdminManageCategoryPayload;
      reason: string;
    }
  | {
      ok: false;
      error: string;
    };

export interface CategoryRpcErrorLike {
  code?: string | undefined;
  message?: string | undefined;
}

const POSITIVE_INT_PATTERN = /^\d+$/;

/** Returns whether a category can be deactivated (system categories are strictly locked). */
export function canDeactivateCategory(category: Pick<CategoryRow, 'is_system'>): boolean {
  return !category.is_system;
}

/** Returns whether a category's slug can be edited (system categories have locked slugs). */
export function canEditCategorySlug(category: Pick<CategoryRow, 'is_system'> | null): boolean {
  if (category === null) {
    return true;
  }
  return !category.is_system;
}

/**
 * Returns whether a category's kind (`credit`/`debit`) can be edited.
 * Per `admin_manage_category`, kind is set at creation and immutable on any existing category.
 */
export function canEditCategoryKind(category: Pick<CategoryRow, 'id'> | null): boolean {
  return category === null;
}

/** Suggests a valid lowercase underscore slug from a display name. */
export function slugifyCategoryName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, MAX_CATEGORY_SLUG_LENGTH);
}

/** Converts a persisted category row into edit form state. */
export function categoryRowToFormValues(category: CategoryRow): CategoryFormValues {
  return {
    name: category.name,
    slug: category.slug,
    kind: category.kind,
    sortOrder: String(category.sort_order),
    reason: '',
  };
}

/** Creates empty form state for a new custom category. */
export function createEmptyCategoryFormValues(nextSortOrder: number): CategoryFormValues {
  return {
    name: '',
    slug: '',
    kind: 'debit',
    sortOrder: String(Math.max(1, nextSortOrder)),
    reason: '',
  };
}

/** Validates a single category form field. */
export function validateCategoryField(
  field: CategoryFieldName,
  values: CategoryFormValues,
  existing: CategoryRow | null,
): string | null {
  switch (field) {
    case 'name': {
      const trimmed = values.name.trim();
      if (trimmed.length === 0) {
        return 'Category name is required.';
      }
      if (trimmed.length > MAX_CATEGORY_NAME_LENGTH) {
        return `Category name must be ${MAX_CATEGORY_NAME_LENGTH} characters or fewer.`;
      }
      return null;
    }
    case 'slug': {
      if (existing?.is_system) {
        return null;
      }
      const trimmed = values.slug.trim();
      if (trimmed.length === 0) {
        return 'Category slug is required.';
      }
      if (!CATEGORY_SLUG_REGEX.test(trimmed)) {
        return 'Slug must use 1–64 lowercase letters, digits, or underscores (e.g., water_tanker).';
      }
      return null;
    }
    case 'kind': {
      if (values.kind !== 'credit' && values.kind !== 'debit') {
        return 'Category kind must be Credit or Debit.';
      }
      return null;
    }
    case 'sortOrder': {
      const trimmed = values.sortOrder.trim();
      if (trimmed.length === 0 && existing === null) {
        return null;
      }
      if (!POSITIVE_INT_PATTERN.test(trimmed)) {
        return 'Sort order must be a whole number of at least 1.';
      }
      const parsed = Number.parseInt(trimmed, 10);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 2_147_483_647) {
        return 'Sort order must be a whole number of at least 1.';
      }
      return null;
    }
    case 'reason': {
      const trimmed = values.reason.trim();
      if (trimmed.length === 0) {
        return 'A brief audit reason is required.';
      }
      if (trimmed.length > MAX_CATEGORY_REASON_LENGTH) {
        return `Reason must be ${MAX_CATEGORY_REASON_LENGTH} characters or fewer.`;
      }
      return null;
    }
  }
}

const VALIDATION_FIELD_ORDER: readonly CategoryFieldName[] = [
  'name',
  'slug',
  'kind',
  'sortOrder',
  'reason',
];

/**
 * Validates create or edit category form values and builds the exact `p_category_payload`
 * for `admin_manage_category(p_category_payload, p_reason)`.
 */
export function validateAndBuildCategoryPayload(
  values: CategoryFormValues,
  existing: CategoryRow | null,
): CategoryValidationResult {
  const fieldErrors: CategoryFieldErrors = {};

  for (const field of VALIDATION_FIELD_ORDER) {
    const err = validateCategoryField(field, values, existing);
    if (err !== null) {
      fieldErrors[field] = err;
    }
  }

  const firstInvalidField =
    VALIDATION_FIELD_ORDER.find((field) => fieldErrors[field] !== undefined) ?? null;

  if (firstInvalidField !== null) {
    return {
      ok: false,
      fieldErrors,
      firstInvalidField,
      summaryError: 'Please fix the highlighted category fields before saving.',
    };
  }

  const trimmedName = values.name.trim();
  const trimmedSlug = values.slug.trim();
  const trimmedSortOrder = values.sortOrder.trim();
  const trimmedReason = values.reason.trim();

  if (existing === null) {
    const payload: AdminManageCategoryPayload = {
      name: trimmedName,
      slug: trimmedSlug,
      kind: values.kind,
      is_active: true,
    };
    if (trimmedSortOrder.length > 0) {
      payload.sort_order = Number.parseInt(trimmedSortOrder, 10);
    }
    return {
      ok: true,
      payload,
      reason: trimmedReason,
    };
  }

  // Update mode: never mutate kind; never mutate slug for system categories.
  const payload: AdminManageCategoryPayload = {
    id: existing.id,
  };

  let hasChange = false;
  if (trimmedName !== existing.name) {
    payload.name = trimmedName;
    hasChange = true;
  }
  if (!existing.is_system && trimmedSlug !== existing.slug) {
    payload.slug = trimmedSlug;
    hasChange = true;
  }
  const parsedSortOrder = Number.parseInt(trimmedSortOrder, 10);
  if (parsedSortOrder !== existing.sort_order) {
    payload.sort_order = parsedSortOrder;
    hasChange = true;
  }

  if (!hasChange) {
    return {
      ok: false,
      fieldErrors: {},
      firstInvalidField: null,
      summaryError: 'No category fields have changed. Modify at least one value before saving.',
    };
  }

  return {
    ok: true,
    payload,
    reason: trimmedReason,
  };
}

/**
 * Validates and builds the payload for deactivating or reactivating a category.
 * Strictly blocks deactivating `is_system = true` categories client-side as well as server-side.
 */
export function buildToggleCategoryActivePayload(
  category: CategoryRow,
  nextIsActive: boolean,
  reason: string,
): CategoryToggleValidationResult {
  if (category.is_system && !nextIsActive) {
    return {
      ok: false,
      error: `System category "${category.name}" (${category.slug}) is protected and cannot be deactivated.`,
    };
  }

  const trimmedReason = reason.trim();
  if (trimmedReason.length === 0) {
    return {
      ok: false,
      error: 'A brief audit reason is required.',
    };
  }
  if (trimmedReason.length > MAX_CATEGORY_REASON_LENGTH) {
    return {
      ok: false,
      error: `Reason must be ${MAX_CATEGORY_REASON_LENGTH} characters or fewer.`,
    };
  }

  return {
    ok: true,
    payload: {
      id: category.id,
      is_active: nextIsActive,
    },
    reason: trimmedReason,
  };
}

/** Maps a PostgREST / PostgreSQL RPC error from `admin_manage_category` into clear UI text. */
export function mapCategoryRpcError(error: CategoryRpcErrorLike | null | undefined): string {
  const message = error?.message?.trim() ?? '';
  if (error?.code === '23505' || /duplicate key value/i.test(message)) {
    return 'A category with that slug already exists. Choose a unique slug.';
  }
  if (!message) {
    return 'Unable to save category right now. Please try again.';
  }
  if (/Forbidden|Admin role required/i.test(message)) {
    return 'Only active administrators may manage categories.';
  }
  return message;
}
