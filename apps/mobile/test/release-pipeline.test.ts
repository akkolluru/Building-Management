import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);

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
  parseAapt2ManifestOutput: (xmlTreeOutput: string) => ParsedAapt2Manifest;
  scanBufferForForbiddenSecrets: (
    input: Buffer | string,
    entryName?: string,
    extraForbiddenValues?: string[],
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
const { evaluateApkAudit, parseAapt2ManifestOutput, scanBufferForForbiddenSecrets } = (await import(
  auditModulePath
)) as AuditApkModule;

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
});
