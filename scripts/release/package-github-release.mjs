import { Buffer } from 'node:buffer';
import console from 'node:console';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';

export const DEFAULT_GITHUB_REPO = 'akkolluru/Building-Management';

const MAX_VERSION_NAME_LENGTH = 40;
const MAX_RELEASE_NOTES_LENGTH = 2000;
const MAX_VERSION_CODE = 2_147_483_647;
const READ_CHUNK_SIZE_BYTES = 64 * 1024;

const SHA256_HEX_LOWER_REGEX = /^[0-9a-f]{64}$/;
const SHA256_HEX_ANY_CASE_REGEX = /^[0-9a-fA-F]{64}$/;
const SEMVER_REGEX =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const REPO_SLUG_REGEX = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const FORBIDDEN_URL_TOKENS = ['..', '@', '?', '#', '\\'];

/**
 * @typedef {Object} ReleaseMetadata
 * @property {number} latest_apk_version_code
 * @property {string} latest_apk_version_name
 * @property {string} latest_apk_url
 * @property {string} latest_apk_sha256
 * @property {string} release_notes
 */

/**
 * @typedef {Object} LiveVerificationMismatch
 * @property {string} field
 * @property {unknown} expected
 * @property {unknown} actual
 * @property {string} message
 */

/**
 * @typedef {Object} LiveVerificationResult
 * @property {boolean} ok
 * @property {LiveVerificationMismatch[]} mismatches
 */

/**
 * @param {string} value
 * @returns {boolean}
 */
function hasForbiddenUrlTokens(value) {
  if (/\s/.test(value)) {
    return true;
  }
  return FORBIDDEN_URL_TOKENS.some((token) => value.includes(token));
}

/**
 * Validates that a GitHub `owner/repo` slug is well-formed and free of traversal/credential tokens.
 * @param {string | undefined} repo
 * @returns {string}
 */
function normalizeAndValidateRepo(repo) {
  const candidate = (repo === undefined ? DEFAULT_GITHUB_REPO : repo).trim();
  if (
    candidate.length === 0 ||
    !REPO_SLUG_REGEX.test(candidate) ||
    hasForbiddenUrlTokens(candidate)
  ) {
    throw new Error(
      `Invalid GitHub repository slug: "${String(repo)}". Expected "<owner>/<repo>".`,
    );
  }
  return candidate;
}

/**
 * Validates an APK filename (basename only, ending with `.apk`).
 * @param {string} apkFilename
 * @returns {string}
 */
function normalizeAndValidateApkFilename(apkFilename) {
  if (typeof apkFilename !== 'string') {
    throw new Error('apkFilename must be a non-empty string.');
  }
  const trimmed = apkFilename.trim();
  if (
    trimmed.length <= '.apk'.length ||
    !trimmed.endsWith('.apk') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    hasForbiddenUrlTokens(trimmed)
  ) {
    throw new Error(
      `Invalid APK filename "${apkFilename}": must be a safe basename ending in .apk.`,
    );
  }
  return trimmed;
}

/**
 * Validates a semantic version string (with optional leading `v` stripping).
 * @param {string} versionName
 * @param {{ allowLeadingV: boolean }} options
 * @returns {string}
 */
function normalizeAndValidateVersionName(versionName, options) {
  if (typeof versionName !== 'string') {
    throw new Error('versionName must be a semver string (e.g., "1.0.0").');
  }
  const trimmed = versionName.trim();
  const normalized = options.allowLeadingV ? trimmed.replace(/^v+/i, '') : trimmed;
  if (
    normalized.length === 0 ||
    normalized.length > MAX_VERSION_NAME_LENGTH ||
    hasForbiddenUrlTokens(normalized) ||
    normalized.includes('/') ||
    !SEMVER_REGEX.test(normalized)
  ) {
    throw new Error(
      `Invalid semantic version "${versionName}": expected semver <= ${MAX_VERSION_NAME_LENGTH} chars (e.g., "1.0.0").`,
    );
  }
  return normalized;
}

/**
 * Computes the lowercase 64-character SHA-256 hex digest for a regular file using chunked reads.
 * @param {string} filePath
 * @returns {string}
 */
export function computeSha256Hex(filePath) {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    throw new Error('filePath must be a non-empty file path string.');
  }

  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Unable to stat file "${filePath}": ${message}`, { cause: err });
  }

  if (!stat.isFile()) {
    throw new Error(`Path "${filePath}" is not a regular file.`);
  }

  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(READ_CHUNK_SIZE_BYTES);
  /** @type {number | undefined} */
  let fd;

  try {
    fd = fs.openSync(filePath, 'r');
    let bytesRead = 0;
    do {
      bytesRead = fs.readSync(fd, buffer, 0, READ_CHUNK_SIZE_BYTES, null);
      if (bytesRead > 0) {
        hash.update(buffer.subarray(0, bytesRead));
      }
    } while (bytesRead > 0);
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }

  const digest = hash.digest('hex').toLowerCase();
  if (!SHA256_HEX_LOWER_REGEX.test(digest)) {
    throw new Error(`Computed SHA-256 digest failed format validation: "${digest}".`);
  }
  return digest;
}

/**
 * Builds a pinned GitHub Releases APK download URL:
 * `https://github.com/<repo>/releases/download/v<versionName>/<apkFilename>`.
 * Strips any leading `v` from `versionName` before prefixing `v`.
 *
 * @param {{ repo?: string | undefined; versionName: string; apkFilename: string }} params
 * @returns {string}
 */
export function buildGitHubReleaseApkUrl({ repo, versionName, apkFilename }) {
  const normalizedRepo = normalizeAndValidateRepo(repo);
  const normalizedVersion = normalizeAndValidateVersionName(versionName, { allowLeadingV: true });
  const normalizedFilename = normalizeAndValidateApkFilename(apkFilename);

  return `https://github.com/${normalizedRepo}/releases/download/v${normalizedVersion}/${normalizedFilename}`;
}

/**
 * Computes the APK SHA-256 digest, validates release parameters, and returns the exact payload
 * expected by `/admin/config/release` and `/api/app-version`.
 *
 * @param {{
 *   apkPath: string;
 *   versionCode: number;
 *   versionName: string;
 *   releaseNotes?: string | undefined;
 *   repo?: string | undefined;
 * }} params
 * @returns {ReleaseMetadata}
 */
export function buildReleaseMetadata({
  apkPath,
  versionCode,
  versionName,
  releaseNotes = '',
  repo,
}) {
  if (typeof apkPath !== 'string' || apkPath.trim().length === 0) {
    throw new Error('apkPath must be a non-empty file path.');
  }

  if (!Number.isInteger(versionCode) || versionCode < 1 || versionCode > MAX_VERSION_CODE) {
    throw new Error(
      `versionCode must be a positive integer between 1 and ${MAX_VERSION_CODE}; received ${String(versionCode)}.`,
    );
  }

  const normalizedVersionName = normalizeAndValidateVersionName(versionName, {
    allowLeadingV: false,
  });

  if (typeof releaseNotes !== 'string') {
    throw new Error('releaseNotes must be a string.');
  }
  if (releaseNotes.length > MAX_RELEASE_NOTES_LENGTH) {
    throw new Error(
      `releaseNotes must be ${MAX_RELEASE_NOTES_LENGTH} characters or fewer; received ${releaseNotes.length}.`,
    );
  }

  const apkFilename = normalizeAndValidateApkFilename(path.basename(apkPath));
  const sha256 = computeSha256Hex(apkPath);
  if (!SHA256_HEX_LOWER_REGEX.test(sha256)) {
    throw new Error(`sha256 must be 64 lowercase hexadecimal characters; received "${sha256}".`);
  }

  const latestApkUrl = buildGitHubReleaseApkUrl({
    repo,
    versionName: normalizedVersionName,
    apkFilename,
  });

  return {
    latest_apk_version_code: versionCode,
    latest_apk_version_name: normalizedVersionName,
    latest_apk_url: latestApkUrl,
    latest_apk_sha256: sha256,
    release_notes: releaseNotes,
  };
}

/**
 * Formats a `SHA256SUMS.txt` line compatible with `shasum -a 256 -c`:
 * `<sha256>  <apkFilename>\n`.
 *
 * @param {string} sha256
 * @param {string} apkFilename
 * @returns {string}
 */
export function formatSha256Sums(sha256, apkFilename) {
  if (typeof sha256 !== 'string' || !SHA256_HEX_ANY_CASE_REGEX.test(sha256.trim())) {
    throw new Error('sha256 must be exactly 64 hexadecimal characters.');
  }
  const normalizedSha256 = sha256.trim().toLowerCase();
  const normalizedFilename = normalizeAndValidateApkFilename(apkFilename);
  return `${normalizedSha256}  ${normalizedFilename}\n`;
}

/**
 * Verifies that `GET <baseUrl>/api/app-version` returns HTTP 200 and matches
 * `latest_apk_version_code`, `latest_apk_version_name`, `latest_apk_url`, and
 * `latest_apk_sha256` (case-insensitive hex normalized to lowercase).
 *
 * @param {{
 *   baseUrl: string;
 *   expectedMetadata: Pick<
 *     ReleaseMetadata,
 *     'latest_apk_version_code' | 'latest_apk_version_name' | 'latest_apk_url' | 'latest_apk_sha256'
 *   >;
 *   fetchImpl?: typeof fetch | undefined;
 * }} params
 * @returns {Promise<LiveVerificationResult>}
 */
export async function verifyLiveAppVersionMatches({ baseUrl, expectedMetadata, fetchImpl }) {
  if (typeof baseUrl !== 'string' || baseUrl.trim().length === 0) {
    throw new Error('baseUrl must be a non-empty URL string.');
  }

  let parsedBaseUrl;
  try {
    parsedBaseUrl = new URL(baseUrl.trim());
  } catch {
    throw new Error(`Invalid baseUrl: "${baseUrl}".`);
  }
  if (parsedBaseUrl.protocol !== 'http:' && parsedBaseUrl.protocol !== 'https:') {
    throw new Error(`baseUrl must use http: or https:; received "${parsedBaseUrl.protocol}".`);
  }

  if (!expectedMetadata || typeof expectedMetadata !== 'object') {
    throw new Error('expectedMetadata must be an object.');
  }

  const expectedCode = expectedMetadata.latest_apk_version_code;
  const expectedName =
    typeof expectedMetadata.latest_apk_version_name === 'string'
      ? expectedMetadata.latest_apk_version_name.trim()
      : '';
  const expectedUrl =
    typeof expectedMetadata.latest_apk_url === 'string'
      ? expectedMetadata.latest_apk_url.trim()
      : '';
  const expectedRawSha =
    typeof expectedMetadata.latest_apk_sha256 === 'string'
      ? expectedMetadata.latest_apk_sha256.trim()
      : '';

  if (!Number.isInteger(expectedCode) || expectedCode < 1) {
    throw new Error('expectedMetadata.latest_apk_version_code must be a positive integer.');
  }
  if (expectedName.length === 0) {
    throw new Error('expectedMetadata.latest_apk_version_name must be a non-empty string.');
  }
  if (expectedUrl.length === 0) {
    throw new Error('expectedMetadata.latest_apk_url must be a non-empty string.');
  }
  if (!SHA256_HEX_ANY_CASE_REGEX.test(expectedRawSha)) {
    throw new Error('expectedMetadata.latest_apk_sha256 must be 64 hexadecimal characters.');
  }
  const expectedSha256 = expectedRawSha.toLowerCase();

  const activeFetch = fetchImpl ?? globalThis.fetch;
  if (typeof activeFetch !== 'function') {
    throw new Error('No fetch implementation available.');
  }

  const normalizedBaseUrl = baseUrl.trim().replace(/\/+$/, '');
  const endpoint = `${normalizedBaseUrl}/api/app-version`;

  /** @type {Response} */
  let response;
  try {
    response = await activeFetch(endpoint, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      mismatches: [
        {
          field: 'http_request',
          expected: 'HTTP 200',
          actual: message,
          message: `Failed to fetch ${endpoint}: ${message}`,
        },
      ],
    };
  }

  if (!response.ok || response.status !== 200) {
    return {
      ok: false,
      mismatches: [
        {
          field: 'http_status',
          expected: 200,
          actual: response.status,
          message: `Expected HTTP 200 from ${endpoint}, got ${response.status}.`,
        },
      ],
    };
  }

  /** @type {unknown} */
  let payload;
  try {
    payload = await response.json();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      mismatches: [
        {
          field: 'json_body',
          expected: 'Valid JSON object',
          actual: message,
          message: `Response body from ${endpoint} was not valid JSON: ${message}`,
        },
      ],
    };
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      ok: false,
      mismatches: [
        {
          field: 'json_body',
          expected: 'JSON object',
          actual: payload,
          message: `Expected JSON object from ${endpoint}.`,
        },
      ],
    };
  }

  /** @type {Record<string, unknown>} */
  const actual = /** @type {Record<string, unknown>} */ (payload);
  /** @type {LiveVerificationMismatch[]} */
  const mismatches = [];

  if (actual['latest_apk_version_code'] !== expectedCode) {
    mismatches.push({
      field: 'latest_apk_version_code',
      expected: expectedCode,
      actual: actual['latest_apk_version_code'],
      message: `latest_apk_version_code mismatch: expected ${expectedCode}, got ${String(actual['latest_apk_version_code'])}.`,
    });
  }

  const actualName =
    typeof actual['latest_apk_version_name'] === 'string'
      ? actual['latest_apk_version_name'].trim()
      : actual['latest_apk_version_name'];
  if (actualName !== expectedName) {
    mismatches.push({
      field: 'latest_apk_version_name',
      expected: expectedName,
      actual: actual['latest_apk_version_name'],
      message: `latest_apk_version_name mismatch: expected "${expectedName}", got ${JSON.stringify(actual['latest_apk_version_name'])}.`,
    });
  }

  if (actual['latest_apk_url'] !== expectedUrl) {
    mismatches.push({
      field: 'latest_apk_url',
      expected: expectedUrl,
      actual: actual['latest_apk_url'],
      message: `latest_apk_url mismatch: expected "${expectedUrl}", got ${JSON.stringify(actual['latest_apk_url'])}.`,
    });
  }

  const rawActualSha = actual['latest_apk_sha256'];
  const normalizedActualSha =
    typeof rawActualSha === 'string' && SHA256_HEX_ANY_CASE_REGEX.test(rawActualSha.trim())
      ? rawActualSha.trim().toLowerCase()
      : rawActualSha;
  if (normalizedActualSha !== expectedSha256) {
    mismatches.push({
      field: 'latest_apk_sha256',
      expected: expectedSha256,
      actual: rawActualSha,
      message: `latest_apk_sha256 mismatch: expected "${expectedSha256}", got ${JSON.stringify(rawActualSha)}.`,
    });
  }

  return {
    ok: mismatches.length === 0,
    mismatches,
  };
}

function printUsage() {
  console.log(`Usage:
  Packaging mode:
    node scripts/release/package-github-release.mjs \\
      --apk <path-to-signed.apk> \\
      --version <semver> \\
      --version-code <positive-int> \\
      [--notes "<release notes>"] \\
      [--repo ${DEFAULT_GITHUB_REPO}] \\
      [--out-dir <output-directory>]

  Live verification mode:
    node scripts/release/package-github-release.mjs \\
      --verify-live \\
      --base-url <https://your-app.vercel.app> \\
      --metadata <path-to-release-metadata.json>`);
}

/**
 * @param {string[]} argv
 * @returns {{ flags: Record<string, string | boolean> }}
 */
function parseCliArgs(argv) {
  /** @type {Record<string, string | boolean>} */
  const flags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }
    if (token === '-h' || token === '--help') {
      flags['help'] = true;
      continue;
    }
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected positional argument "${token}".`);
    }

    const eqIndex = token.indexOf('=');
    if (eqIndex !== -1) {
      const key = token.slice(2, eqIndex);
      const val = token.slice(eqIndex + 1);
      flags[key] = val;
      continue;
    }

    const key = token.slice(2);
    if (key === 'verify-live') {
      flags[key] = true;
      continue;
    }

    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`Missing value for option "--${key}".`);
    }
    flags[key] = next;
    i += 1;
  }

  return { flags };
}

/**
 * @param {Record<string, string | boolean>} flags
 * @param {string} name
 * @returns {string}
 */
function requireStringFlag(flags, name) {
  const val = flags[name];
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new Error(`Missing required option "--${name}".`);
  }
  return val;
}

/**
 * @param {string[]} argv
 * @returns {Promise<number>}
 */
async function runCli(argv) {
  const { flags } = parseCliArgs(argv);

  if (flags['help'] === true) {
    printUsage();
    return 0;
  }

  if (flags['verify-live'] === true) {
    const baseUrl = requireStringFlag(flags, 'base-url');
    const metadataPath = requireStringFlag(flags, 'metadata');
    const rawJson = fs.readFileSync(metadataPath, 'utf8');
    /** @type {ReleaseMetadata} */
    const expectedMetadata = JSON.parse(rawJson);

    const result = await verifyLiveAppVersionMatches({ baseUrl, expectedMetadata });
    if (!result.ok) {
      console.error('Live /api/app-version verification FAILED:');
      for (const mismatch of result.mismatches) {
        console.error(`  - ${mismatch.message}`);
      }
      return 1;
    }

    console.log(
      `Live /api/app-version verified OK (${expectedMetadata.latest_apk_version_name}, code ${expectedMetadata.latest_apk_version_code}).`,
    );
    return 0;
  }

  const apkPath = requireStringFlag(flags, 'apk');
  const versionName = requireStringFlag(flags, 'version');
  const rawVersionCode = requireStringFlag(flags, 'version-code');

  if (!/^\d+$/.test(rawVersionCode.trim())) {
    throw new Error(`--version-code must be a positive integer; received "${rawVersionCode}".`);
  }
  const versionCode = Number.parseInt(rawVersionCode.trim(), 10);

  const releaseNotes = typeof flags['notes'] === 'string' ? flags['notes'] : '';
  const repo = typeof flags['repo'] === 'string' ? flags['repo'] : DEFAULT_GITHUB_REPO;
  const outDir =
    typeof flags['out-dir'] === 'string' && flags['out-dir'].trim().length > 0
      ? path.resolve(flags['out-dir'].trim())
      : path.dirname(path.resolve(apkPath));

  const metadata = buildReleaseMetadata({
    apkPath,
    versionCode,
    versionName,
    releaseNotes,
    repo,
  });

  const apkFilename = path.basename(apkPath);
  const sha256SumsContent = formatSha256Sums(metadata.latest_apk_sha256, apkFilename);
  const metadataJsonContent = `${JSON.stringify(metadata, null, 2)}\n`;

  fs.mkdirSync(outDir, { recursive: true });
  const sumsPath = path.join(outDir, 'SHA256SUMS.txt');
  const metadataOutPath = path.join(outDir, 'release-metadata.json');

  fs.writeFileSync(sumsPath, sha256SumsContent, 'utf8');
  fs.writeFileSync(metadataOutPath, metadataJsonContent, 'utf8');

  console.log(`Packaged release metadata for ${apkFilename}:`);
  console.log(`  - SHA256SUMS.txt:      ${sumsPath}`);
  console.log(`  - release-metadata.json: ${metadataOutPath}`);
  console.log(`  - latest_apk_url:      ${metadata.latest_apk_url}`);
  console.log(`  - latest_apk_sha256:   ${metadata.latest_apk_sha256}`);
  return 0;
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(entry);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2))
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`Error: ${message}`);
      process.exitCode = 1;
    });
}
