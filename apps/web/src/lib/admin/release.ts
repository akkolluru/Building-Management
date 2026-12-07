import {
  APK_RELEASES_URL_PREFIX,
  type AppReleaseConfigRow,
  AppVersionResponseSchema,
  PinnedApkUrlSchema,
} from '@repo/shared';

export const MAX_VERSION_NAME_LENGTH = 40;
export const MAX_RELEASE_NOTES_LENGTH = 2000;
export const MAX_RELEASE_REASON_LENGTH = 500;
export const SHA256_INPUT_REGEX = /^[0-9a-fA-F]{64}$/;
export const PLACEHOLDER_SHA256 = '0'.repeat(64);

export interface ReleaseFormValues {
  versionCode: string;
  versionName: string;
  apkUrl: string;
  sha256: string;
  releaseNotes: string;
  reason: string;
}

export type ReleaseFieldName =
  'versionCode' | 'versionName' | 'apkUrl' | 'sha256' | 'releaseNotes' | 'reason';

export type ReleaseFieldErrors = Partial<Record<ReleaseFieldName, string>>;

export interface ReleaseRpcParams {
  p_version_code: number;
  p_version_name: string;
  p_apk_url: string;
  p_sha256: string;
  p_release_notes: string;
  p_reason: string;
}

export type ReleaseValidationResult =
  | {
      ok: true;
      params: ReleaseRpcParams;
      binaryOrNameChanged: boolean;
    }
  | {
      ok: false;
      fieldErrors: ReleaseFieldErrors;
      firstInvalidField: ReleaseFieldName | null;
      summaryError: string;
    };

export interface ReleaseRpcErrorLike {
  code?: string | undefined;
  message?: string | undefined;
}

const POSITIVE_INT_PATTERN = /^\d+$/;

/** Returns true if the SHA-256 is still the seeded all-zeros placeholder. */
export function isPlaceholderSha256(sha256: string): boolean {
  return sha256.trim().toLowerCase() === PLACEHOLDER_SHA256;
}

/** Normalizes a SHA-256 hex input string by trimming and lowercasing. */
export function normalizeSha256(input: string): string {
  return input.trim().toLowerCase();
}

/** Converts a persisted `app_release_config` row into editable form state. */
export function releaseRowToFormValues(config: AppReleaseConfigRow): ReleaseFormValues {
  return {
    versionCode: String(config.latest_apk_version_code),
    versionName: config.latest_apk_version_name,
    apkUrl: config.latest_apk_url,
    sha256: config.latest_apk_sha256,
    releaseNotes: config.release_notes,
    reason: '',
  };
}

/**
 * Returns true if any binary or version-name metadata differs from the persisted release config.
 * Matches `admin_update_release_config` SQL monotonicity rule:
 * when apk_url, sha256, or version_name changes, version_code MUST strictly exceed current.
 */
export function hasReleaseBinaryOrNameChanged(
  values: Pick<ReleaseFormValues, 'versionName' | 'apkUrl' | 'sha256'>,
  initial: AppReleaseConfigRow,
): boolean {
  return (
    values.apkUrl.trim() !== initial.latest_apk_url ||
    normalizeSha256(values.sha256) !== initial.latest_apk_sha256 ||
    values.versionName.trim() !== initial.latest_apk_version_name
  );
}

/** Validates a single release config field against deterministic client rules. */
export function validateReleaseField(
  field: ReleaseFieldName,
  values: ReleaseFormValues,
  initial: AppReleaseConfigRow,
): string | null {
  switch (field) {
    case 'versionCode': {
      const trimmed = values.versionCode.trim();
      if (!POSITIVE_INT_PATTERN.test(trimmed)) {
        return 'Version code must be a positive whole number (e.g., 2).';
      }
      const parsed = Number.parseInt(trimmed, 10);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 2_147_483_647) {
        return 'Version code must be a positive integer between 1 and 2147483647.';
      }
      const binaryOrNameChanged = hasReleaseBinaryOrNameChanged(values, initial);
      if (binaryOrNameChanged && parsed <= initial.latest_apk_version_code) {
        return `Version code must be greater than current (${initial.latest_apk_version_code}) when APK URL, SHA-256, or version name changes.`;
      }
      if (!binaryOrNameChanged && parsed < initial.latest_apk_version_code) {
        return `Version code cannot be less than current (${initial.latest_apk_version_code}).`;
      }
      return null;
    }
    case 'versionName': {
      const trimmed = values.versionName.trim();
      if (trimmed.length === 0) {
        return 'Version name is required (e.g., 1.1.0).';
      }
      if (trimmed.length > MAX_VERSION_NAME_LENGTH) {
        return `Version name must be ${MAX_VERSION_NAME_LENGTH} characters or fewer.`;
      }
      return null;
    }
    case 'apkUrl': {
      const trimmed = values.apkUrl.trim();
      if (trimmed.length === 0) {
        return 'APK download URL is required.';
      }
      if (!trimmed.startsWith(APK_RELEASES_URL_PREFIX)) {
        return `APK URL must start with ${APK_RELEASES_URL_PREFIX}.`;
      }
      if (trimmed.includes('..') || trimmed.includes('@')) {
        return 'APK URL must not contain ".." or "@".';
      }
      const parsed = PinnedApkUrlSchema.safeParse(trimmed);
      if (!parsed.success) {
        return `APK URL must start with ${APK_RELEASES_URL_PREFIX}, contain no whitespace/query/hash, and end with .apk.`;
      }
      return null;
    }
    case 'sha256': {
      const trimmed = values.sha256.trim();
      if (trimmed.length === 0) {
        return 'APK SHA-256 checksum is required.';
      }
      if (!SHA256_INPUT_REGEX.test(trimmed)) {
        return 'SHA-256 must be exactly 64 hexadecimal characters (0–9, a–f).';
      }
      return null;
    }
    case 'releaseNotes': {
      if (values.releaseNotes.length > MAX_RELEASE_NOTES_LENGTH) {
        return `Release notes must be ${MAX_RELEASE_NOTES_LENGTH} characters or fewer.`;
      }
      return null;
    }
    case 'reason': {
      const trimmed = values.reason.trim();
      if (trimmed.length === 0) {
        return 'A brief audit reason is required to publish a release update.';
      }
      if (trimmed.length > MAX_RELEASE_REASON_LENGTH) {
        return `Reason must be ${MAX_RELEASE_REASON_LENGTH} characters or fewer.`;
      }
      return null;
    }
  }
}

const VALIDATION_FIELD_ORDER: readonly ReleaseFieldName[] = [
  'versionCode',
  'versionName',
  'apkUrl',
  'sha256',
  'releaseNotes',
  'reason',
];

/**
 * Validates all release config fields and builds the exact RPC arguments for
 * `admin_update_release_config(p_version_code, p_version_name, p_apk_url, p_sha256, p_release_notes, p_reason)`.
 */
export function validateAndBuildReleaseUpdate(
  values: ReleaseFormValues,
  initial: AppReleaseConfigRow,
): ReleaseValidationResult {
  const fieldErrors: ReleaseFieldErrors = {};

  for (const field of VALIDATION_FIELD_ORDER) {
    const err = validateReleaseField(field, values, initial);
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
      summaryError: 'Please fix the highlighted release fields before publishing.',
    };
  }

  const versionCode = Number.parseInt(values.versionCode.trim(), 10);
  const versionName = values.versionName.trim();
  const apkUrl = values.apkUrl.trim();
  const normalizedSha256 = normalizeSha256(values.sha256);
  const releaseNotes = values.releaseNotes;
  const trimmedReason = values.reason.trim();

  const binaryOrNameChanged = hasReleaseBinaryOrNameChanged(values, initial);
  const hasAnyChange =
    binaryOrNameChanged ||
    versionCode !== initial.latest_apk_version_code ||
    releaseNotes !== initial.release_notes;

  if (!hasAnyChange) {
    return {
      ok: false,
      fieldErrors: {},
      firstInvalidField: null,
      summaryError: 'No release fields have changed. Modify at least one value before saving.',
    };
  }

  const schemaCheck = AppVersionResponseSchema.safeParse({
    latest_apk_version_code: versionCode,
    latest_apk_version_name: versionName,
    latest_apk_url: apkUrl,
    latest_apk_sha256: normalizedSha256,
    release_notes: releaseNotes,
  });

  if (!schemaCheck.success) {
    return {
      ok: false,
      fieldErrors: {},
      firstInvalidField: null,
      summaryError:
        schemaCheck.error.issues[0]?.message ?? 'Release config failed schema validation.',
    };
  }

  return {
    ok: true,
    params: {
      p_version_code: versionCode,
      p_version_name: versionName,
      p_apk_url: apkUrl,
      p_sha256: normalizedSha256,
      p_release_notes: releaseNotes,
      p_reason: trimmedReason,
    },
    binaryOrNameChanged,
  };
}

/** Maps a PostgREST / PostgreSQL RPC error from `admin_update_release_config` into clear UI text. */
export function mapReleaseRpcError(error: ReleaseRpcErrorLike | null | undefined): string {
  const message = error?.message?.trim() ?? '';
  if (!message) {
    return 'Unable to update release configuration right now. Please try again.';
  }
  if (/Forbidden|Admin role required/i.test(message)) {
    return 'Only active administrators may update APK release configuration.';
  }
  return message;
}
