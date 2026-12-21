# MOB-14: Permanent Android Keystore Custody & Release APK Runbook

This runbook governs the permanent Android release signing key, offline encrypted backup, Google Cloud OAuth fingerprint registration, reproducible local release APK build, and automated APK security audit for **Apartment Ledger v1.0.0+** (`com.apartment.maintenanceledger`).

---

## 1. Keystore Custody Policy

- **Permanent Identity:** The release keystore signs v1.0.0 and every future Android release. Losing the keystore breaks in-place upgrades for all installed devices; leaking it compromises the application identity.
- **Never Commit to Git:** Keystore files (`*.jks`, `*.keystore`) and release APKs (`apps/mobile/release-artifacts/`) are gitignored and must **never** be placed inside the repository directory.
- **Default External Path:** `$HOME/.android/keystores/apartment-ledger-release.jks` with `chmod 600` file permissions and `chmod 700` directory permissions.
- **No Hardcoded Secrets:** `apps/mobile/plugins/withReleaseSigningAndProguard.cjs` reads signing credentials exclusively from environment variables (`ANDROID_KEYSTORE_PATH`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`) at Gradle build time.

---

## 2. Generate the Permanent Release Keystore

### Prerequisites

- JDK 17+ (`keytool` available on `PATH`).

### Command

```bash
pnpm --filter @repo/mobile keystore:init
```

The interactive script (`apps/mobile/scripts/generate-keystore.sh`) will:

1. Prompt for an external keystore path (default `$HOME/.android/keystores/apartment-ledger-release.jks`) and **refuse** any path inside the git repository.
2. Generate an **RSA 4096-bit PKCS12** keystore valid for 10,000 days (~27 years) without ever printing or logging passwords.
3. Enforce `chmod 600` on the keystore file.
4. Print the **Release SHA-1** and **Release SHA-256** certificate fingerprints.

---

## 3. Encrypted Offline Backup Procedure (Mandatory Immediately After Generation)

Perform all three backup steps immediately after generating the keystore:

### Step A: Create an AES-256 Encrypted Archive with OpenSSL

```bash
openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt \
  -in "$HOME/.android/keystores/apartment-ledger-release.jks" \
  -out "$HOME/apartment-ledger-release.jks.enc"
```

Verify the backup can be decrypted and inspected before deleting any temporary copy:

```bash
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 \
  -in "$HOME/apartment-ledger-release.jks.enc" \
  -out /tmp/verify-keystore.jks

keytool -list -v -keystore /tmp/verify-keystore.jks | grep -E '^\s*(SHA1|SHA256):'
rm -P /tmp/verify-keystore.jks 2>/dev/null || rm -f /tmp/verify-keystore.jks
```

### Step B: Store Credentials in Team Password Manager

Record the following in a dedicated vault entry (e.g., 1Password / Bitwarden):

- Keystore alias (`ANDROID_KEY_ALIAS`)
- Keystore password (`ANDROID_KEYSTORE_PASSWORD`)
- Key password (`ANDROID_KEY_PASSWORD`)
- OpenSSL backup encryption passphrase
- Release SHA-1 and SHA-256 fingerprints
- Encrypted attachment: `apartment-ledger-release.jks.enc`

### Step C: Offline Encrypted USB Copy

1. Copy `apartment-ledger-release.jks.enc` (and **never** the plaintext `.jks` file) onto an encrypted offline USB drive stored in a physically secure location.
2. Delete the staging file `$HOME/apartment-ledger-release.jks.enc` from the local machine once both password manager and offline USB backups are verified.

---

## 4. Register Release SHA-1 / SHA-256 in Google Cloud OAuth

Google Sign-In (`@react-native-google-signin/google-signin`) requires the release signing certificate fingerprint to be registered in Google Cloud Console:

1. If you need to re-extract fingerprints later:
   ```bash
   keytool -list -v \
     -keystore "$ANDROID_KEYSTORE_PATH" \
     -alias "$ANDROID_KEY_ALIAS" \
     | grep -E '^\s*(SHA1|SHA256):'
   ```
2. Open **Google Cloud Console -> APIs & Services -> Credentials**.
3. Create (or update) the **Android OAuth 2.0 Client ID**:
   - **Package name:** `com.apartment.maintenanceledger`
   - **SHA-1 certificate fingerprint:** Paste the Release SHA-1 from step 1.
4. Keep the Web OAuth Client ID configured in `EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID` (used by Supabase Auth ID token verification).

---

## 5. Reproducible Local Release APK Build

### Prerequisites

- Android SDK installed with `ANDROID_HOME` (or macOS default `$HOME/Library/Android/sdk`) and Build Tools (`aapt2`, `apksigner`).
- JDK 17+ (`JAVA_HOME` configured).
- Node.js 20+ and `pnpm`.

### Export Required Environment Variables

Use a temporary shell session (never commit `.env` files containing signing credentials):

```bash
export EXPO_PUBLIC_SUPABASE_URL="https://<project-ref>.supabase.co"
export EXPO_PUBLIC_SUPABASE_ANON_KEY="<supabase-anon-key>"
export EXPO_PUBLIC_API_BASE_URL="https://<your-api-domain>"
export EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID="<google-web-client-id>.apps.googleusercontent.com"

export ANDROID_KEYSTORE_PATH="$HOME/.android/keystores/apartment-ledger-release.jks"
export ANDROID_KEY_ALIAS="apartment-ledger-release"
read -r -s -p "ANDROID_KEYSTORE_PASSWORD: " ANDROID_KEYSTORE_PASSWORD && echo
export ANDROID_KEYSTORE_PASSWORD
read -r -s -p "ANDROID_KEY_PASSWORD: " ANDROID_KEY_PASSWORD && echo
export ANDROID_KEY_PASSWORD
```

### Build & Audit

```bash
pnpm --filter @repo/mobile build:release-apk
```

The build script (`apps/mobile/scripts/build-release-apk.sh`) automatically:

1. Validates all 8 required environment variables and checks that `ANDROID_KEYSTORE_PATH` is readable.
2. Aborts immediately if `SUPABASE_SERVICE_ROLE_KEY` is present in the environment and matches any `EXPO_PUBLIC_*` variable.
3. Runs `expo prebuild --platform android --clean` (applying `withAndroidSecurityFlags` and `withReleaseSigningAndProguard`).
4. Runs `./gradlew assembleRelease` with `minifyEnabled true`, `shrinkResources true`, and ProGuard keep rules.
5. Copies the signed APK to `apps/mobile/release-artifacts/apartment-ledger-v1.0.0.apk` and prints its SHA-256 checksum.
6. Runs the automated APK security audit (`scripts/audit-apk.mjs`).

---

## 6. Standalone Automated APK Security Audit

You can audit any built APK independently at any time:

```bash
pnpm --filter @repo/mobile audit:apk apps/mobile/release-artifacts/apartment-ledger-v1.0.0.apk
```

### Checks Enforced by `scripts/audit-apk.mjs`

| Check                          | Pass Condition                                                                                                                     |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `android:allowBackup`          | Explicitly `false` (`false` or `0x0` in `aapt2 dump xmltree`)                                                                      |
| `android:usesCleartextTraffic` | Explicitly `false` (`false` or `0x0` in `aapt2 dump xmltree`)                                                                      |
| Blocked Permissions            | Zero `android.permission.REQUEST_INSTALL_PACKAGES` declarations                                                                    |
| Secret Hygiene                 | Zero `SUPABASE_SERVICE_ROLE_KEY` literals and zero `service_role` JWT payload markers across APK assets, JS bundles, and resources |
| Signature Verification         | `apksigner verify` passes (when `apksigner` is installed in `PATH` or Android SDK `build-tools`)                                   |

The script prints a structured JSON report and exits `0` on **PASS** or `1` on **FAIL**.
