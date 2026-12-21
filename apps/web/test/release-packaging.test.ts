import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { APK_RELEASES_URL_PREFIX, AppVersionResponseSchema } from '@repo/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_GITHUB_REPO,
  buildGitHubReleaseApkUrl,
  buildReleaseMetadata,
  computeSha256Hex,
  formatSha256Sums,
  verifyLiveAppVersionMatches,
} from '../../../scripts/release/package-github-release.mjs';

const execFileAsync = promisify(execFile);
const CLI_SCRIPT_PATH = fileURLToPath(
  new URL('../../../scripts/release/package-github-release.mjs', import.meta.url),
);

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rel02-packaging-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('REL-02 GitHub release packaging utilities', () => {
  it('pins DEFAULT_GITHUB_REPO to akkolluru/Building-Management', () => {
    expect(DEFAULT_GITHUB_REPO).toBe('akkolluru/Building-Management');
    expect(`https://github.com/${DEFAULT_GITHUB_REPO}/releases/download/`).toBe(
      APK_RELEASES_URL_PREFIX,
    );
  });

  it('computes the exact lowercase SHA-256 hex digest of a temp fixture file', () => {
    const dir = createTempDir();
    const apkPath = path.join(dir, 'apartment-ledger-v1.0.0.apk');
    const fixtureBytes = Buffer.from('PK\x03\x04mock-signed-apk-payload-rel02');
    fs.writeFileSync(apkPath, fixtureBytes);

    const expectedHash = createHash('sha256').update(fixtureBytes).digest('hex');
    const actualHash = computeSha256Hex(apkPath);

    expect(actualHash).toBe(expectedHash);
    expect(actualHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects missing or non-file paths in computeSha256Hex', () => {
    const dir = createTempDir();
    expect(() => computeSha256Hex(path.join(dir, 'missing.apk'))).toThrow();
    expect(() => computeSha256Hex(dir)).toThrow();
    expect(() => computeSha256Hex('')).toThrow();
  });

  it('constructs pinned GitHub Releases APK URLs and normalizes leading v on versionName', () => {
    const fromBare = buildGitHubReleaseApkUrl({
      versionName: '1.0.0',
      apkFilename: 'apartment-ledger-v1.0.0.apk',
    });
    const fromPrefixed = buildGitHubReleaseApkUrl({
      repo: 'akkolluru/Building-Management',
      versionName: 'v1.0.0',
      apkFilename: 'apartment-ledger-v1.0.0.apk',
    });

    const expected = `${APK_RELEASES_URL_PREFIX}v1.0.0/apartment-ledger-v1.0.0.apk`;
    expect(fromBare).toBe(expected);
    expect(fromPrefixed).toBe(expected);
  });

  it('rejects unsafe repo slugs, non-semver versions, or traversal APK filenames', () => {
    expect(() =>
      buildGitHubReleaseApkUrl({
        repo: 'evil/../repo',
        versionName: '1.0.0',
        apkFilename: 'app.apk',
      }),
    ).toThrow();

    expect(() =>
      buildGitHubReleaseApkUrl({
        versionName: 'latest',
        apkFilename: 'app.apk',
      }),
    ).toThrow();

    expect(() =>
      buildGitHubReleaseApkUrl({
        versionName: '1.0.0',
        apkFilename: '../app.apk',
      }),
    ).toThrow();

    expect(() =>
      buildGitHubReleaseApkUrl({
        versionName: '1.0.0',
        apkFilename: 'app.zip',
      }),
    ).toThrow();

    expect(() =>
      buildGitHubReleaseApkUrl({
        versionName: '1.0.0',
        apkFilename: ' app.apk',
      }),
    ).toThrow();

    expect(() =>
      buildGitHubReleaseApkUrl({
        versionName: '1.0.0',
        apkFilename: 'app.apk ',
      }),
    ).toThrow();

    expect(() =>
      buildGitHubReleaseApkUrl({
        versionName: '1.0.0',
        apkFilename: 'app$name.apk',
      }),
    ).toThrow();
  });

  it('builds release metadata passing AppVersionResponseSchema.safeParse', () => {
    const dir = createTempDir();
    const apkFilename = 'apartment-ledger-v1.0.0.apk';
    const apkPath = path.join(dir, apkFilename);
    const fixtureBytes = Buffer.from('signed-apk-v1.0.0-binary-content');
    fs.writeFileSync(apkPath, fixtureBytes);

    const expectedSha = createHash('sha256').update(fixtureBytes).digest('hex');
    const metadata = buildReleaseMetadata({
      apkPath,
      versionCode: 1,
      versionName: '1.0.0',
      releaseNotes: 'Initial v1.0.0 Android release.',
    });

    expect(metadata).toEqual({
      latest_apk_version_code: 1,
      latest_apk_version_name: '1.0.0',
      latest_apk_url: `${APK_RELEASES_URL_PREFIX}v1.0.0/${apkFilename}`,
      latest_apk_sha256: expectedSha,
      release_notes: 'Initial v1.0.0 Android release.',
    });

    const parsed = AppVersionResponseSchema.safeParse(metadata);
    expect(parsed.success).toBe(true);
  });

  it('rejects invalid versionCode, non-semver versionName, or non-.apk paths in buildReleaseMetadata', () => {
    const dir = createTempDir();
    const apkPath = path.join(dir, 'app.apk');
    fs.writeFileSync(apkPath, 'apk');

    expect(() =>
      buildReleaseMetadata({
        apkPath,
        versionCode: 0,
        versionName: '1.0.0',
      }),
    ).toThrow();

    expect(() =>
      buildReleaseMetadata({
        apkPath,
        versionCode: 1.5,
        versionName: '1.0.0',
      }),
    ).toThrow();

    expect(() =>
      buildReleaseMetadata({
        apkPath,
        versionCode: 1,
        versionName: 'v1.0.0',
      }),
    ).toThrow();

    const nonApkPath = path.join(dir, 'app.aab');
    fs.writeFileSync(nonApkPath, 'aab');
    expect(() =>
      buildReleaseMetadata({
        apkPath: nonApkPath,
        versionCode: 1,
        versionName: '1.0.0',
      }),
    ).toThrow();
  });

  it('formats SHA256SUMS.txt line compatible with shasum -a 256 -c', () => {
    const upperSha = 'A'.repeat(64);
    const formatted = formatSha256Sums(upperSha, 'apartment-ledger-v1.0.0.apk');
    expect(formatted).toBe(`${'a'.repeat(64)}  apartment-ledger-v1.0.0.apk\n`);
  });

  it('verifies live /api/app-version matches expected metadata (case-insensitive SHA-256)', async () => {
    const expectedMetadata = {
      latest_apk_version_code: 1,
      latest_apk_version_name: '1.0.0',
      latest_apk_url: `${APK_RELEASES_URL_PREFIX}v1.0.0/apartment-ledger-v1.0.0.apk`,
      latest_apk_sha256: 'a'.repeat(64),
      release_notes: 'Initial release.',
    };

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        ...expectedMetadata,
        latest_apk_sha256: 'A'.repeat(64),
        release_notes: 'Updated notes only',
      }),
    });

    const result = await verifyLiveAppVersionMatches({
      baseUrl: 'https://ledger.example.com/ignored/subpath?foo=bar#hash',
      expectedMetadata,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(fetchMock).toHaveBeenCalledWith('https://ledger.example.com/api/app-version', {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    expect(result).toEqual({ ok: true, mismatches: [] });
  });

  it('reports exact field mismatches when versionCode, versionName, URL, or SHA-256 differ', async () => {
    const expectedMetadata = {
      latest_apk_version_code: 2,
      latest_apk_version_name: '1.1.0',
      latest_apk_url: `${APK_RELEASES_URL_PREFIX}v1.1.0/apartment-ledger-v1.1.0.apk`,
      latest_apk_sha256: 'b'.repeat(64),
    };

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        latest_apk_version_code: 1,
        latest_apk_version_name: '1.0.0',
        latest_apk_url: `${APK_RELEASES_URL_PREFIX}v1.0.0/apartment-ledger-v1.0.0.apk`,
        latest_apk_sha256: 'c'.repeat(64),
        release_notes: '',
      }),
    });

    const result = await verifyLiveAppVersionMatches({
      baseUrl: 'https://ledger.example.com',
      expectedMetadata,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result.ok).toBe(false);
    expect(result.mismatches.map((m) => m.field)).toEqual([
      'latest_apk_version_code',
      'latest_apk_version_name',
      'latest_apk_url',
      'latest_apk_sha256',
    ]);
    expect(result.mismatches[0]).toMatchObject({
      field: 'latest_apk_version_code',
      expected: 2,
      actual: 1,
    });
    expect(result.mismatches[1]).toMatchObject({
      field: 'latest_apk_version_name',
      expected: '1.1.0',
      actual: '1.0.0',
    });
    expect(result.mismatches[2]).toMatchObject({
      field: 'latest_apk_url',
      expected: expectedMetadata.latest_apk_url,
      actual: `${APK_RELEASES_URL_PREFIX}v1.0.0/apartment-ledger-v1.0.0.apk`,
    });
    expect(result.mismatches[3]).toMatchObject({
      field: 'latest_apk_sha256',
      expected: 'b'.repeat(64),
      actual: 'c'.repeat(64),
    });
  });

  it('reports isolated latest_apk_version_name mismatch when other metadata fields match', async () => {
    const expectedMetadata = {
      latest_apk_version_code: 2,
      latest_apk_version_name: '1.1.0',
      latest_apk_url: `${APK_RELEASES_URL_PREFIX}v1.1.0/apartment-ledger-v1.1.0.apk`,
      latest_apk_sha256: 'b'.repeat(64),
    };

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        ...expectedMetadata,
        latest_apk_version_name: '1.0.9',
      }),
    });

    const result = await verifyLiveAppVersionMatches({
      baseUrl: 'https://ledger.example.com',
      expectedMetadata,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result.ok).toBe(false);
    expect(result.mismatches).toHaveLength(1);
    expect(result.mismatches[0]).toMatchObject({
      field: 'latest_apk_version_name',
      expected: '1.1.0',
      actual: '1.0.9',
    });
  });

  it('reports HTTP status mismatch when /api/app-version returns non-200', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ error: 'Service unavailable' }),
    });

    const result = await verifyLiveAppVersionMatches({
      baseUrl: 'https://ledger.example.com',
      expectedMetadata: {
        latest_apk_version_code: 2,
        latest_apk_version_name: '1.0.0',
        latest_apk_url: `${APK_RELEASES_URL_PREFIX}v1.0.0/apartment-ledger-v1.0.0.apk`,
        latest_apk_sha256: 'd'.repeat(64),
      },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result.ok).toBe(false);
    expect(result.mismatches).toHaveLength(1);
    expect(result.mismatches[0]).toMatchObject({
      field: 'http_status',
      expected: 200,
      actual: 503,
    });
  });

  it('reports http_request and json_body errors when /api/app-version fails or returns invalid JSON', async () => {
    const expectedMetadata = {
      latest_apk_version_code: 2,
      latest_apk_version_name: '1.0.0',
      latest_apk_url: `${APK_RELEASES_URL_PREFIX}v1.0.0/apartment-ledger-v1.0.0.apk`,
      latest_apk_sha256: 'd'.repeat(64),
    };

    const networkErrorFetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const networkResult = await verifyLiveAppVersionMatches({
      baseUrl: 'https://ledger.example.com',
      expectedMetadata,
      fetchImpl: networkErrorFetch as unknown as typeof fetch,
    });
    expect(networkResult.ok).toBe(false);
    expect(networkResult.mismatches).toHaveLength(1);
    expect(networkResult.mismatches[0]).toMatchObject({
      field: 'http_request',
      expected: 'HTTP 200',
      actual: 'ECONNREFUSED',
    });

    const invalidJsonFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON');
      },
    });
    const invalidJsonResult = await verifyLiveAppVersionMatches({
      baseUrl: 'https://ledger.example.com',
      expectedMetadata,
      fetchImpl: invalidJsonFetch as unknown as typeof fetch,
    });
    expect(invalidJsonResult.ok).toBe(false);
    expect(invalidJsonResult.mismatches).toHaveLength(1);
    expect(invalidJsonResult.mismatches[0]).toMatchObject({
      field: 'json_body',
      expected: 'Valid JSON object',
      actual: 'Unexpected token < in JSON',
    });

    const nonObjectJsonFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ['not-an-object'],
    });
    const nonObjectResult = await verifyLiveAppVersionMatches({
      baseUrl: 'https://ledger.example.com',
      expectedMetadata,
      fetchImpl: nonObjectJsonFetch as unknown as typeof fetch,
    });
    expect(nonObjectResult.ok).toBe(false);
    expect(nonObjectResult.mismatches).toHaveLength(1);
    expect(nonObjectResult.mismatches[0]).toMatchObject({
      field: 'json_body',
      expected: 'JSON object',
      actual: ['not-an-object'],
    });
  });

  it('runs CLI packaging mode and --verify-live mode end-to-end', async () => {
    const dir = createTempDir();
    const outDir = path.join(dir, 'dist');
    const apkFilename = 'apartment-ledger-v1.0.0.apk';
    const apkPath = path.join(dir, apkFilename);
    fs.writeFileSync(apkPath, Buffer.from('cli-signed-apk-fixture-bytes'));

    await execFileAsync(process.execPath, [
      CLI_SCRIPT_PATH,
      '--apk',
      apkPath,
      '--version',
      '1.0.0',
      '--version-code',
      '1',
      '--notes',
      'Initial v1.0.0 release',
      '--out-dir',
      outDir,
    ]);

    const metadataPath = path.join(outDir, 'release-metadata.json');
    const sumsPath = path.join(outDir, 'SHA256SUMS.txt');

    expect(fs.existsSync(metadataPath)).toBe(true);
    expect(fs.existsSync(sumsPath)).toBe(true);

    const writtenMetadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(AppVersionResponseSchema.safeParse(writtenMetadata).success).toBe(true);
    expect(fs.readFileSync(sumsPath, 'utf8')).toBe(
      `${String(writtenMetadata['latest_apk_sha256'])}  ${apkFilename}\n`,
    );

    let servedPayload: unknown = writtenMetadata;
    const server = http.createServer((req, res) => {
      if (req.url === '/api/app-version') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(servedPayload));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });

    try {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('Unexpected server address');
      }
      const baseUrl = `http://127.0.0.1:${address.port}`;

      const okRun = await execFileAsync(process.execPath, [
        CLI_SCRIPT_PATH,
        '--verify-live',
        '--base-url',
        baseUrl,
        '--metadata',
        metadataPath,
      ]);
      expect(okRun.stdout).toContain('verified OK');

      servedPayload = {
        ...writtenMetadata,
        latest_apk_version_code: 99,
      };

      await expect(
        execFileAsync(process.execPath, [
          CLI_SCRIPT_PATH,
          '--verify-live',
          '--base-url',
          baseUrl,
          '--metadata',
          metadataPath,
        ]),
      ).rejects.toMatchObject({ code: 1 });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });
    }
  });
});
