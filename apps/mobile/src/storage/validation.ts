export class StorageValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageValidationError';
  }
}

const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;

/**
 * Validates a user ID for both SQLite namespacing and filesystem path safety.
 * Rejects empty strings, whitespace, path separators, traversal sequences (`..`), and control chars.
 */
export function assertValidUserId(userId: string): string {
  return assertValidPathSegment(userId, 'userId');
}

/**
 * Validates a single filesystem path segment (e.g. userId, draftId, receiptKey).
 */
export function assertValidPathSegment(value: string, fieldName: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.trim().length === 0) {
    throw new StorageValidationError(`${fieldName} must be a non-empty string`);
  }
  if (value !== value.trim()) {
    throw new StorageValidationError(`${fieldName} must not have leading or trailing whitespace`);
  }
  if (
    value === '.' ||
    value.includes('..') ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('\0')
  ) {
    throw new StorageValidationError(`${fieldName} contains disallowed path traversal characters`);
  }
  if (!SAFE_SEGMENT_PATTERN.test(value)) {
    throw new StorageValidationError(
      `${fieldName} contains invalid characters; only [A-Za-z0-9._-] are allowed`,
    );
  }
  return value;
}

/**
 * Validates a non-negative integer entry index for pending draft entries.
 */
export function assertValidEntryIndex(entryIndex: number): number {
  if (!Number.isInteger(entryIndex) || entryIndex < 0) {
    throw new StorageValidationError('entryIndex must be a non-negative integer');
  }
  return entryIndex;
}

/**
 * Validates that a required string parameter is non-empty.
 */
export function assertNonEmptyString(value: string, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new StorageValidationError(`${fieldName} must be a non-empty string`);
  }
  return value;
}
