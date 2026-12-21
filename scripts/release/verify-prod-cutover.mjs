#!/usr/bin/env node
/* global console, fetch */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';

export const REQUIRED_PROD_ENV_KEYS = Object.freeze([
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'GEMINI_API_KEY',
  'GEMINI_MODEL',
  'GEMINI_FALLBACK_MODEL',
  'CRON_SECRET',
]);

export const REQUIRED_VERCEL_REGION = 'bom1';
export const REQUIRED_CRON_PATHS = Object.freeze(['/api/health', '/api/cron/cleanup-orphans']);

const SHA256_LOWER_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * @typedef {object} VercelConfigResult
 * @property {boolean} ok
 * @property {string[]} regions
 * @property {string[]} cronPaths
 * @property {string[]} errors
 */

/**
 * @typedef {object} EnvChecklistResult
 * @property {boolean} ok
 * @property {string[]} required
 * @property {string[]} present
 * @property {string[]} missing
 */

/**
 * @typedef {object} CronVerificationResult
 * @property {boolean} ok
 * @property {string} path
 * @property {number | null} unauthenticatedStatus
 * @property {number | null} authenticatedStatus
 * @property {string | null} error
 */

/**
 * @typedef {object} AppVersionMetadata
 * @property {number} latest_apk_version_code
 * @property {string} latest_apk_version_name
 * @property {string} latest_apk_url
 * @property {string} latest_apk_sha256
 * @property {string} release_notes
 */

/**
 * @typedef {object} AppVersionVerificationResult
 * @property {boolean} ok
 * @property {number | null} status
 * @property {string | null} cacheControl
 * @property {string[]} errors
 * @property {AppVersionMetadata | null} metadata
 */

/**
 * @typedef {object} ProductionCutoverResult
 * @property {boolean} ok
 * @property {VercelConfigResult} vercelConfig
 * @property {EnvChecklistResult} envChecklist
 * @property {CronVerificationResult} healthCron
 * @property {CronVerificationResult} cleanupCron
 * @property {AppVersionVerificationResult} appVersion
 */

/**
 * Validates `vercel.json` for Mumbai (`bom1`) region pinning and required Hobby cron paths.
 *
 * @param {unknown} vercelJson
 * @returns {VercelConfigResult}
 */
export function validateVercelConfig(vercelJson) {
  if (typeof vercelJson !== 'object' || vercelJson === null || Array.isArray(vercelJson)) {
    return {
      ok: false,
      regions: [],
      cronPaths: [],
      errors: ['vercel.json must be a JSON object.'],
    };
  }

  const record = /** @type {Record<string, unknown>} */ (vercelJson);
  /** @type {string[]} */
  const errors = [];

  const regions = Array.isArray(record.regions)
    ? record.regions.filter((item) => typeof item === 'string').map((item) => item.trim())
    : [];

  if (!Array.isArray(record.regions)) {
    errors.push('vercel.json "regions" must be an array.');
  } else if (!regions.includes(REQUIRED_VERCEL_REGION)) {
    errors.push(`vercel.json "regions" must include "${REQUIRED_VERCEL_REGION}".`);
  }

  const cronPaths = Array.isArray(record.crons)
    ? record.crons
        .filter((item) => typeof item === 'object' && item !== null && !Array.isArray(item))
        .map((item) => /** @type {Record<string, unknown>} */ (item).path)
        .filter((p) => typeof p === 'string')
        .map((p) => p.trim())
    : [];

  if (!Array.isArray(record.crons)) {
    errors.push('vercel.json "crons" must be an array.');
  } else {
    for (const requiredPath of REQUIRED_CRON_PATHS) {
      if (!cronPaths.includes(requiredPath)) {
        errors.push(`vercel.json "crons" must include "${requiredPath}".`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    regions,
    cronPaths,
    errors,
  };
}

/**
 * Checks presence of all required production environment variables without ever
 * returning, logging, or exposing any variable values.
 *
 * @param {Record<string, string | undefined> | null | undefined} env
 * @returns {EnvChecklistResult}
 */
export function validateRequiredEnvChecklist(env) {
  const source = typeof env === 'object' && env !== null ? env : {};
  /** @type {string[]} */
  const present = [];
  /** @type {string[]} */
  const missing = [];

  for (const key of REQUIRED_PROD_ENV_KEYS) {
    const rawValue = Object.prototype.hasOwnProperty.call(source, key) ? source[key] : undefined;
    if (typeof rawValue === 'string' && rawValue.trim().length > 0) {
      present.push(key);
    } else {
      missing.push(key);
    }
  }

  return {
    ok: missing.length === 0,
    required: [...REQUIRED_PROD_ENV_KEYS],
    present,
    missing,
  };
}

/**
 * @param {string | undefined} rawBaseUrl
 * @returns {URL | null}
 */
function parseHttpBaseUrl(rawBaseUrl) {
  if (typeof rawBaseUrl !== 'string') {
    return null;
  }
  const trimmed = rawBaseUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * @param {string} message
 * @param {string} secret
 * @returns {string}
 */
function redactSecret(message, secret) {
  if (!secret) {
    return message;
  }
  return message.split(secret).join('[REDACTED]');
}

/**
 * @param {string} rawPath
 * @returns {string}
 */
export function normalizeEndpointPath(rawPath) {
  if (typeof rawPath !== 'string') {
    throw new Error('Invalid endpoint path: expected a string.');
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return '/';
  }
  const normalized = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  if (normalized.startsWith('//') || normalized.includes('//') || normalized.includes('\\')) {
    throw new Error(`Invalid endpoint path "${rawPath}": protocol-relative paths are not allowed.`);
  }
  return normalized;
}

/**
 * Verifies a protected cron endpoint rejects unauthenticated requests with HTTP 401
 * and accepts `Authorization: Bearer <cronSecret>` with HTTP 200 and `{ ok: true }`.
 *
 * @param {{
 *   baseUrl: string;
 *   path: string;
 *   cronSecret: string | undefined;
 *   fetchImpl?: typeof fetch;
 * }} options
 * @returns {Promise<CronVerificationResult>}
 */
export async function verifyCronEndpoint({
  baseUrl,
  path: endpointPath,
  cronSecret,
  fetchImpl = fetch,
}) {
  /** @type {string} */
  let normalizedPath;
  try {
    normalizedPath =
      typeof endpointPath === 'string' && endpointPath.trim().length > 0
        ? normalizeEndpointPath(endpointPath)
        : '/';
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Invalid endpoint path.';
    return {
      ok: false,
      path: typeof endpointPath === 'string' ? endpointPath.trim() : '/',
      unauthenticatedStatus: null,
      authenticatedStatus: null,
      error: message,
    };
  }

  const parsedBaseUrl = parseHttpBaseUrl(baseUrl);
  if (!parsedBaseUrl) {
    return {
      ok: false,
      path: normalizedPath,
      unauthenticatedStatus: null,
      authenticatedStatus: null,
      error: 'Invalid or missing baseUrl (expected http:// or https:// URL).',
    };
  }

  const trimmedSecret = typeof cronSecret === 'string' ? cronSecret.trim() : '';
  if (trimmedSecret.length === 0) {
    return {
      ok: false,
      path: normalizedPath,
      unauthenticatedStatus: null,
      authenticatedStatus: null,
      error: 'CRON_SECRET is missing or empty.',
    };
  }

  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      path: normalizedPath,
      unauthenticatedStatus: null,
      authenticatedStatus: null,
      error: 'fetchImpl must be a function.',
    };
  }

  const parsedTargetUrl = new URL(normalizedPath, parsedBaseUrl);
  if (parsedTargetUrl.origin !== parsedBaseUrl.origin) {
    return {
      ok: false,
      path: normalizedPath,
      unauthenticatedStatus: null,
      authenticatedStatus: null,
      error: `Refusing cross-origin cron probe target: ${parsedTargetUrl.origin}`,
    };
  }
  const targetUrl = parsedTargetUrl.toString();

  /** @type {Response} */
  let unauthResponse;
  try {
    unauthResponse = await fetchImpl(targetUrl, {
      method: 'GET',
      headers: { accept: 'application/json' },
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : 'Network error';
    return {
      ok: false,
      path: normalizedPath,
      unauthenticatedStatus: null,
      authenticatedStatus: null,
      error: `Unauthenticated probe failed: ${redactSecret(rawMsg, trimmedSecret)}`,
    };
  }

  if (unauthResponse.status !== 401) {
    return {
      ok: false,
      path: normalizedPath,
      unauthenticatedStatus: unauthResponse.status,
      authenticatedStatus: null,
      error: `Expected unauthenticated GET ${normalizedPath} to return HTTP 401, got ${unauthResponse.status}.`,
    };
  }

  /** @type {Response} */
  let authResponse;
  try {
    authResponse = await fetchImpl(targetUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${trimmedSecret}`,
      },
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : 'Network error';
    return {
      ok: false,
      path: normalizedPath,
      unauthenticatedStatus: unauthResponse.status,
      authenticatedStatus: null,
      error: `Authenticated probe failed: ${redactSecret(rawMsg, trimmedSecret)}`,
    };
  }

  if (authResponse.status !== 200) {
    return {
      ok: false,
      path: normalizedPath,
      unauthenticatedStatus: unauthResponse.status,
      authenticatedStatus: authResponse.status,
      error: `Expected authenticated GET ${normalizedPath} to return HTTP 200, got ${authResponse.status}.`,
    };
  }

  /** @type {unknown} */
  let body;
  try {
    body = await authResponse.json();
  } catch {
    return {
      ok: false,
      path: normalizedPath,
      unauthenticatedStatus: unauthResponse.status,
      authenticatedStatus: authResponse.status,
      error: `Authenticated GET ${normalizedPath} returned invalid JSON.`,
    };
  }

  if (
    typeof body !== 'object' ||
    body === null ||
    Array.isArray(body) ||
    /** @type {Record<string, unknown>} */ (body).ok !== true
  ) {
    return {
      ok: false,
      path: normalizedPath,
      unauthenticatedStatus: unauthResponse.status,
      authenticatedStatus: authResponse.status,
      error: `Authenticated GET ${normalizedPath} JSON payload must include ok: true.`,
    };
  }

  return {
    ok: true,
    path: normalizedPath,
    unauthenticatedStatus: unauthResponse.status,
    authenticatedStatus: authResponse.status,
    error: null,
  };
}

/**
 * Verifies `GET /api/app-version` returns HTTP 200, a `Cache-Control` header, and
 * a valid release metadata payload.
 *
 * @param {{
 *   baseUrl: string;
 *   fetchImpl?: typeof fetch;
 * }} options
 * @returns {Promise<AppVersionVerificationResult>}
 */
export async function verifyAppVersionEndpoint({ baseUrl, fetchImpl = fetch }) {
  const parsedBaseUrl = parseHttpBaseUrl(baseUrl);
  if (!parsedBaseUrl) {
    return {
      ok: false,
      status: null,
      cacheControl: null,
      errors: ['Invalid or missing baseUrl (expected http:// or https:// URL).'],
      metadata: null,
    };
  }

  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      status: null,
      cacheControl: null,
      errors: ['fetchImpl must be a function.'],
      metadata: null,
    };
  }

  const targetUrl = new URL('/api/app-version', parsedBaseUrl).toString();

  /** @type {Response} */
  let response;
  try {
    response = await fetchImpl(targetUrl, {
      method: 'GET',
      headers: { accept: 'application/json' },
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : 'Network error';
    return {
      ok: false,
      status: null,
      cacheControl: null,
      errors: [`GET /api/app-version request failed: ${rawMsg}`],
      metadata: null,
    };
  }

  const rawCacheControl = response.headers.get('cache-control');
  const cacheControl =
    typeof rawCacheControl === 'string' && rawCacheControl.trim().length > 0
      ? rawCacheControl.trim()
      : null;

  /** @type {string[]} */
  const errors = [];

  if (response.status !== 200) {
    errors.push(`Expected GET /api/app-version to return HTTP 200, got ${response.status}.`);
  }

  if (!cacheControl) {
    errors.push('GET /api/app-version response is missing Cache-Control header.');
  }

  if (response.status !== 200) {
    return {
      ok: false,
      status: response.status,
      cacheControl,
      errors,
      metadata: null,
    };
  }

  /** @type {unknown} */
  let payload;
  try {
    payload = await response.json();
  } catch {
    errors.push('GET /api/app-version returned invalid JSON.');
    return {
      ok: false,
      status: response.status,
      cacheControl,
      errors,
      metadata: null,
    };
  }

  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    errors.push('GET /api/app-version payload must be a JSON object.');
    return {
      ok: false,
      status: response.status,
      cacheControl,
      errors,
      metadata: null,
    };
  }

  const data = /** @type {Record<string, unknown>} */ (payload);

  const versionCode = data.latest_apk_version_code;
  if (typeof versionCode !== 'number' || !Number.isInteger(versionCode) || versionCode < 1) {
    errors.push('latest_apk_version_code must be a positive integer.');
  }

  const versionName = data.latest_apk_version_name;
  if (typeof versionName !== 'string' || versionName.trim().length === 0) {
    errors.push('latest_apk_version_name must be a non-empty string.');
  }

  const apkUrl = data.latest_apk_url;
  if (typeof apkUrl !== 'string' || apkUrl.trim().length === 0) {
    errors.push('latest_apk_url must be a valid https URL.');
  } else {
    try {
      const parsedApkUrl = new URL(apkUrl);
      if (parsedApkUrl.protocol !== 'https:' || parsedApkUrl.hostname.length === 0) {
        errors.push('latest_apk_url must use https:// protocol with a valid host.');
      }
    } catch {
      errors.push('latest_apk_url must be a valid https URL.');
    }
  }

  const sha256 = data.latest_apk_sha256;
  if (typeof sha256 !== 'string' || !SHA256_LOWER_HEX_RE.test(sha256)) {
    errors.push('latest_apk_sha256 must be a 64-character lowercase hexadecimal string.');
  }

  const releaseNotes = data.release_notes;
  if (typeof releaseNotes !== 'string') {
    errors.push('release_notes must be a string.');
  }

  if (errors.length > 0) {
    return {
      ok: false,
      status: response.status,
      cacheControl,
      errors,
      metadata: null,
    };
  }

  return {
    ok: true,
    status: response.status,
    cacheControl,
    errors: [],
    metadata: {
      latest_apk_version_code: /** @type {number} */ (versionCode),
      latest_apk_version_name: /** @type {string} */ (versionName).trim(),
      latest_apk_url: /** @type {string} */ (apkUrl),
      latest_apk_sha256: /** @type {string} */ (sha256),
      release_notes: /** @type {string} */ (releaseNotes),
    },
  };
}

/**
 * Runs the complete suite of production cutover verification checks.
 *
 * @param {{
 *   baseUrl: string;
 *   cronSecret: string | undefined;
 *   vercelJson: unknown;
 *   env?: Record<string, string | undefined>;
 *   fetchImpl?: typeof fetch;
 * }} options
 * @returns {Promise<ProductionCutoverResult>}
 */
export async function runProductionCutoverChecks({
  baseUrl,
  cronSecret,
  vercelJson,
  env = process.env,
  fetchImpl = fetch,
}) {
  const vercelConfig = validateVercelConfig(vercelJson);
  const envChecklist = validateRequiredEnvChecklist(env);
  const [healthCron, cleanupCron, appVersion] = await Promise.all([
    verifyCronEndpoint({
      baseUrl,
      path: '/api/health',
      cronSecret,
      fetchImpl,
    }),
    verifyCronEndpoint({
      baseUrl,
      path: '/api/cron/cleanup-orphans',
      cronSecret,
      fetchImpl,
    }),
    verifyAppVersionEndpoint({
      baseUrl,
      fetchImpl,
    }),
  ]);

  const ok = vercelConfig.ok && envChecklist.ok && healthCron.ok && cleanupCron.ok && appVersion.ok;

  return {
    ok,
    vercelConfig,
    envChecklist,
    healthCron,
    cleanupCron,
    appVersion,
  };
}

/**
 * @param {string[]} argv
 * @returns {{ baseUrl: string | undefined; help: boolean }}
 */
function parseCliArgs(argv) {
  /** @type {string | undefined} */
  let baseUrl;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--base-url') {
      const next = argv[i + 1];
      if (typeof next === 'string' && !next.startsWith('-')) {
        baseUrl = next;
        i += 1;
      }
    } else if (typeof arg === 'string' && arg.startsWith('--base-url=')) {
      baseUrl = arg.slice('--base-url='.length);
    }
  }

  return { baseUrl, help };
}

/**
 * @param {ProductionCutoverResult} result
 * @param {string} displayBaseUrl
 */
function printSummary(result, displayBaseUrl) {
  const mark = (ok) => (ok ? 'PASS' : 'FAIL');
  console.log(`Production Cutover Verification (${displayBaseUrl})`);
  console.log(`- Vercel config (bom1 + crons): ${mark(result.vercelConfig.ok)}`);
  for (const err of result.vercelConfig.errors) {
    console.log(`    * ${err}`);
  }

  console.log(
    `- Required env checklist (${result.envChecklist.present.length}/${result.envChecklist.required.length} present): ${mark(result.envChecklist.ok)}`,
  );
  if (result.envChecklist.missing.length > 0) {
    console.log(`    * Missing keys: ${result.envChecklist.missing.join(', ')}`);
  }

  console.log(
    `- Cron /api/health (unauth=${result.healthCron.unauthenticatedStatus ?? 'n/a'}, auth=${result.healthCron.authenticatedStatus ?? 'n/a'}): ${mark(result.healthCron.ok)}`,
  );
  if (result.healthCron.error) {
    console.log(`    * ${result.healthCron.error}`);
  }

  console.log(
    `- Cron /api/cron/cleanup-orphans (unauth=${result.cleanupCron.unauthenticatedStatus ?? 'n/a'}, auth=${result.cleanupCron.authenticatedStatus ?? 'n/a'}): ${mark(result.cleanupCron.ok)}`,
  );
  if (result.cleanupCron.error) {
    console.log(`    * ${result.cleanupCron.error}`);
  }

  console.log(
    `- App version /api/app-version (status=${result.appVersion.status ?? 'n/a'}, cache-control=${result.appVersion.cacheControl ?? 'missing'}): ${mark(result.appVersion.ok)}`,
  );
  for (const err of result.appVersion.errors) {
    console.log(`    * ${err}`);
  }

  console.log(`Overall: ${mark(result.ok)}`);
}

async function main() {
  const { baseUrl: argBaseUrl, help } = parseCliArgs(process.argv.slice(2));

  if (help) {
    console.log(
      'Usage: node scripts/release/verify-prod-cutover.mjs --base-url https://<prod-domain>',
    );
    console.log('Also reads PROD_BASE_URL (fallback) and required env vars from process.env.');
    process.exit(0);
  }

  const baseUrl = (argBaseUrl ?? process.env.PROD_BASE_URL ?? '').trim();
  if (!baseUrl) {
    console.error(
      'FAIL: Provide --base-url <https://domain> or set PROD_BASE_URL in the environment.',
    );
    process.exit(1);
  }

  const currentFile = fileURLToPath(import.meta.url);
  const repoRoot = path.resolve(path.dirname(currentFile), '../..');
  const vercelJsonPath = path.join(repoRoot, 'vercel.json');

  /** @type {unknown} */
  let vercelJson;
  try {
    const raw = await readFile(vercelJsonPath, 'utf8');
    vercelJson = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to read vercel.json';
    console.error(`FAIL: Could not load ${vercelJsonPath}: ${msg}`);
    process.exit(1);
  }

  const result = await runProductionCutoverChecks({
    baseUrl,
    cronSecret: process.env.CRON_SECRET,
    vercelJson,
    env: process.env,
    fetchImpl: fetch,
  });

  printSummary(result, baseUrl);
  process.exit(result.ok ? 0 : 1);
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : 'Unexpected failure';
    console.error(`FAIL: ${redactSecret(message, process.env.CRON_SECRET ?? '')}`);
    process.exit(1);
  });
}
