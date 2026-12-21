#!/usr/bin/env bash
set -euo pipefail

# MOB-14: Reproducible local Android release APK build and automated security audit.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MOBILE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ARTIFACT_DIR="${MOBILE_DIR}/release-artifacts"
ARTIFACT_PATH="${ARTIFACT_DIR}/apartment-ledger-v1.0.0.apk"

REQUIRED_VARS=(
  "EXPO_PUBLIC_SUPABASE_URL"
  "EXPO_PUBLIC_SUPABASE_ANON_KEY"
  "EXPO_PUBLIC_API_BASE_URL"
  "EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID"
  "ANDROID_KEYSTORE_PATH"
  "ANDROID_KEYSTORE_PASSWORD"
  "ANDROID_KEY_ALIAS"
  "ANDROID_KEY_PASSWORD"
)

missing_vars=()
for var_name in "${REQUIRED_VARS[@]}"; do
  if [[ -z "${!var_name:-}" ]]; then
    missing_vars+=("${var_name}")
  fi
done

if (( ${#missing_vars[@]} > 0 )); then
  echo "ERROR: Missing required environment variables:" >&2
  for var_name in "${missing_vars[@]}"; do
    echo "  - ${var_name}" >&2
  done
  exit 1
fi

if [[ ! -f "${ANDROID_KEYSTORE_PATH}" || ! -r "${ANDROID_KEYSTORE_PATH}" ]]; then
  echo "ERROR: ANDROID_KEYSTORE_PATH does not exist or is not readable: ${ANDROID_KEYSTORE_PATH}" >&2
  exit 1
fi

trim_whitespace() {
  local value="$1"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  printf '%s' "${value}"
}

# Security guard: abort if SUPABASE_SERVICE_ROLE_KEY is set and matches or is contained in any EXPO_PUBLIC_* variable
TRIMMED_SERVICE_ROLE_KEY="$(trim_whitespace "${SUPABASE_SERVICE_ROLE_KEY:-}")"
if [[ -n "${TRIMMED_SERVICE_ROLE_KEY}" ]]; then
  while IFS= read -r env_var; do
    trimmed_public_val="$(trim_whitespace "${!env_var:-}")"
    if [[ -n "${trimmed_public_val}" && "${trimmed_public_val}" == *"${TRIMMED_SERVICE_ROLE_KEY}"* ]]; then
      echo "ERROR: Security violation — ${env_var} contains SUPABASE_SERVICE_ROLE_KEY. Aborting build." >&2
      exit 1
    fi
  done < <(compgen -e | grep '^EXPO_PUBLIC_' || true)
fi

cd "${MOBILE_DIR}"

echo "=== [1/4] Running clean Expo Android prebuild ==="
npx expo prebuild --platform android --clean

echo "=== [2/4] Building signed release APK via Gradle ==="
(
  cd "${MOBILE_DIR}/android"
  ./gradlew assembleRelease
)

BUILT_APK="${MOBILE_DIR}/android/app/build/outputs/apk/release/app-release.apk"
if [[ ! -f "${BUILT_APK}" ]]; then
  echo "ERROR: Expected release APK not found at ${BUILT_APK}" >&2
  exit 1
fi

echo "=== [3/4] Copying release artifact & computing SHA-256 ==="
mkdir -p "${ARTIFACT_DIR}"
cp "${BUILT_APK}" "${ARTIFACT_PATH}"

if command -v shasum >/dev/null 2>&1; then
  shasum -a 256 "${ARTIFACT_PATH}"
elif command -v sha256sum >/dev/null 2>&1; then
  sha256sum "${ARTIFACT_PATH}"
else
  echo "WARNING: Neither shasum nor sha256sum found on PATH." >&2
fi

echo "=== [4/4] Auditing release APK ==="
node "${SCRIPT_DIR}/audit-apk.mjs" "${ARTIFACT_PATH}"

echo "Release APK verified and ready at: ${ARTIFACT_PATH}"
