'use strict';

const { withAndroidManifest } = require('@expo/config-plugins');

const BLOCKED_PERMISSIONS = new Set(['android.permission.REQUEST_INSTALL_PACKAGES']);
const TOOLS_NAMESPACE = 'http://schemas.android.com/tools';
const REQUIRED_TOOLS_REPLACE = ['android:allowBackup', 'android:usesCleartextTraffic'];

/**
 * Pure manifest transformer applying mandatory Android security flags:
 * - xmlns:tools declaration on <manifest>
 * - android:allowBackup="false" and android:usesCleartextTraffic="false"
 * - tools:replace="android:allowBackup,android:usesCleartextTraffic" (preserving existing entries)
 * - <uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" tools:node="remove" />
 *
 * @param {import('@expo/config-plugins').AndroidManifest} androidManifest
 * @returns {import('@expo/config-plugins').AndroidManifest}
 */
function applyAndroidSecurityFlags(androidManifest) {
  if (!androidManifest || typeof androidManifest !== 'object' || !androidManifest.manifest) {
    throw new Error('Invalid AndroidManifest object: missing root manifest element.');
  }

  const manifest = androidManifest.manifest;
  if (!manifest.$ || typeof manifest.$ !== 'object') {
    manifest.$ = {};
  }
  manifest.$['xmlns:tools'] = TOOLS_NAMESPACE;

  if (!Array.isArray(manifest.application) || manifest.application.length === 0) {
    manifest.application = [{ $: {} }];
  }

  for (const app of manifest.application) {
    if (!app.$ || typeof app.$ !== 'object') {
      app.$ = {};
    }
    app.$['android:allowBackup'] = 'false';
    app.$['android:usesCleartextTraffic'] = 'false';

    const existingReplace =
      typeof app.$['tools:replace'] === 'string'
        ? app.$['tools:replace']
            .split(',')
            .map((entry) => entry.trim())
            .filter(Boolean)
        : [];
    for (const attr of REQUIRED_TOOLS_REPLACE) {
      if (!existingReplace.includes(attr)) {
        existingReplace.push(attr);
      }
    }
    app.$['tools:replace'] = existingReplace.join(',');
  }

  const existingPermissions = Array.isArray(manifest['uses-permission'])
    ? manifest['uses-permission']
    : [];
  const filteredPermissions = existingPermissions.filter((perm) => {
    const name = perm && perm.$ ? perm.$['android:name'] : undefined;
    return typeof name !== 'string' || !BLOCKED_PERMISSIONS.has(name);
  });

  for (const blockedPerm of BLOCKED_PERMISSIONS) {
    filteredPermissions.push({
      $: {
        'android:name': blockedPerm,
        'tools:node': 'remove',
      },
    });
  }
  manifest['uses-permission'] = filteredPermissions;

  return androidManifest;
}

/**
 * Expo config plugin enforcing AndroidManifest.xml security flags.
 *
 * @param {import('@expo/config-types').ExpoConfig} config
 * @returns {import('@expo/config-types').ExpoConfig}
 */
function withAndroidSecurityFlags(config) {
  return withAndroidManifest(config, (modConfig) => {
    modConfig.modResults = applyAndroidSecurityFlags(modConfig.modResults);
    return modConfig;
  });
}

withAndroidSecurityFlags.applyAndroidSecurityFlags = applyAndroidSecurityFlags;
withAndroidSecurityFlags.BLOCKED_PERMISSIONS = BLOCKED_PERMISSIONS;

module.exports = withAndroidSecurityFlags;
