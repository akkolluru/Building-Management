#!/usr/bin/env node
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import console from 'node:console';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const FORBIDDEN_PERMISSION = 'android.permission.REQUEST_INSTALL_PACKAGES';
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const SERVICE_ROLE_JSON_PATTERN = /(?:["']role["']|\brole)\s*:\s*["']service_role["']/i;
export const MAX_ENTRY_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
export const MAX_TOTAL_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;

/**
 * Parses a boolean attribute value from `aapt2 dump xmltree` output.
 * Handles both string literals ("false"/"true") and typed hex values (0x0 / 0xffffffff / 0x1).
 *
 * @param {string} rawValue
 * @returns {boolean | null}
 */
function parseAaptBoolean(rawValue) {
  const normalized = rawValue
    .trim()
    .replace(/^"(.*)"$/, '$1')
    .toLowerCase();
  if (normalized === 'false' || normalized === '0x0' || normalized === '0x00000000') {
    return false;
  }
  if (
    normalized === 'true' ||
    normalized === '0xffffffff' ||
    normalized === '0x1' ||
    normalized === '0x00000001'
  ) {
    return true;
  }
  return null;
}

/**
 * Parses `aapt2 dump xmltree <apk> --file AndroidManifest.xml` output into structured security flags.
 *
 * @param {string} xmlTreeOutput
 * @returns {{
 *   allowBackup: boolean | null;
 *   usesCleartextTraffic: boolean | null;
 *   permissions: string[];
 *   hasRequestInstallPackages: boolean;
 * }}
 */
export function parseAapt2ManifestOutput(xmlTreeOutput) {
  if (typeof xmlTreeOutput !== 'string') {
    throw new Error('Invalid aapt2 xmltree output: expected a string.');
  }

  let allowBackup = null;
  let usesCleartextTraffic = null;
  const permissionsSet = new Set();

  const lines = xmlTreeOutput.split(/\r?\n/);
  /** @type {Array<{ tag: string; indent: number }>} */
  const elementStack = [];

  for (const line of lines) {
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();

    if (trimmed.startsWith('E:')) {
      while (elementStack.length > 0 && elementStack[elementStack.length - 1].indent >= indent) {
        elementStack.pop();
      }
      const tagMatch = trimmed.match(/^E:\s+([^\s(]+)/);
      elementStack.push({
        tag: tagMatch && tagMatch[1] ? tagMatch[1] : '',
        indent,
      });
    } else if (trimmed.startsWith('A:')) {
      while (elementStack.length > 0 && elementStack[elementStack.length - 1].indent >= indent) {
        elementStack.pop();
      }
    }

    const currentTag = elementStack.length > 0 ? elementStack[elementStack.length - 1].tag : '';

    if (currentTag === 'application') {
      const allowBackupMatch = trimmed.match(
        /(?:^|[:\s])allowBackup(?:\([^)]*\))?=(?:\(type\s+0x[0-9a-f]+\))?([^\s(]+)/i,
      );
      if (allowBackupMatch && allowBackupMatch[1]) {
        allowBackup = parseAaptBoolean(allowBackupMatch[1]);
      }

      const cleartextMatch = trimmed.match(
        /(?:^|[:\s])usesCleartextTraffic(?:\([^)]*\))?=(?:\(type\s+0x[0-9a-f]+\))?([^\s(]+)/i,
      );
      if (cleartextMatch && cleartextMatch[1]) {
        usesCleartextTraffic = parseAaptBoolean(cleartextMatch[1]);
      }
    }

    if (currentTag === 'uses-permission') {
      const permMatch = trimmed.match(/(?:^|[:\s])name(?:\([^)]*\))?="([^"]+)"/i);
      if (permMatch && permMatch[1]) {
        permissionsSet.add(permMatch[1]);
      }
    }

    if (trimmed.includes(FORBIDDEN_PERMISSION)) {
      permissionsSet.add(FORBIDDEN_PERMISSION);
    }
  }

  const permissions = Array.from(permissionsSet);
  return {
    allowBackup,
    usesCleartextTraffic,
    permissions,
    hasRequestInstallPackages: permissionsSet.has(FORBIDDEN_PERMISSION),
  };
}

/**
 * Decodes a base64url JWT payload segment safely.
 *
 * @param {string} segment
 * @returns {string | null}
 */
function decodeBase64UrlSegment(segment) {
  try {
    const padded = segment.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (padded.length % 4)) % 4;
    return Buffer.from(`${padded}${'='.repeat(padLen)}`, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

/**
 * Scans a decoded text string for forbidden Supabase service_role secrets.
 *
 * @param {string} text
 * @param {string} entryName
 * @param {string[]} extraForbiddenValues
 * @param {Map<string, { entry: string; reason: string }>} findingsByReason
 */
function scanTextForForbiddenSecrets(text, entryName, extraForbiddenValues, findingsByReason) {
  /** @param {string} reason */
  const addFinding = (reason) => {
    if (!findingsByReason.has(reason)) {
      findingsByReason.set(reason, { entry: entryName, reason });
    }
  };

  if (text.includes('SUPABASE_SERVICE_ROLE_KEY')) {
    addFinding('Found literal SUPABASE_SERVICE_ROLE_KEY reference');
  }

  if (text.includes('sb_secret_')) {
    addFinding('Found Supabase sb_secret_ secret key marker');
  }

  if (SERVICE_ROLE_JSON_PATTERN.test(text)) {
    addFinding('Found service_role JSON marker');
  }

  let match;
  JWT_PATTERN.lastIndex = 0;
  while ((match = JWT_PATTERN.exec(text)) !== null) {
    const parts = match[0].split('.');
    if (parts.length !== 3 || !parts[1]) {
      continue;
    }
    const decodedPayload = decodeBase64UrlSegment(parts[1]);
    if (!decodedPayload) {
      continue;
    }
    let isServiceRole = SERVICE_ROLE_JSON_PATTERN.test(decodedPayload);
    if (!isServiceRole) {
      try {
        const parsed = JSON.parse(decodedPayload);
        if (parsed && typeof parsed === 'object' && parsed.role === 'service_role') {
          isServiceRole = true;
        }
      } catch {
        // Non-JSON payload; ignore
      }
    }
    if (isServiceRole) {
      addFinding('Found embedded JWT containing service_role claim');
      break;
    }
  }

  for (const secretValue of extraForbiddenValues) {
    if (typeof secretValue === 'string' && secretValue.length >= 16 && text.includes(secretValue)) {
      addFinding('Found exact match for environment SUPABASE_SERVICE_ROLE_KEY value');
    }
  }
}

/**
 * Scans a Buffer or string (e.g. an APK zip entry) for forbidden Supabase service_role secrets.
 * Scans both UTF-8 and UTF-16LE encodings when given a Buffer so secrets in Android
 * resources.arsc / binary XML cannot evade detection.
 *
 * @param {Buffer | string} input
 * @param {string} [entryName='<buffer>']
 * @param {string[]} [extraForbiddenValues=[]]
 * @returns {Array<{ entry: string; reason: string }>}
 */
export function scanBufferForForbiddenSecrets(
  input,
  entryName = '<buffer>',
  extraForbiddenValues = [],
) {
  const texts = Buffer.isBuffer(input)
    ? [input.toString('utf8'), input.toString('utf16le')]
    : [String(input ?? '')];
  /** @type {Map<string, { entry: string; reason: string }>} */
  const findingsByReason = new Map();

  for (const text of texts) {
    scanTextForForbiddenSecrets(text, entryName, extraForbiddenValues, findingsByReason);
  }

  return Array.from(findingsByReason.values());
}

/**
 * Evaluates all APK audit results and produces a structured PASS/FAIL report.
 *
 * @param {{
 *   manifest: ReturnType<typeof parseAapt2ManifestOutput>;
 *   secretFindings: Array<{ entry: string; reason: string }>;
 *   apksigner?: { skipped: boolean; verified: boolean; detail: string };
 * }} input
 */
export function evaluateApkAudit({ manifest, secretFindings, apksigner }) {
  const failures = [];

  const allowBackupFalse = manifest.allowBackup === false;
  if (!allowBackupFalse) {
    failures.push(`android:allowBackup must be false (found: ${String(manifest.allowBackup)})`);
  }

  const usesCleartextTrafficFalse = manifest.usesCleartextTraffic === false;
  if (!usesCleartextTrafficFalse) {
    failures.push(
      `android:usesCleartextTraffic must be false (found: ${String(manifest.usesCleartextTraffic)})`,
    );
  }

  const noRequestInstallPackages =
    !manifest.hasRequestInstallPackages &&
    !(manifest.permissions ?? []).includes(FORBIDDEN_PERMISSION);
  if (!noRequestInstallPackages) {
    failures.push(`Forbidden permission present: ${FORBIDDEN_PERMISSION}`);
  }

  const noForbiddenSecrets = Array.isArray(secretFindings) && secretFindings.length === 0;
  if (!noForbiddenSecrets) {
    failures.push(`Found ${secretFindings.length} forbidden secret marker(s) in APK contents`);
  }

  const signerState = apksigner ?? {
    skipped: true,
    verified: true,
    detail: 'apksigner not run',
  };
  const apkSignaturePassed = signerState.skipped || signerState.verified;
  if (!apkSignaturePassed) {
    failures.push(`APK signature verification failed: ${signerState.detail}`);
  }

  return {
    passed: failures.length === 0,
    checks: {
      allowBackupFalse: {
        passed: allowBackupFalse,
        detail: allowBackupFalse
          ? 'android:allowBackup="false"'
          : `Expected false, got ${String(manifest.allowBackup)}`,
      },
      usesCleartextTrafficFalse: {
        passed: usesCleartextTrafficFalse,
        detail: usesCleartextTrafficFalse
          ? 'android:usesCleartextTraffic="false"'
          : `Expected false, got ${String(manifest.usesCleartextTraffic)}`,
      },
      noRequestInstallPackages: {
        passed: noRequestInstallPackages,
        detail: noRequestInstallPackages
          ? 'Zero REQUEST_INSTALL_PACKAGES permissions'
          : `${FORBIDDEN_PERMISSION} detected`,
      },
      noForbiddenSecrets: {
        passed: noForbiddenSecrets,
        detail: noForbiddenSecrets
          ? 'Zero service_role / SUPABASE_SERVICE_ROLE_KEY markers detected'
          : `${secretFindings.length} forbidden secret finding(s)`,
        findings: secretFindings,
      },
      apkSignature: {
        passed: apkSignaturePassed,
        skipped: signerState.skipped,
        detail: signerState.detail,
      },
    },
    failures,
  };
}

/**
 * Compares two dotted version strings (e.g. "35.0.0" vs "34.0.1") descending.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareVersionsDesc(a, b) {
  const partsA = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const partsB = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const maxLen = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < maxLen; i += 1) {
    const diff = (partsB[i] ?? 0) - (partsA[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return b.localeCompare(a);
}

/**
 * Resolves an Android SDK build-tool binary (`aapt2`, `apksigner`, etc.) from PATH,
 * `$ANDROID_HOME/build-tools/*`, `$ANDROID_SDK_ROOT/build-tools/*`, or
 * `$HOME/Library/Android/sdk/build-tools/*`.
 *
 * @param {string} toolName
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {string | null}
 */
export function resolveAndroidBuildTool(toolName, env = process.env) {
  if (!toolName || typeof toolName !== 'string') {
    return null;
  }

  const pathEnv = env['PATH'] ?? '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    const candidate = path.join(dir, toolName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue searching
    }
  }

  const homeDir = env['HOME'] || os.homedir();
  const sdkRoots = [
    env['ANDROID_HOME'],
    env['ANDROID_SDK_ROOT'],
    homeDir ? path.join(homeDir, 'Library', 'Android', 'sdk') : undefined,
  ].filter((root) => typeof root === 'string' && root.length > 0);

  for (const sdkRoot of sdkRoots) {
    const buildToolsDir = path.join(sdkRoot, 'build-tools');
    if (!fs.existsSync(buildToolsDir)) {
      continue;
    }
    let versions;
    try {
      versions = fs.readdirSync(buildToolsDir).sort(compareVersionsDesc);
    } catch {
      continue;
    }
    for (const version of versions) {
      const candidate = path.join(buildToolsDir, version, toolName);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // continue searching
      }
    }
  }

  return null;
}

/**
 * Extracts and scans relevant entries (assets, JS bundles, res, manifest/properties,
 * dex bytecode, compiled resources, and native libraries) from an APK (ZIP archive)
 * without requiring external `unzip` binaries, enforcing per-entry and total decompression caps.
 *
 * @param {string} apkPath
 * @param {string[]} [extraForbiddenValues=[]]
 * @param {{ maxEntryUncompressedBytes?: number; maxTotalUncompressedBytes?: number }} [options={}]
 * @returns {Array<{ entry: string; reason: string }>}
 */
export function scanApkZipEntries(apkPath, extraForbiddenValues = [], options = {}) {
  const maxEntryUncompressedBytes =
    typeof options.maxEntryUncompressedBytes === 'number' && options.maxEntryUncompressedBytes > 0
      ? options.maxEntryUncompressedBytes
      : MAX_ENTRY_UNCOMPRESSED_BYTES;
  const maxTotalUncompressedBytes =
    typeof options.maxTotalUncompressedBytes === 'number' && options.maxTotalUncompressedBytes > 0
      ? options.maxTotalUncompressedBytes
      : MAX_TOTAL_UNCOMPRESSED_BYTES;

  const buf = fs.readFileSync(apkPath);
  const findings = [];

  // Locate End of Central Directory (EOCD) signature 0x06054b50
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const eocdCommentLen = buf.readUInt16LE(i + 20);
      if (eocdCommentLen === buf.length - (i + 22)) {
        eocdOffset = i;
        break;
      }
    }
  }

  if (eocdOffset === -1) {
    throw new Error(`Invalid APK/ZIP archive (missing EOCD header): ${apkPath}`);
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buf.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);

  if (centralDirOffset + centralDirSize > eocdOffset) {
    throw new Error(`Invalid APK/ZIP archive (central directory extends past EOCD): ${apkPath}`);
  }

  let totalUncompressedBytes = 0;
  let offset = centralDirOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error(
        `Corrupt or truncated ZIP central directory header at offset ${offset}: ${apkPath}`,
      );
    }

    const compressionMethod = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const fileNameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);

    const centralEntryEnd = offset + 46 + fileNameLen + extraLen + commentLen;
    if (centralEntryEnd > buf.length) {
      throw new Error(`Truncated ZIP central directory entry at offset ${offset}: ${apkPath}`);
    }

    const entryName = buf.subarray(offset + 46, offset + 46 + fileNameLen).toString('utf8');
    offset = centralEntryEnd;

    const isDex =
      entryName.startsWith('classes') && entryName.endsWith('.dex') && !entryName.includes('/');
    const isResourcesArsc = entryName === 'resources.arsc';
    const isNativeLib = entryName.startsWith('lib/') && entryName.endsWith('.so');

    const shouldScan =
      entryName.startsWith('assets/') ||
      entryName.startsWith('res/') ||
      entryName.endsWith('.bundle') ||
      entryName.endsWith('.js') ||
      entryName.endsWith('.json') ||
      entryName.endsWith('.properties') ||
      entryName.endsWith('.xml') ||
      isDex ||
      isResourcesArsc ||
      isNativeLib;

    if (!shouldScan) {
      continue;
    }

    if (compressedSize === 0) {
      if (uncompressedSize > 0) {
        throw new Error(
          `Corrupt ZIP entry "${entryName}": compressedSize is 0 while uncompressedSize is ${uncompressedSize}: ${apkPath}`,
        );
      }
      continue;
    }

    if (uncompressedSize > maxEntryUncompressedBytes) {
      throw new Error(
        `APK entry "${entryName}" declared uncompressed size (${uncompressedSize} bytes) exceeds limit (${maxEntryUncompressedBytes} bytes).`,
      );
    }

    if (totalUncompressedBytes + uncompressedSize > maxTotalUncompressedBytes) {
      throw new Error(
        `APK total declared uncompressed size exceeds limit (${maxTotalUncompressedBytes} bytes).`,
      );
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(
        `Invalid or truncated ZIP local file header for entry "${entryName}" at offset ${localHeaderOffset}: ${apkPath}`,
      );
    }

    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataStart > buf.length || dataEnd > buf.length) {
      throw new Error(
        `Out-of-bounds ZIP entry data slice for "${entryName}" (${dataStart}..${dataEnd} > ${buf.length}): ${apkPath}`,
      );
    }

    const rawSlice = buf.subarray(dataStart, dataEnd);
    let content;
    if (compressionMethod === 0) {
      content = rawSlice;
    } else if (compressionMethod === 8) {
      try {
        content = zlib.inflateRawSync(rawSlice, { maxOutputLength: maxEntryUncompressedBytes });
      } catch (err) {
        if (
          err &&
          typeof err === 'object' &&
          'code' in err &&
          err.code === 'ERR_BUFFER_TOO_LARGE'
        ) {
          throw new Error(
            `APK entry "${entryName}" exceeded maxOutputLength (${maxEntryUncompressedBytes} bytes) during decompression.`,
            { cause: err },
          );
        }
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to decompress APK entry "${entryName}" in ${apkPath}: ${message}`, {
          cause: err,
        });
      }
    } else {
      throw new Error(
        `Unsupported ZIP compression method (${compressionMethod}) for entry "${entryName}": ${apkPath}`,
      );
    }

    if (content.length > maxEntryUncompressedBytes) {
      throw new Error(
        `APK entry "${entryName}" decompressed size (${content.length} bytes) exceeds limit (${maxEntryUncompressedBytes} bytes).`,
      );
    }

    totalUncompressedBytes += content.length;
    if (totalUncompressedBytes > maxTotalUncompressedBytes) {
      throw new Error(
        `APK total decompressed size (${totalUncompressedBytes} bytes) exceeded limit (${maxTotalUncompressedBytes} bytes).`,
      );
    }

    const entryFindings = scanBufferForForbiddenSecrets(content, entryName, extraForbiddenValues);
    findings.push(...entryFindings);
  }

  return findings;
}

/**
 * CLI entry point.
 */
function main() {
  const apkArg = process.argv[2];
  if (!apkArg) {
    console.error('Usage: node scripts/audit-apk.mjs <path-to-apk>');
    process.exit(1);
  }

  const apkPath = path.resolve(apkArg);
  if (!fs.existsSync(apkPath)) {
    console.error(`ERROR: APK file not found: ${apkPath}`);
    process.exit(1);
  }

  const aapt2Path = resolveAndroidBuildTool('aapt2');
  if (!aapt2Path) {
    console.error(
      'ERROR: aapt2 not found on PATH or in Android SDK build-tools ($ANDROID_HOME/build-tools/*).',
    );
    process.exit(1);
  }

  const xmlTreeOutput = execFileSync(
    aapt2Path,
    ['dump', 'xmltree', apkPath, '--file', 'AndroidManifest.xml'],
    { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 },
  );

  const manifest = parseAapt2ManifestOutput(xmlTreeOutput);
  const trimmedServiceRoleKey = process.env['SUPABASE_SERVICE_ROLE_KEY']?.trim();
  const extraForbidden = trimmedServiceRoleKey ? [trimmedServiceRoleKey] : [];
  const secretFindings = scanApkZipEntries(apkPath, extraForbidden);

  const apksignerPath = resolveAndroidBuildTool('apksigner');
  let apksigner = {
    skipped: true,
    verified: true,
    detail: 'apksigner not found on PATH or Android SDK build-tools; skipped',
  };

  if (apksignerPath) {
    try {
      execFileSync(apksignerPath, ['verify', apkPath], {
        encoding: 'utf8',
        stdio: 'pipe',
      });
      apksigner = {
        skipped: false,
        verified: true,
        detail: `Verified by ${apksignerPath}`,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      apksigner = {
        skipped: false,
        verified: false,
        detail: message,
      };
    }
  }

  const report = evaluateApkAudit({ manifest, secretFindings, apksigner });
  const output = {
    apkPath,
    status: report.passed ? 'PASS' : 'FAIL',
    ...report,
  };

  console.log(JSON.stringify(output, null, 2));
  console.log('');
  console.log(`APK Audit Result: ${output.status}`);
  if (!report.passed) {
    for (const failure of report.failures) {
      console.error(`  FAIL: ${failure}`);
    }
    process.exit(1);
  }

  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
