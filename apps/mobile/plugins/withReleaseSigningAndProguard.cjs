'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { withAppBuildGradle, withDangerousMod } = require('@expo/config-plugins');

const SIGNING_START_MARKER = '// [MOB-14] release signingConfig start';
const SIGNING_END_MARKER = '// [MOB-14] release signingConfig end';
const BUILD_TYPE_START_MARKER = '// [MOB-14] release buildType config start';
const BUILD_TYPE_END_MARKER = '// [MOB-14] release buildType config end';

const PROGUARD_START_MARKER = '# >>> MOB-14 Apartment Ledger Release ProGuard Keep Rules >>>';
const PROGUARD_END_MARKER = '# <<< MOB-14 Apartment Ledger Release ProGuard Keep Rules <<<';

const PROGUARD_KEEP_RULES = [
  PROGUARD_START_MARKER,
  '# Preserve native JNI / reflection bridges for Google Sign-In and Play Services',
  '-keep class com.reactnativegooglesignin.** { *; }',
  '-keep class com.google.android.gms.auth.** { *; }',
  '-keep class com.google.android.gms.common.** { *; }',
  '-dontwarn com.google.android.gms.**',
  '',
  '# Preserve Expo SQLite native module and cursor bindings',
  '-keep class expo.modules.sqlite.** { *; }',
  '',
  '# Preserve Expo SecureStore keystore and cipher bindings',
  '-keep class expo.modules.securestore.** { *; }',
  '',
  '# Preserve Expo Audio and AndroidX Media3 playback classes',
  '-keep class expo.modules.audio.** { *; }',
  '-keep class androidx.media3.** { *; }',
  '-dontwarn androidx.media3.**',
  '',
  '# Preserve Expo Image Manipulator and Image Picker modules',
  '-keep class expo.modules.imagemanipulator.** { *; }',
  '-keep class expo.modules.imagepicker.** { *; }',
  '',
  '# Preserve Expo Modules Core and Kotlin DSL reflection metadata',
  '-keep class expo.modules.core.** { *; }',
  '-keep class expo.modules.kotlin.** { *; }',
  '-keepclassmembers class * { @expo.modules.kotlin.records.Field <fields>; }',
  PROGUARD_END_MARKER,
].join('\n');

const RELEASE_SIGNING_SNIPPET = [
  `        ${SIGNING_START_MARKER}`,
  '        release {',
  '            def keystorePath = System.getenv("ANDROID_KEYSTORE_PATH")',
  '            if (keystorePath) {',
  '                storeFile file(keystorePath)',
  '                storePassword System.getenv("ANDROID_KEYSTORE_PASSWORD")',
  '                keyAlias System.getenv("ANDROID_KEY_ALIAS")',
  '                keyPassword System.getenv("ANDROID_KEY_PASSWORD")',
  '            }',
  '        }',
  `        ${SIGNING_END_MARKER}`,
].join('\n');

const RELEASE_BUILD_TYPE_SNIPPET = [
  `            ${BUILD_TYPE_START_MARKER}`,
  '            if (System.getenv("ANDROID_KEYSTORE_PATH")) {',
  '                signingConfig signingConfigs.release',
  '            } else {',
  '                signingConfig signingConfigs.debug',
  '            }',
  '            minifyEnabled true',
  '            shrinkResources true',
  `            ${BUILD_TYPE_END_MARKER}`,
].join('\n');

/**
 * Finds the start and end character indices of a named Groovy block (e.g. `signingConfigs { ... }`).
 * Returns null if the block is not found or braces are unbalanced.
 *
 * @param {string} source
 * @param {string} blockName
 * @param {number} [searchFrom=0]
 * @returns {{ blockStart: number; openBrace: number; closeBrace: number } | null}
 */
function findGroovyBlock(source, blockName, searchFrom = 0) {
  const pattern = new RegExp(`\\b${blockName}\\s*\\{`, 'g');
  pattern.lastIndex = searchFrom;
  const match = pattern.exec(source);
  if (!match) {
    return null;
  }

  const openBrace = source.indexOf('{', match.index);
  let depth = 0;

  for (let i = openBrace; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return {
          blockStart: match.index,
          openBrace,
          closeBrace: i,
        };
      }
    }
  }

  return null;
}

/**
 * Replaces an existing marker-delimited region in a string, or returns null if markers are absent.
 *
 * @param {string} source
 * @param {string} startMarker
 * @param {string} endMarker
 * @param {string} replacement
 * @returns {string | null}
 */
function replaceMarkedRegion(source, startMarker, endMarker, replacement) {
  const startIdx = source.indexOf(startMarker);
  if (startIdx === -1) {
    return null;
  }
  const endIdx = source.indexOf(endMarker, startIdx);
  if (endIdx === -1) {
    throw new Error(`Malformed build configuration: found ${startMarker} without ${endMarker}.`);
  }

  const lineStart = source.lastIndexOf('\n', startIdx);
  const regionStart = lineStart === -1 ? 0 : lineStart + 1;
  const regionEnd = endIdx + endMarker.length;

  return `${source.slice(0, regionStart)}${replacement}${source.slice(regionEnd)}`;
}

/**
 * Idempotently configures `signingConfigs.release` (reading exclusively from environment variables)
 * and hardens `buildTypes.release` (`signingConfigs.release`, `minifyEnabled true`, `shrinkResources true`)
 * in `android/app/build.gradle`.
 *
 * @param {string} buildGradleContents
 * @returns {string}
 */
function applyReleaseSigningToAppBuildGradle(buildGradleContents) {
  if (typeof buildGradleContents !== 'string' || buildGradleContents.trim().length === 0) {
    throw new Error('Invalid build.gradle contents: expected a non-empty string.');
  }

  let updated = buildGradleContents;

  // 1. Configure signingConfigs.release (env-var backed only, zero hardcoded secrets)
  const replacedSigning = replaceMarkedRegion(
    updated,
    SIGNING_START_MARKER,
    SIGNING_END_MARKER,
    RELEASE_SIGNING_SNIPPET,
  );

  if (replacedSigning !== null) {
    updated = replacedSigning;
  } else {
    const signingConfigsBlock = findGroovyBlock(updated, 'signingConfigs');
    if (!signingConfigsBlock) {
      throw new Error(
        'Could not locate `signingConfigs { ... }` block in android/app/build.gradle.',
      );
    }

    const beforeClose = updated.slice(0, signingConfigsBlock.closeBrace);
    const afterClose = updated.slice(signingConfigsBlock.closeBrace);
    updated = `${beforeClose.trimEnd()}\n${RELEASE_SIGNING_SNIPPET}\n    ${afterClose.trimStart()}`;
  }

  // 2. Configure buildTypes.release (signingConfig + minifyEnabled + shrinkResources)
  const replacedBuildType = replaceMarkedRegion(
    updated,
    BUILD_TYPE_START_MARKER,
    BUILD_TYPE_END_MARKER,
    RELEASE_BUILD_TYPE_SNIPPET,
  );

  if (replacedBuildType !== null) {
    return replacedBuildType;
  }

  const buildTypesBlock = findGroovyBlock(updated, 'buildTypes');
  if (!buildTypesBlock) {
    throw new Error('Could not locate `buildTypes { ... }` block in android/app/build.gradle.');
  }

  const buildTypesBody = updated.slice(buildTypesBlock.openBrace, buildTypesBlock.closeBrace + 1);
  const releaseBlockInBody = findGroovyBlock(buildTypesBody, 'release');
  if (!releaseBlockInBody) {
    throw new Error(
      'Could not locate `buildTypes.release { ... }` block in android/app/build.gradle.',
    );
  }

  const releaseOpen = buildTypesBlock.openBrace + releaseBlockInBody.openBrace;
  const releaseClose = buildTypesBlock.openBrace + releaseBlockInBody.closeBrace;
  const releaseInner = updated.slice(releaseOpen + 1, releaseClose);

  // Strip default single-line signingConfig / minifyEnabled / shrinkResources lines in release block
  const cleanedLines = releaseInner
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      if (/^signingConfig\s+/.test(trimmed)) {
        return false;
      }
      if (/^minifyEnabled\s+/.test(trimmed)) {
        return false;
      }
      if (/^shrinkResources\s+/.test(trimmed)) {
        return false;
      }
      return true;
    })
    .join('\n')
    .replace(/^\n+/, '');

  const hasProguardFiles = /\bproguardFiles\b/.test(cleanedLines);
  const proguardLine = hasProguardFiles
    ? ''
    : '            proguardFiles getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro"\n';

  const newReleaseInner = `\n${RELEASE_BUILD_TYPE_SNIPPET}\n${proguardLine}${cleanedLines}`;

  return `${updated.slice(0, releaseOpen + 1)}${newReleaseInner}${updated.slice(releaseClose)}`;
}

/**
 * Idempotently appends MOB-14 R8/ProGuard keep rules to `android/app/proguard-rules.pro`.
 *
 * @param {string} existingRules
 * @returns {string}
 */
function appendReleaseProguardRules(existingRules = '') {
  if (typeof existingRules !== 'string') {
    throw new Error('Invalid proguard-rules.pro contents: expected a string.');
  }

  const replaced = replaceMarkedRegion(
    existingRules,
    PROGUARD_START_MARKER,
    PROGUARD_END_MARKER,
    PROGUARD_KEEP_RULES,
  );
  if (replaced !== null) {
    return replaced.endsWith('\n') ? replaced : `${replaced}\n`;
  }

  const trimmed = existingRules.trimEnd();
  if (trimmed.length === 0) {
    return `${PROGUARD_KEEP_RULES}\n`;
  }

  return `${trimmed}\n\n${PROGUARD_KEEP_RULES}\n`;
}

/**
 * Expo config plugin configuring env-backed Android release signing, R8/ProGuard minification,
 * resource shrinking, and native module ProGuard keep rules.
 *
 * @param {import('@expo/config-types').ExpoConfig} config
 * @returns {import('@expo/config-types').ExpoConfig}
 */
function withReleaseSigningAndProguard(config) {
  let nextConfig = withAppBuildGradle(config, (modConfig) => {
    if (modConfig.modResults.language !== 'groovy') {
      throw new Error(
        `Unsupported build.gradle language "${modConfig.modResults.language}": expected "groovy".`,
      );
    }
    modConfig.modResults.contents = applyReleaseSigningToAppBuildGradle(
      modConfig.modResults.contents,
    );
    return modConfig;
  });

  nextConfig = withDangerousMod(nextConfig, [
    'android',
    async (modConfig) => {
      const proguardPath = path.join(
        modConfig.modRequest.platformProjectRoot,
        'app',
        'proguard-rules.pro',
      );
      const existing = fs.existsSync(proguardPath) ? fs.readFileSync(proguardPath, 'utf8') : '';
      const updated = appendReleaseProguardRules(existing);
      fs.mkdirSync(path.dirname(proguardPath), { recursive: true });
      fs.writeFileSync(proguardPath, updated, 'utf8');
      return modConfig;
    },
  ]);

  return nextConfig;
}

withReleaseSigningAndProguard.applyReleaseSigningToAppBuildGradle =
  applyReleaseSigningToAppBuildGradle;
withReleaseSigningAndProguard.appendReleaseProguardRules = appendReleaseProguardRules;
withReleaseSigningAndProguard.PROGUARD_KEEP_RULES = PROGUARD_KEEP_RULES;

module.exports = withReleaseSigningAndProguard;
