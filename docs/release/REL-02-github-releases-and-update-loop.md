# REL-02: GitHub Releases & Android Update-Loop Runbook

This runbook documents how to package a signed Android release APK, publish it to the public releases-only GitHub repository (`akkolluru/Building-Management`), register its metadata in `/admin/config/release`, verify the live `/api/app-version` endpoint, and validate the Android `UpdateBanner` browser-handoff update loop.

## 1. Architecture & Security Invariants

- **Pinned Releases Repository:** `akkolluru/Building-Management` (public releases-only repository).
  - Enforced across the stack via `APK_RELEASES_URL_PREFIX = 'https://github.com/akkolluru/Building-Management/releases/download/'` (`packages/shared/src/constants.ts`), `PinnedApkUrlSchema` (`packages/shared/src/schemas.ts`), the database `app_release_config_apk_url_chk` constraint, and `validatePinnedApkUrl()` in `apps/mobile/src/update/update-checker.ts`.
  - Download URLs must use `https://`, contain no query (`?`), fragment (`#`), whitespace, `..`, or `@`, and end with `.apk`.
- **Zero In-App Self-Install Permissions:**
  - `apps/mobile/plugins/withAndroidSecurityFlags.cjs` enforces `android:allowBackup="false"`, `android:usesCleartextTraffic="false"`, and strips `android.permission.REQUEST_INSTALL_PACKAGES` from the merged `AndroidManifest.xml`.
  - Updates are **never** downloaded or installed inside the app process; tapping **Download Update in Browser** in `UpdateBanner` hands the validated GitHub Releases URL to the Android system browser via `Linking.openURL()`.

## 2. Pre-Flight: Verify Signed APK & Manifest Security Flags

1. Obtain the signed release APK (for example, `apartment-ledger-v1.0.0.apk` built from `apps/mobile` with `android.package = "com.apartment.maintenanceledger"` and matching `android.versionCode` / `version` — set `android.versionCode >= 2` when registering via `/admin/config/release` against a freshly seeded database whose `app_release_config` row starts at `versionCode = 1`).
2. Verify that `android.permission.REQUEST_INSTALL_PACKAGES` is absent from the signed APK manifest (and from generated `AndroidManifest.xml` when running Expo prebuild):

```bash
# Using Android SDK build-tools (aapt / aapt2)
aapt dump permissions path/to/apartment-ledger-v1.0.0.apk | grep -i REQUEST_INSTALL_PACKAGES && exit 1 || echo "OK: REQUEST_INSTALL_PACKAGES not present"
```

3. Confirm the signing certificate fingerprint matches your expected release keystore:

```bash
apksigner verify --print-certs path/to/apartment-ledger-v1.0.0.apk
```

## 3. Package Checksums & Release Metadata

Run [`scripts/release/package-github-release.mjs`](../../scripts/release/package-github-release.mjs) against the signed APK to compute the real SHA-256 checksum and generate `SHA256SUMS.txt` and `release-metadata.json`:

```bash
node scripts/release/package-github-release.mjs \
  --apk dist/release/apartment-ledger-v1.0.0.apk \
  --version 1.0.0 \
  --version-code 2 \
  --notes "Initial v1.0.0 production release." \
  --repo akkolluru/Building-Management \
  --out-dir dist/release
```

Verify the generated checksum file locally before uploading:

```bash
(cd dist/release && shasum -a 256 -c SHA256SUMS.txt)
```

Expected generated files in `dist/release/`:

- `SHA256SUMS.txt` — `<64-hex-sha256>  apartment-ledger-v1.0.0.apk`
- `release-metadata.json` — exact JSON shape accepted by `/admin/config/release` and returned by `GET /api/app-version`:

```json
{
  "latest_apk_version_code": 2,
  "latest_apk_version_name": "1.0.0",
  "latest_apk_url": "https://github.com/akkolluru/Building-Management/releases/download/v1.0.0/apartment-ledger-v1.0.0.apk",
  "latest_apk_sha256": "<64-char lowercase hex>",
  "release_notes": "Initial v1.0.0 production release."
}
```

> **Note on seeded `versionCode` (`1`) and strict monotonicity:** `supabase/seed.sql` seeds `app_release_config` (`id = 1`) with `latest_apk_version_code = 1`, a placeholder `latest_apk_url` (`.../treasurer-v1.0.0.apk`), and a placeholder `latest_apk_sha256` (`000...000`). Both `/admin/config/release` (`hasReleaseBinaryOrNameChanged` / `validateReleaseField`) and the `admin_update_release_config` Postgres RPC require `latest_apk_version_code` to **strictly exceed** the currently persisted value (`> 1`) whenever `latest_apk_url`, `latest_apk_sha256`, or `latest_apk_version_name` changes — with no exemption for replacing the seeded placeholder values.
>
> - **Standard `/admin/config/release` workflow:** Build the signed `v1.0.0` APK with `android.versionCode >= 2` (e.g., `2`) and register `latest_apk_version_code: 2` in `/admin/config/release`. Every subsequent binary release (`v1.0.1`, `v1.1.0`, etc.) must likewise increment `latest_apk_version_code` strictly above the persisted value.
> - **If `versionCode = 1` is required for `v1.0.0`:** Perform an explicit out-of-band SQL update on the seeded placeholder `app_release_config` (`id = 1`) row in Postgres to replace the placeholder `latest_apk_url` and `latest_apk_sha256` while keeping `latest_apk_version_code = 1`, then use `/admin/config/release` for subsequent releases (`versionCode >= 2`).

## 4. Publish Release Assets to `akkolluru/Building-Management`

Create a GitHub Release tagged `v1.0.0` on the public releases-only repository `akkolluru/Building-Management` and attach **both** the signed APK and `SHA256SUMS.txt`:

```bash
gh release create v1.0.0 \
  dist/release/apartment-ledger-v1.0.0.apk \
  dist/release/SHA256SUMS.txt \
  --repo akkolluru/Building-Management \
  --title "v1.0.0" \
  --notes "Initial v1.0.0 production release."
```

Verify that the pinned asset URL is publicly reachable over HTTPS without authentication:

```bash
curl -fsSLI "https://github.com/akkolluru/Building-Management/releases/download/v1.0.0/apartment-ledger-v1.0.0.apk"
```

## 5. Register Release Metadata in `/admin/config/release`

1. Sign in to the deployed web app as an active **Admin** user and open `/admin/config/release`.
2. Populate the form fields using the exact values from `dist/release/release-metadata.json`:
   - **Latest APK Version Code:** `latest_apk_version_code` (e.g. `2` when updating past the seeded `versionCode = 1` placeholder row; must strictly exceed the currently persisted `latest_apk_version_code`)
   - **Latest APK Version Name:** `latest_apk_version_name` (e.g. `1.0.0`)
   - **Latest APK Download URL:** `latest_apk_url`
   - **APK SHA-256 Checksum:** `latest_apk_sha256`
   - **Release Notes:** `release_notes`
   - **Audit Reason:** Short reason describing the release (required by `admin_update_release_config` RPC)
3. Submit the form and confirm the success banner (`Release config updated:`) appears without validation errors. (Submitting `versionCode = 1` while changing the seeded placeholder URL or SHA-256 is intentionally rejected by both client validation and `admin_update_release_config`.)

## 6. Verify Live `/api/app-version`

Run `--verify-live` against your deployed web base URL to assert HTTP `200` and an exact match on `latest_apk_version_code`, `latest_apk_version_name`, `latest_apk_url`, and `latest_apk_sha256`:

```bash
node scripts/release/package-github-release.mjs \
  --verify-live \
  --base-url https://<your-production-domain> \
  --metadata dist/release/release-metadata.json
```

> **Cache note:** `GET /api/app-version` sets `Cache-Control: public, max-age=300`. If an older release payload was recently fetched through a CDN/edge cache, wait up to 5 minutes (or bypass/revalidate edge cache) before re-running `--verify-live`.

## 7. Verify Android `UpdateBanner` Browser Download Handoff

Validate the end-to-end client update loop on an Android device or emulator:

1. **Confirm no update prompt on current version:**
   - Install the published `v1.0.0` APK (matching the registered `latest_apk_version_code`, e.g. `versionCode = 2`) on the Android device.
   - Launch the app; `checkForApkUpdate()` queries `GET <apiBaseUrl>/api/app-version` and sees `versionCode (2) === currentVersionCode (2)` -> `available: false` -> `UpdateBanner` does not render.
2. **Confirm update prompt & browser handoff from an older build:**
   - Install a test build whose `currentVersionCode` is strictly lower than the published `latest_apk_version_code` (for example, `versionCode = 1` when `/api/app-version` serves `latest_apk_version_code = 2`).
   - Launch the app and verify `UpdateBanner` renders at the top of the screen with:
     - Title: `Update available: v<versionName>`
     - Release notes text (when non-empty)
     - Primary button: **Download Update in Browser**
     - Secondary button: **Dismiss**
   - Tap **Download Update in Browser**:
     - Confirm `openApkDownloadInBrowser()` re-validates `downloadUrl` with `validatePinnedApkUrl()` and opens the Android system browser (via `Linking.openURL`) directly to the `https://github.com/akkolluru/Building-Management/releases/download/v.../....apk` asset.
     - Confirm the app itself never triggers an in-app package installer or `REQUEST_INSTALL_PACKAGES` permission prompt; the Android system browser handles downloading the `.apk` and user-confirmed installation.
   - Tap **Dismiss** on a second launch and verify the banner hides cleanly for the session without blocking app usage.
