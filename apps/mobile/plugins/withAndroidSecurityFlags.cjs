'use strict';

const { withAndroidManifest } = require('@expo/config-plugins');

const BLOCKED_PERMISSIONS = new Set(['android.permission.REQUEST_INSTALL_PACKAGES']);

/**
 * Pure manifest transformer applying mandatory Android security flags:
 * - android:allowBackup="false"
 * - android:usesCleartextTraffic="false"
 * - strips android.permission.REQUEST_INSTALL_PACKAGES
 *
 * @param {import('@expo/config-plugins').AndroidManifest} androidManifest
 * @returns {import('@expo/config-plugins').AndroidManifest}
 */
function applyAndroidSecurityFlags(androidManifest) {
  if (!androidManifest || typeof androidManifest !== 'object' || !androidManifest.manifest) {
    throw new Error('Invalid AndroidManifest object: missing root manifest element.');
  }

  const manifest = androidManifest.manifest;

  if (!Array.isArray(manifest.application) || manifest.application.length === 0) {
    manifest.application = [{ $: {} }];
  }

  for (const app of manifest.application) {
    if (!app.$ || typeof app.$ !== 'object') {
      app.$ = {};
    }
    app.$['android:allowBackup'] = 'false';
    app.$['android:usesCleartextTraffic'] = 'false';
  }

  if (Array.isArray(manifest['uses-permission'])) {
    manifest['uses-permission'] = manifest['uses-permission'].filter((perm) => {
      const name = perm && perm.$ ? perm.$['android:name'] : undefined;
      return typeof name !== 'string' || !BLOCKED_PERMISSIONS.has(name);
    });
  }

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
