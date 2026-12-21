import React from 'react';
import { Linking } from 'react-native';
import { APK_RELEASES_URL_PREFIX } from '@repo/shared';
import { describe, expect, it, vi } from 'vitest';
import type { AppUpdateInfo } from '../../src/contracts/index.js';
import { resolveButtonMinHeight, SeniorButton, SeniorCard } from '../../src/ui/index.js';
import {
  checkForApkUpdate,
  formatUpdateBannerTitle,
  openApkDownloadInBrowser,
  shouldRenderUpdateBanner,
  UPDATE_DISMISS_BUTTON_LABEL,
  UPDATE_DOWNLOAD_BUTTON_LABEL,
  UpdateBanner,
  validatePinnedApkUrl,
  type LinkingImpl,
  type UpdateFetchImpl,
} from '../../src/update/index.js';

const VALID_APK_URL = `${APK_RELEASES_URL_PREFIX}v1.2.0/apt-ledger-v1.2.0.apk`;
const VALID_SHA256 = 'a'.repeat(64);

function makeValidPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    latest_apk_version_code: 5,
    latest_apk_version_name: '1.2.0',
    latest_apk_url: VALID_APK_URL,
    latest_apk_sha256: VALID_SHA256,
    release_notes: 'Improved voice parsing and offline sync.',
    ...overrides,
  };
}

function collectElementsByType(
  node: React.ReactNode,
  targetType: unknown,
): React.ReactElement<Record<string, unknown>>[] {
  const matches: React.ReactElement<Record<string, unknown>>[] = [];

  const visit = (current: React.ReactNode): void => {
    if (current === null || current === undefined || typeof current === 'boolean') {
      return;
    }
    if (Array.isArray(current)) {
      for (const child of current) {
        visit(child);
      }
      return;
    }
    if (React.isValidElement<Record<string, unknown>>(current)) {
      if (current.type === targetType) {
        matches.push(current);
      }
      visit(current.props.children as React.ReactNode);
    }
  };

  visit(node);
  return matches;
}

function collectTextContent(node: React.ReactNode): string[] {
  const texts: string[] = [];

  const visit = (current: React.ReactNode): void => {
    if (current === null || current === undefined || typeof current === 'boolean') {
      return;
    }
    if (typeof current === 'string' || typeof current === 'number') {
      texts.push(String(current));
      return;
    }
    if (Array.isArray(current)) {
      for (const child of current) {
        visit(child);
      }
      return;
    }
    if (React.isValidElement<Record<string, unknown>>(current)) {
      visit(current.props.children as React.ReactNode);
    }
  };

  visit(node);
  return texts;
}

const INVALID_APK_URLS = [
  'http://github.com/akkolluru/Building-Management/releases/download/v1.2.0/app.apk',
  'https://evil.com/akkolluru/Building-Management/releases/download/v1.2.0/app.apk',
  'https://github.com/other/repo/releases/download/v2/app.apk',
  'https://github.com/akkolluru/Building-Management/releases/download/../../evil.apk',
  'https://github.com/akkolluru/Building-Management/releases/download/v2/%2e%2e/evil.apk',
  'https://github.com/akkolluru/Building-Management/releases/download/v2/%2E%2E/evil.apk',
  'https://github.com/akkolluru/Building-Management/releases/download/v2/.%2e/evil.apk',
  'https://github.com/akkolluru/Building-Management/releases/download/v2/user@evil.apk',
  'https://github.com/akkolluru/Building-Management/releases/download/v2/app.apk?redirect=https://evil.com',
  'https://github.com/akkolluru/Building-Management/releases/download/v2/app.apk#frag',
  'https://github.com/akkolluru/Building-Management/releases/download/v2\\app.apk',
  'https://github.com/akkolluru/Building-Management/releases/download/v2/app%5c.apk',
  'https://github.com/akkolluru/Building-Management/releases/download/v2/app.zip',
  'https://github.com/akkolluru/Building-Management/releases/download/v2/app.apk.exe',
  'https://github.com/akkolluru/Building-Management/releases/download/.apk',
  'https://github.com/akkolluru/Building-Management/releases/download/v2/app%ZZ.apk',
  '',
] as const;

describe('validatePinnedApkUrl', () => {
  it('accepts valid pinned HTTPS GitHub Releases APK URLs', () => {
    expect(validatePinnedApkUrl(VALID_APK_URL)).toBe(true);
    expect(
      validatePinnedApkUrl(
        `${APK_RELEASES_URL_PREFIX}v2.0.0-rc1/building_maintenance_v2.apk`,
      ),
    ).toBe(true);
  });

  it('rejects HTTP, non-GitHub, wrong repo, traversal, credential, query/fragment, backslash, and non-.apk URLs', () => {
    for (const invalidUrl of INVALID_APK_URLS) {
      expect(validatePinnedApkUrl(invalidUrl), `Expected reject for: ${invalidUrl}`).toBe(false);
    }
  });
});

describe('checkForApkUpdate', () => {
  it('returns available: true when server version_code is strictly greater than currentVersionCode', async () => {
    const fetchMock = vi.fn<UpdateFetchImpl>(async () => ({
      ok: true,
      status: 200,
      json: async () => makeValidPayload({ latest_apk_version_code: 5 }),
    }));

    const result = await checkForApkUpdate({
      apiBaseUrl: 'https://building.example.com///',
      currentVersionCode: 4,
      fetchImpl: fetchMock,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('https://building.example.com/api/app-version', {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });

    expect(result).toEqual({
      available: true,
      versionCode: 5,
      versionName: '1.2.0',
      downloadUrl: VALID_APK_URL,
      sha256: VALID_SHA256,
      releaseNotes: 'Improved voice parsing and offline sync.',
    });
  });

  it('returns available: false when server version_code equals or is older than currentVersionCode', async () => {
    const fetchMock = vi.fn<UpdateFetchImpl>(async () => ({
      ok: true,
      status: 200,
      json: async () => makeValidPayload({ latest_apk_version_code: 5 }),
    }));

    const equalResult = await checkForApkUpdate({
      apiBaseUrl: 'https://building.example.com',
      currentVersionCode: 5,
      fetchImpl: fetchMock,
    });
    expect(equalResult?.available).toBe(false);

    const olderResult = await checkForApkUpdate({
      apiBaseUrl: 'https://building.example.com',
      currentVersionCode: 8,
      fetchImpl: fetchMock,
    });
    expect(olderResult?.available).toBe(false);
  });

  it('hard-rejects spoofed, unpinned, traversal, and non-.apk URLs from server responses', async () => {
    for (const invalidUrl of INVALID_APK_URLS) {
      const fetchMock = vi.fn<UpdateFetchImpl>(async () => ({
        ok: true,
        status: 200,
        json: async () => makeValidPayload({ latest_apk_url: invalidUrl }),
      }));

      const result = await checkForApkUpdate({
        apiBaseUrl: 'https://building.example.com',
        currentVersionCode: 1,
        fetchImpl: fetchMock,
      });

      expect(result, `Expected null for spoofed URL: ${invalidUrl}`).toBeNull();
    }
  });

  it('fails closed returning null on network error, HTTP 500, malformed JSON, or invalid schema', async () => {
    const networkFailureFetch: UpdateFetchImpl = async () => {
      throw new Error('Network request failed');
    };
    expect(
      await checkForApkUpdate({
        apiBaseUrl: 'https://building.example.com',
        currentVersionCode: 1,
        fetchImpl: networkFailureFetch,
      }),
    ).toBeNull();

    const http500Fetch: UpdateFetchImpl = async () => ({
      ok: false,
      status: 500,
      json: async () => makeValidPayload(),
    });
    expect(
      await checkForApkUpdate({
        apiBaseUrl: 'https://building.example.com',
        currentVersionCode: 1,
        fetchImpl: http500Fetch,
      }),
    ).toBeNull();

    const malformedJsonFetch: UpdateFetchImpl = async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON');
      },
    });
    expect(
      await checkForApkUpdate({
        apiBaseUrl: 'https://building.example.com',
        currentVersionCode: 1,
        fetchImpl: malformedJsonFetch,
      }),
    ).toBeNull();

    const invalidSchemaFetch: UpdateFetchImpl = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ latest_apk_version_code: 'not-a-number' }),
    });
    expect(
      await checkForApkUpdate({
        apiBaseUrl: 'https://building.example.com',
        currentVersionCode: 1,
        fetchImpl: invalidSchemaFetch,
      }),
    ).toBeNull();

    expect(
      await checkForApkUpdate({
        apiBaseUrl: '   ',
        currentVersionCode: 1,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: async () => makeValidPayload(),
        }),
      }),
    ).toBeNull();
  });
});

describe('openApkDownloadInBrowser', () => {
  it('opens a validated pinned GitHub Releases APK URL via Linking.openURL', async () => {
    const openUrlSpy = vi.fn<(url: string) => Promise<void>>(async () => {});
    const linkingMock: LinkingImpl = { openURL: openUrlSpy };

    const opened = await openApkDownloadInBrowser(VALID_APK_URL, linkingMock);

    expect(opened).toBe(true);
    expect(openUrlSpy).toHaveBeenCalledTimes(1);
    expect(openUrlSpy).toHaveBeenCalledWith(VALID_APK_URL);
  });

  it('uses default react-native Linking.openURL when linkingImpl is omitted', async () => {
    const openUrlSpy = vi.spyOn(Linking, 'openURL').mockResolvedValueOnce(undefined);

    const opened = await openApkDownloadInBrowser(VALID_APK_URL);

    expect(opened).toBe(true);
    expect(openUrlSpy).toHaveBeenCalledWith(VALID_APK_URL);
    openUrlSpy.mockRestore();
  });

  it('refuses spoofed, HTTP, traversal, and non-.apk URLs without calling Linking.openURL', async () => {
    const openUrlSpy = vi.fn<(url: string) => Promise<void>>(async () => {});
    const linkingMock: LinkingImpl = { openURL: openUrlSpy };

    for (const invalidUrl of INVALID_APK_URLS) {
      const opened = await openApkDownloadInBrowser(invalidUrl, linkingMock);
      expect(opened, `Expected false for invalid URL: ${invalidUrl}`).toBe(false);
    }

    expect(openUrlSpy).not.toHaveBeenCalled();
  });

  it('returns false if Linking.openURL rejects', async () => {
    const linkingMock: LinkingImpl = {
      openURL: async () => {
        throw new Error('Cannot open URL');
      },
    };

    const opened = await openApkDownloadInBrowser(VALID_APK_URL, linkingMock);
    expect(opened).toBe(false);
  });
});

describe('UpdateBanner', () => {
  const availableUpdate: AppUpdateInfo = {
    available: true,
    versionCode: 5,
    versionName: '1.2.0',
    downloadUrl: VALID_APK_URL,
    sha256: VALID_SHA256,
    releaseNotes: 'Improved voice parsing and offline sync.',
  };

  it('renders null when updateInfo is missing or available is false', () => {
    expect(shouldRenderUpdateBanner(null)).toBe(false);
    expect(shouldRenderUpdateBanner(undefined)).toBe(false);
    expect(shouldRenderUpdateBanner({ ...availableUpdate, available: false })).toBe(false);

    expect(UpdateBanner({ updateInfo: null })).toBeNull();
    expect(UpdateBanner({ updateInfo: undefined })).toBeNull();
    expect(UpdateBanner({ updateInfo: { ...availableUpdate, available: false } })).toBeNull();
  });

  it('renders title, release notes, >= 48dp Download SeniorButton, and optional Dismiss button', () => {
    const openUrlSpy = vi.fn<(url: string) => Promise<void>>(async () => {});
    const onDismiss = vi.fn();
    const linkingMock: LinkingImpl = { openURL: openUrlSpy };

    const element = UpdateBanner({
      updateInfo: availableUpdate,
      onDismiss,
      linkingImpl: linkingMock,
      testID: 'apk-update-banner',
    });

    expect(element).not.toBeNull();
    expect(formatUpdateBannerTitle('1.2.0')).toBe('Update available: v1.2.0');

    const cards = collectElementsByType(element, SeniorCard);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.props.title).toBe('Update available: v1.2.0');

    const textParts = collectTextContent(element);
    expect(textParts).toContain('Improved voice parsing and offline sync.');

    const buttons = collectElementsByType(element, SeniorButton);
    expect(buttons).toHaveLength(2);

    const downloadBtn = buttons[0];
    const dismissBtn = buttons[1];
    expect(downloadBtn?.props.label).toBe(UPDATE_DOWNLOAD_BUTTON_LABEL);
    expect(resolveButtonMinHeight('primary')).toBeGreaterThanOrEqual(48);
    expect(dismissBtn?.props.label).toBe(UPDATE_DISMISS_BUTTON_LABEL);
    expect(resolveButtonMinHeight('secondary')).toBeGreaterThanOrEqual(48);

    const onDownloadPress = downloadBtn?.props.onPress as (() => void) | undefined;
    expect(typeof onDownloadPress).toBe('function');
    onDownloadPress?.();
    expect(openUrlSpy).toHaveBeenCalledWith(VALID_APK_URL);

    const onDismissPress = dismissBtn?.props.onPress as (() => void) | undefined;
    expect(typeof onDismissPress).toBe('function');
    onDismissPress?.();
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('omits Dismiss button when onDismiss is not provided', () => {
    const element = UpdateBanner({ updateInfo: availableUpdate });
    const buttons = collectElementsByType(element, SeniorButton);
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.props.label).toBe(UPDATE_DOWNLOAD_BUTTON_LABEL);
  });
});
