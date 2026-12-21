import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../../..');

interface ReleaseSigningPluginModule {
  applyReleaseSigningToAppBuildGradle: (contents: string) => string;
  appendReleaseProguardRules: (existing?: string) => string;
  PROGUARD_KEEP_RULES: string;
}

interface ParsedAapt2Manifest {
  allowBackup: boolean | null;
  usesCleartextTraffic: boolean | null;
  permissions: string[];
  hasRequestInstallPackages: boolean;
}

interface SecretFinding {
  entry: string;
  reason: string;
}

interface ApkSignerResult {
  skipped: boolean;
  verified: boolean;
  detail: string;
}

interface ApkAuditCheck {
  passed: boolean;
  detail: string;
}

interface ApkAuditReport {
  passed: boolean;
  checks: {
    allowBackupFalse: ApkAuditCheck;
    usesCleartextTrafficFalse: ApkAuditCheck;
    noRequestInstallPackages: ApkAuditCheck;
    noForbiddenSecrets: ApkAuditCheck & { findings: SecretFinding[] };
    apkSignature: ApkAuditCheck & { skipped: boolean };
  };
  failures: string[];
}

interface AuditApkModule {
  MAX_ENTRY_UNCOMPRESSED_BYTES: number;
  MAX_TOTAL_UNCOMPRESSED_BYTES: number;
  parseAapt2ManifestOutput: (xmlTreeOutput: string) => ParsedAapt2Manifest;
  scanBufferForForbiddenSecrets: (
    input: Buffer | string,
    entryName?: string,
    extraForbiddenValues?: string[],
  ) => SecretFinding[];
  scanApkZipEntries: (
    apkPath: string,
    extraForbiddenValues?: string[],
    options?: {
      maxEntryUncompressedBytes?: number;
      maxTotalUncompressedBytes?: number;
    },
  ) => SecretFinding[];
  evaluateApkAudit: (input: {
    manifest: ParsedAapt2Manifest;
    secretFindings: SecretFinding[];
    apksigner?: ApkSignerResult;
  }) => ApkAuditReport;
  resolveAndroidBuildTool: (
    toolName: string,
    env?: Record<string, string | undefined>,
  ) => string | null;
}

const releasePlugin =
  require('../plugins/withReleaseSigningAndProguard.cjs') as ReleaseSigningPluginModule;

const auditModulePath = '../scripts/audit-apk.mjs';
const {
  MAX_ENTRY_UNCOMPRESSED_BYTES,
  MAX_TOTAL_UNCOMPRESSED_BYTES,
  evaluateApkAudit,
  parseAapt2ManifestOutput,
  scanApkZipEntries,
  scanBufferForForbiddenSecrets,
} = (await import(auditModulePath)) as AuditApkModule;

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mob14-release-test-'));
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

interface ZipEntrySpec {
  name: string;
  data: Buffer;
  compress?: boolean;
  overrideUncompressedSize?: number;
}

function buildZipArchive(entries: ZipEntrySpec[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const useDeflate = entry.compress !== false;
    const payload = useDeflate ? zlib.deflateRawSync(entry.data) : entry.data;
    const method = useDeflate ? 8 : 0;
    const uncompressedSize = entry.overrideUncompressedSize ?? entry.data.length;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(uncompressedSize, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(uncompressedSize, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBuf, payload);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

const SAMPLE_APP_BUILD_GRADLE = `
android {
    compileSdk 35
    defaultConfig {
        applicationId 'com.apartment.maintenanceledger'
        versionCode 1
        versionName "1.0.0"
    }
    signingConfigs {
        debug {
            storeFile file('debug.keystore')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }
    }
    buildTypes {
        debug {
            signingConfig signingConfigs.debug
        }
        release {
            signingConfig signingConfigs.debug
            shrinkResources (findProperty('android.enableShrinkResourcesInReleaseBuilds')?.toBoolean() ?: false)
            minifyEnabled enableProguardInReleaseBuilds
            proguardFiles getDefaultProguardFile("proguard-android.txt"), "proguard-rules.pro"
        }
    }
}
`;

function buildFakeJwt(payloadObj: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const sig = Buffer.from('fake-signature-bytes').toString('base64url');
  return `${header}.${payload}.${sig}`;
}

describe('withReleaseSigningAndProguard config plugin', () => {
  it('idempotently injects env-backed signingConfigs.release, minifyEnabled true, and shrinkResources true', () => {
    const firstPass = releasePlugin.applyReleaseSigningToAppBuildGradle(SAMPLE_APP_BUILD_GRADLE);
    const secondPass = releasePlugin.applyReleaseSigningToAppBuildGradle(firstPass);

    expect(secondPass).toBe(firstPass);

    // Env-var backed signingConfig with zero hardcoded secrets
    expect(firstPass).toContain('System.getenv("ANDROID_KEYSTORE_PATH")');
    expect(firstPass).toContain('System.getenv("ANDROID_KEYSTORE_PASSWORD")');
    expect(firstPass).toContain('System.getenv("ANDROID_KEY_ALIAS")');
    expect(firstPass).toContain('System.getenv("ANDROID_KEY_PASSWORD")');
    expect(firstPass).toContain('signingConfig signingConfigs.release');
    expect(firstPass).toContain('minifyEnabled true');
    expect(firstPass).toContain('shrinkResources true');

    // Verify no hardcoded password literals were introduced inside the release signing block
    const releaseSigningMatch = firstPass.match(
      /\/\/ \[MOB-14\] release signingConfig start[\s\S]*?\/\/ \[MOB-14\] release signingConfig end/,
    );
    expect(releaseSigningMatch).not.toBeNull();
    expect(releaseSigningMatch?.[0]).not.toMatch(/storePassword\s+['"]/);
    expect(releaseSigningMatch?.[0]).not.toMatch(/keyPassword\s+['"]/);
    expect(releaseSigningMatch?.[0]).not.toMatch(/keyAlias\s+['"]/);
  });

  it('throws on invalid or incomplete build.gradle input', () => {
    expect(() => releasePlugin.applyReleaseSigningToAppBuildGradle('')).toThrow(
      /Invalid build\.gradle/,
    );
    expect(() => releasePlugin.applyReleaseSigningToAppBuildGradle('android {}')).toThrow(
      /signingConfigs/,
    );
  });

  it('idempotently appends all required R8/ProGuard keep rules', () => {
    const existing = '# Existing Expo rules\n-keep class com.example.Custom { *; }\n';
    const firstPass = releasePlugin.appendReleaseProguardRules(existing);
    const secondPass = releasePlugin.appendReleaseProguardRules(firstPass);

    expect(secondPass).toBe(firstPass);
    expect(firstPass).toContain('# Existing Expo rules');
    expect(firstPass).toContain('-keep class com.reactnativegooglesignin.** { *; }');
    expect(firstPass).toContain('-keep class com.google.android.gms.auth.** { *; }');
    expect(firstPass).toContain('-keep class com.google.android.gms.common.** { *; }');
    expect(firstPass).toContain('-keep class expo.modules.sqlite.** { *; }');
    expect(firstPass).toContain('-keep class expo.modules.securestore.** { *; }');
    expect(firstPass).toContain('-keep class expo.modules.audio.** { *; }');
    expect(firstPass).toContain('-keep class androidx.media3.** { *; }');
    expect(firstPass).toContain('-keep class expo.modules.imagemanipulator.** { *; }');
    expect(firstPass).toContain('-keep class expo.modules.imagepicker.** { *; }');
    expect(firstPass).toContain('-keep class expo.modules.core.** { *; }');
    expect(firstPass).toContain('-keep class expo.modules.kotlin.** { *; }');
  });
});

describe('audit-apk manifest parser and audit evaluator', () => {
  const CLEAN_HEX_XMLTREE = `
N: android=http://schemas.android.com/apk/res/android
  E: manifest (line=2)
    E: uses-permission (line=5)
      A: android:name(0x01010003)="android.permission.INTERNET" (Raw: "android.permission.INTERNET")
    E: uses-permission (line=6)
      A: android:name(0x01010003)="android.permission.CAMERA" (Raw: "android.permission.CAMERA")
    E: application (line=10)
      A: android:allowBackup(0x01010280)=(type 0x12)0x0
      A: android:usesCleartextTraffic(0x010104ec)=(type 0x12)0x0
      A: android:name(0x01010003)=".MainApplication" (Raw: ".MainApplication")
`;

  const CLEAN_STRING_XMLTREE = `
E: manifest
  E: uses-permission
    A: android:name="android.permission.INTERNET"
  E: application
    A: android:allowBackup="false"
    A: android:usesCleartextTraffic="false"
`;

  it('passes audit when manifest flags are false (hex 0x0 and string false), no blocked permission, and zero secrets', () => {
    const hexManifest = parseAapt2ManifestOutput(CLEAN_HEX_XMLTREE);
    expect(hexManifest.allowBackup).toBe(false);
    expect(hexManifest.usesCleartextTraffic).toBe(false);
    expect(hexManifest.hasRequestInstallPackages).toBe(false);
    expect(hexManifest.permissions).toContain('android.permission.INTERNET');

    const anonJwt = buildFakeJwt({ role: 'anon', iss: 'supabase' });
    const secretFindings = scanBufferForForbiddenSecrets(
      `const anonKey = "${anonJwt}";`,
      'assets/index.android.bundle',
    );
    expect(secretFindings).toEqual([]);

    const report = evaluateApkAudit({
      manifest: hexManifest,
      secretFindings,
      apksigner: { skipped: false, verified: true, detail: 'Verified' },
    });
    expect(report.passed).toBe(true);
    expect(report.failures).toEqual([]);

    const strManifest = parseAapt2ManifestOutput(CLEAN_STRING_XMLTREE);
    const strReport = evaluateApkAudit({ manifest: strManifest, secretFindings: [] });
    expect(strReport.passed).toBe(true);
  });

  it('fails audit when android:allowBackup="true" or 0xffffffff', () => {
    const badXml = CLEAN_HEX_XMLTREE.replace(
      'android:allowBackup(0x01010280)=(type 0x12)0x0',
      'android:allowBackup(0x01010280)=(type 0x12)0xffffffff',
    );
    const manifest = parseAapt2ManifestOutput(badXml);
    expect(manifest.allowBackup).toBe(true);

    const report = evaluateApkAudit({ manifest, secretFindings: [] });
    expect(report.passed).toBe(false);
    expect(report.checks.allowBackupFalse.passed).toBe(false);
    expect(report.failures.some((msg) => msg.includes('allowBackup'))).toBe(true);
  });

  it('fails audit when android:usesCleartextTraffic="true"', () => {
    const badXml = CLEAN_STRING_XMLTREE.replace(
      'android:usesCleartextTraffic="false"',
      'android:usesCleartextTraffic="true"',
    );
    const manifest = parseAapt2ManifestOutput(badXml);
    expect(manifest.usesCleartextTraffic).toBe(true);

    const report = evaluateApkAudit({ manifest, secretFindings: [] });
    expect(report.passed).toBe(false);
    expect(report.checks.usesCleartextTrafficFalse.passed).toBe(false);
    expect(report.failures.some((msg) => msg.includes('usesCleartextTraffic'))).toBe(true);
  });

  it('fails audit when android.permission.REQUEST_INSTALL_PACKAGES is present', () => {
    const badXml = `${CLEAN_HEX_XMLTREE}
    E: uses-permission (line=18)
      A: android:name(0x01010003)="android.permission.REQUEST_INSTALL_PACKAGES"
`;
    const manifest = parseAapt2ManifestOutput(badXml);
    expect(manifest.hasRequestInstallPackages).toBe(true);

    const report = evaluateApkAudit({ manifest, secretFindings: [] });
    expect(report.passed).toBe(false);
    expect(report.checks.noRequestInstallPackages.passed).toBe(false);
  });

  it('fails audit when SUPABASE_SERVICE_ROLE_KEY literal or service_role JWT leaks into bundle', () => {
    const manifest = parseAapt2ManifestOutput(CLEAN_HEX_XMLTREE);

    const literalFindings = scanBufferForForbiddenSecrets(
      'process.env.SUPABASE_SERVICE_ROLE_KEY',
      'assets/index.android.bundle',
    );
    expect(literalFindings.length).toBeGreaterThan(0);

    const literalReport = evaluateApkAudit({ manifest, secretFindings: literalFindings });
    expect(literalReport.passed).toBe(false);
    expect(literalReport.checks.noForbiddenSecrets.passed).toBe(false);

    const serviceRoleJwt = buildFakeJwt({ role: 'service_role', iss: 'supabase' });
    const jwtFindings = scanBufferForForbiddenSecrets(
      `const leaked = "${serviceRoleJwt}";`,
      'assets/index.android.bundle',
    );
    expect(jwtFindings.some((f) => f.reason.includes('service_role'))).toBe(true);

    const jwtReport = evaluateApkAudit({ manifest, secretFindings: jwtFindings });
    expect(jwtReport.passed).toBe(false);
    expect(jwtReport.checks.noForbiddenSecrets.passed).toBe(false);
  });

  it('fails audit when apksigner runs and reports verification failure', () => {
    const manifest = parseAapt2ManifestOutput(CLEAN_HEX_XMLTREE);
    const report = evaluateApkAudit({
      manifest,
      secretFindings: [],
      apksigner: { skipped: false, verified: false, detail: 'DOES NOT VERIFY' },
    });
    expect(report.passed).toBe(false);
    expect(report.checks.apkSignature.passed).toBe(false);
  });

  it('scopes allowBackup and usesCleartextTraffic strictly under E: application', () => {
    const xmlWithNestedAndSiblingFlags = `
N: android=http://schemas.android.com/apk/res/android
  E: manifest (line=2)
    E: application (line=10)
      A: android:allowBackup(0x01010280)=(type 0x12)0x0
      A: android:usesCleartextTraffic(0x010104ec)=(type 0x12)0x0
      E: activity (line=12)
        A: android:name=".MainActivity"
        A: android:allowBackup="true"
      E: meta-data (line=15)
        A: android:usesCleartextTraffic="true"
    E: queries (line=20)
      A: android:allowBackup="true"
      A: android:usesCleartextTraffic="true"
`;
    const manifest = parseAapt2ManifestOutput(xmlWithNestedAndSiblingFlags);
    expect(manifest.allowBackup).toBe(false);
    expect(manifest.usesCleartextTraffic).toBe(false);

    const xmlMissingAppFlags = `
E: manifest
  E: application
    E: activity
      A: android:allowBackup="false"
      A: android:usesCleartextTraffic="false"
`;
    const missingManifest = parseAapt2ManifestOutput(xmlMissingAppFlags);
    expect(missingManifest.allowBackup).toBeNull();
    expect(missingManifest.usesCleartextTraffic).toBeNull();
  });

  it('detects sb_secret_ Supabase secret key markers in scanBufferForForbiddenSecrets', () => {
    const findings = scanBufferForForbiddenSecrets(
      'const secret = "sb_secret_prod_abc123xyz987";',
      'classes.dex',
    );
    expect(findings.some((f) => f.reason.includes('sb_secret_'))).toBe(true);
  });

  it('scans classes*.dex, resources.arsc, and lib/**/*.so entries inside APK archives', () => {
    const dir = createTempDir();
    const apkPath = path.join(dir, 'leaked-native.apk');
    const zipBytes = buildZipArchive([
      {
        name: 'classes.dex',
        data: Buffer.from('dex\n035\0safe-marker'),
      },
      {
        name: 'classes2.dex',
        data: Buffer.from('dex\n035\0sb_secret_leaked_in_dex2'),
      },
      {
        name: 'resources.arsc',
        data: Buffer.from('\x02\x00\x0c\x00SUPABASE_SERVICE_ROLE_KEY'),
      },
      {
        name: 'lib/arm64-v8a/libnative.so',
        data: Buffer.from('\x7fELF...{"role":"service_role"}'),
      },
    ]);
    fs.writeFileSync(apkPath, zipBytes);

    const findings = scanApkZipEntries(apkPath);
    expect(findings.map((f) => f.entry)).toEqual([
      'classes2.dex',
      'resources.arsc',
      'lib/arm64-v8a/libnative.so',
    ]);
  });

  it('enforces maxOutputLength per entry and total decompressed bytes cap against zip bombs', () => {
    const dir = createTempDir();
    expect(MAX_ENTRY_UNCOMPRESSED_BYTES).toBe(64 * 1024 * 1024);
    expect(MAX_TOTAL_UNCOMPRESSED_BYTES).toBeGreaterThanOrEqual(MAX_ENTRY_UNCOMPRESSED_BYTES);

    // Oversized compressed payload with spoofed small header size so inflateRawSync maxOutputLength triggers
    const bombApkPath = path.join(dir, 'entry-bomb.apk');
    const oversizedPayload = Buffer.alloc(MAX_ENTRY_UNCOMPRESSED_BYTES + 1024);
    fs.writeFileSync(
      bombApkPath,
      buildZipArchive([
        {
          name: 'classes.dex',
          data: oversizedPayload,
          compress: true,
          overrideUncompressedSize: 128,
        },
      ]),
    );
    expect(() => scanApkZipEntries(bombApkPath)).toThrow(/maxOutputLength/i);

    // Multiple entries exceeding total uncompressed cap
    const totalBombApkPath = path.join(dir, 'total-bomb.apk');
    const chunk = Buffer.alloc(1024 * 1024, 0x41);
    fs.writeFileSync(
      totalBombApkPath,
      buildZipArchive([
        { name: 'classes.dex', data: chunk, compress: true },
        { name: 'classes2.dex', data: chunk, compress: true },
      ]),
    );
    expect(() =>
      scanApkZipEntries(totalBombApkPath, [], {
        maxEntryUncompressedBytes: 2 * 1024 * 1024,
        maxTotalUncompressedBytes: 1500 * 1024,
      }),
    ).toThrow(/total/i);
  });

  it('fails closed on corrupt or truncated ZIP structures, invalid headers, out-of-bounds slices, unsupported compression, and deflate errors', () => {
    const dir = createTempDir();

    // 1. EOCD commentLen mismatch (trailing bytes after EOCD without matching comment length)
    const baseZip = buildZipArchive([
      { name: 'classes.dex', data: Buffer.from('dex\n035\0safe'), compress: false },
    ]);
    const eocdMismatchPath = path.join(dir, 'eocd-mismatch.apk');
    fs.writeFileSync(eocdMismatchPath, Buffer.concat([baseZip, Buffer.from('trailing-garbage')]));
    expect(() => scanApkZipEntries(eocdMismatchPath)).toThrow(/EOCD/i);

    // 2. Corrupt central directory signature
    const corruptCd = Buffer.from(baseZip);
    const cdOffset = corruptCd.readUInt32LE(corruptCd.length - 6);
    corruptCd.writeUInt32LE(0xdeadbeef, cdOffset);
    const corruptCdPath = path.join(dir, 'corrupt-cd.apk');
    fs.writeFileSync(corruptCdPath, corruptCd);
    expect(() => scanApkZipEntries(corruptCdPath)).toThrow(/central directory/i);

    // 3. Invalid local file header signature
    const corruptLocal = Buffer.from(baseZip);
    corruptLocal.writeUInt32LE(0xdeadbeef, 0);
    const corruptLocalPath = path.join(dir, 'corrupt-local.apk');
    fs.writeFileSync(corruptLocalPath, corruptLocal);
    expect(() => scanApkZipEntries(corruptLocalPath)).toThrow(/local file header/i);

    // 4. Out-of-bounds entry slice (compressedSize larger than archive)
    const oobZip = Buffer.from(baseZip);
    oobZip.writeUInt32LE(0x00ffffff, cdOffset + 20);
    const oobPath = path.join(dir, 'oob-slice.apk');
    fs.writeFileSync(oobPath, oobZip);
    expect(() => scanApkZipEntries(oobPath)).toThrow(/out-of-bounds/i);

    // 5. Unsupported compression method (e.g. 99)
    const unsupportedMethodZip = Buffer.from(baseZip);
    unsupportedMethodZip.writeUInt16LE(99, cdOffset + 10);
    const unsupportedMethodPath = path.join(dir, 'unsupported-method.apk');
    fs.writeFileSync(unsupportedMethodPath, unsupportedMethodZip);
    expect(() => scanApkZipEntries(unsupportedMethodPath)).toThrow(
      /unsupported zip compression method/i,
    );

    // 6. Corrupt deflate payload causing zlib.inflateRawSync error
    const deflatedZip = buildZipArchive([
      {
        name: 'assets/index.android.bundle',
        data: Buffer.from('console.log("hello world");'),
        compress: true,
      },
    ]);
    const localNameLen = deflatedZip.readUInt16LE(26);
    const payloadOffset = 30 + localNameLen;
    deflatedZip.writeUInt8(deflatedZip.readUInt8(payloadOffset) ^ 0xff, payloadOffset);
    deflatedZip.writeUInt8(deflatedZip.readUInt8(payloadOffset + 1) ^ 0xff, payloadOffset + 1);
    const corruptDeflatePath = path.join(dir, 'corrupt-deflate.apk');
    fs.writeFileSync(corruptDeflatePath, deflatedZip);
    expect(() => scanApkZipEntries(corruptDeflatePath)).toThrow(/decompress/i);
  });

  it('detects UTF-16LE encoded SUPABASE_SERVICE_ROLE_KEY and sb_secret_ in buffers and resources.arsc', () => {
    const utf16KeyBuf = Buffer.from('config: SUPABASE_SERVICE_ROLE_KEY=xyz', 'utf16le');
    const keyFindings = scanBufferForForbiddenSecrets(utf16KeyBuf, 'resources.arsc');
    expect(keyFindings.some((f) => f.reason.includes('SUPABASE_SERVICE_ROLE_KEY'))).toBe(true);

    const utf16SecretBuf = Buffer.from('sb_secret_utf16le_leaked_token', 'utf16le');
    const secretFindings = scanBufferForForbiddenSecrets(utf16SecretBuf, 'resources.arsc');
    expect(secretFindings.some((f) => f.reason.includes('sb_secret_'))).toBe(true);

    const dir = createTempDir();
    const apkPath = path.join(dir, 'utf16-leak.apk');
    fs.writeFileSync(
      apkPath,
      buildZipArchive([
        {
          name: 'resources.arsc',
          data: Buffer.concat([Buffer.from([0x02, 0x00, 0x0c, 0x00]), utf16SecretBuf]),
        },
      ]),
    );
    const apkFindings = scanApkZipEntries(apkPath);
    expect(apkFindings).toEqual([
      {
        entry: 'resources.arsc',
        reason: 'Found Supabase sb_secret_ secret key marker',
      },
    ]);
  });

  it('detects unquoted JS {role:"service_role"} markers without matching unrelated identifier suffixes', () => {
    const unquotedDouble = scanBufferForForbiddenSecrets(
      'const cfg={role:"service_role",url:"https://example.supabase.co"};',
      'assets/index.android.bundle',
    );
    expect(unquotedDouble.some((f) => f.reason.includes('service_role'))).toBe(true);

    const unquotedSingle = scanBufferForForbiddenSecrets(
      "const cfg = { role: 'service_role' };",
      'assets/index.android.bundle',
    );
    expect(unquotedSingle.some((f) => f.reason.includes('service_role'))).toBe(true);

    const nonMatch = scanBufferForForbiddenSecrets(
      'const cfg = { myrole: "service_role" };',
      'assets/index.android.bundle',
    );
    expect(nonMatch).toEqual([]);
  });
});

describe('release shell script hardening', () => {
  it('device-preflight.sh rejects invalid --package names before running adb', async () => {
    const scriptPath = path.join(REPO_ROOT, 'scripts/release/device-preflight.sh');
    await expect(
      execFileAsync('bash', [scriptPath, '--package', 'com.evil;id']),
    ).rejects.toMatchObject({
      code: 1,
    });
    await expect(
      execFileAsync('bash', [scriptPath, '--package', 'singlelabel']),
    ).rejects.toMatchObject({
      code: 1,
    });
  });

  it('build-release-apk.sh detects SUPABASE_SERVICE_ROLE_KEY substring leak after whitespace trimming', async () => {
    const dir = createTempDir();
    const dummyKeystore = path.join(dir, 'release.jks');
    fs.writeFileSync(dummyKeystore, 'dummy-keystore');
    const scriptPath = path.join(REPO_ROOT, 'apps/mobile/scripts/build-release-apk.sh');

    await expect(
      execFileAsync('bash', [scriptPath], {
        env: {
          ...process.env,
          EXPO_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
          EXPO_PUBLIC_SUPABASE_ANON_KEY: '  prefix-secret_role_value_123456-suffix  ',
          EXPO_PUBLIC_API_BASE_URL: 'https://ledger.example.com',
          EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID: 'client-id',
          ANDROID_KEYSTORE_PATH: dummyKeystore,
          ANDROID_KEYSTORE_PASSWORD: 'pass',
          ANDROID_KEY_ALIAS: 'alias',
          ANDROID_KEY_PASSWORD: 'pass',
          SUPABASE_SERVICE_ROLE_KEY: '  secret_role_value_123456  ',
        },
      }),
    ).rejects.toMatchObject({
      code: 1,
    });
  });
});
