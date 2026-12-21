import { Linking } from 'react-native';
import { APK_RELEASES_URL_PREFIX, AppVersionResponseSchema } from '@repo/shared';
import type { AppUpdateInfo } from '../contracts/index.js';

export interface UpdateHttpResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

export const DEFAULT_UPDATE_CHECK_TIMEOUT_MS = 10_000;

export type UpdateFetchImpl = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  },
) => Promise<UpdateHttpResponse>;

export interface CheckForApkUpdateParams {
  apiBaseUrl: string;
  currentVersionCode: number;
  fetchImpl?: UpdateFetchImpl | undefined;
  timeoutMs?: number | undefined;
}

export interface LinkingImpl {
  openURL: (url: string) => Promise<unknown>;
}

const FORBIDDEN_RAW_TOKENS = ['..', '@', '?', '#', '\\'] as const;
const FORBIDDEN_DECODED_TOKENS = ['..', '@', '?', '#', '\\'] as const;

/**
 * Validates that an APK download URL is strictly pinned to the repository's
 * HTTPS GitHub Releases prefix without traversal, credential, query, or fragment tricks.
 */
export function validatePinnedApkUrl(url: string): boolean {
  if (typeof url !== 'string' || url.length === 0) {
    return false;
  }

  if (/\s/.test(url)) {
    return false;
  }

  if (!url.startsWith(APK_RELEASES_URL_PREFIX) || !url.endsWith('.apk')) {
    return false;
  }

  const lowerUrl = url.toLowerCase();
  if (lowerUrl.includes('%2e%2e')) {
    return false;
  }

  for (const token of FORBIDDEN_RAW_TOKENS) {
    if (url.includes(token)) {
      return false;
    }
  }

  let decodedUrl: string;
  try {
    decodedUrl = decodeURIComponent(url);
  } catch {
    return false;
  }

  for (const token of FORBIDDEN_DECODED_TOKENS) {
    if (decodedUrl.includes(token)) {
      return false;
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:') {
    return false;
  }

  if (parsed.hostname.toLowerCase() !== 'github.com') {
    return false;
  }

  if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') {
    return false;
  }

  if (parsed.search !== '' || parsed.hash !== '') {
    return false;
  }

  if (!parsed.href.startsWith(APK_RELEASES_URL_PREFIX)) {
    return false;
  }

  const relativePath = url.slice(APK_RELEASES_URL_PREFIX.length);
  if (
    relativePath.length <= '.apk'.length ||
    relativePath.startsWith('/') ||
    relativePath.endsWith('/.apk')
  ) {
    return false;
  }

  return parsed.pathname.endsWith('.apk');
}

/**
 * Checks `${apiBaseUrl}/api/app-version` for an APK update and fails closed (`null`)
 * on network failures, non-200 responses, schema errors, or unpinned URLs.
 */
export async function checkForApkUpdate({
  apiBaseUrl,
  currentVersionCode,
  fetchImpl,
  timeoutMs = DEFAULT_UPDATE_CHECK_TIMEOUT_MS,
}: CheckForApkUpdateParams): Promise<AppUpdateInfo | null> {
  if (typeof apiBaseUrl !== 'string') {
    return null;
  }

  const normalizedBaseUrl = apiBaseUrl.trim().replace(/\/+$/, '');
  if (normalizedBaseUrl.length === 0) {
    return null;
  }

  if (!Number.isInteger(currentVersionCode) || currentVersionCode < 0) {
    return null;
  }

  const activeFetch = fetchImpl ?? (globalThis as { fetch?: UpdateFetchImpl }).fetch;
  if (typeof activeFetch !== 'function') {
    return null;
  }

  const endpoint = `${normalizedBaseUrl}/api/app-version`;
  const effectiveTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_UPDATE_CHECK_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, effectiveTimeoutMs);

  let response: UpdateHttpResponse;
  try {
    const requestInit: {
      method: string;
      headers: Record<string, string>;
      signal?: AbortSignal;
    } = {
      method: 'GET',
      headers: {
        Accept: 'application/json',
      },
    };
    Object.defineProperty(requestInit, 'signal', {
      value: controller.signal,
      enumerable: false,
      configurable: true,
    });
    response = await activeFetch(endpoint, requestInit);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok || response.status !== 200) {
    return null;
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return null;
  }

  const parsed = AppVersionResponseSchema.safeParse(payload);
  if (!parsed.success) {
    return null;
  }

  const {
    latest_apk_version_code: versionCode,
    latest_apk_version_name: versionName,
    latest_apk_url: downloadUrl,
    latest_apk_sha256: sha256,
    release_notes: releaseNotes,
  } = parsed.data;

  if (!validatePinnedApkUrl(downloadUrl)) {
    return null;
  }

  return {
    available: versionCode > currentVersionCode,
    versionCode,
    versionName,
    downloadUrl,
    sha256,
    releaseNotes,
  };
}

/**
 * Re-validates the pinned GitHub Releases APK URL and hands off download
 * to the Android system browser via `Linking.openURL`.
 */
export async function openApkDownloadInBrowser(
  downloadUrl: string,
  linkingImpl?: LinkingImpl,
): Promise<boolean> {
  if (!validatePinnedApkUrl(downloadUrl)) {
    return false;
  }

  const activeLinking: LinkingImpl = linkingImpl ?? Linking;
  if (typeof activeLinking.openURL !== 'function') {
    return false;
  }

  try {
    await activeLinking.openURL(downloadUrl);
    return true;
  } catch {
    return false;
  }
}
