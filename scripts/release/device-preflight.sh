#!/usr/bin/env bash
set -euo pipefail

DEFAULT_PACKAGE="com.apartment.maintenanceledger"
PACKAGE_NAME="${DEFAULT_PACKAGE}"
APK_PATH=""

usage() {
  cat <<'EOF'
Usage: device-preflight.sh [--apk <path>] [--package <package-name>]

Non-destructive Phase 4 Android physical-device preflight helper for
Apartment Ledger (REL-03).

Options:
  --apk <path>          Optional path to signed APK to install via `adb install -r`.
  --package <name>      Android applicationId to inspect
                        (default: com.apartment.maintenanceledger).
  -h, --help            Show this help message and exit.
EOF
}

die() {
  printf '[ERROR] %s\n' "$*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --apk)
      [[ $# -ge 2 ]] || die "--apk requires a file path argument."
      APK_PATH="$2"
      shift 2
      ;;
    --package)
      [[ $# -ge 2 ]] || die "--package requires an applicationId argument."
      PACKAGE_NAME="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown argument: $1 (use --help for usage)"
      ;;
  esac
done

PACKAGE_NAME_RE='^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$'
if [[ ! "${PACKAGE_NAME}" =~ ${PACKAGE_NAME_RE} ]]; then
  die "Invalid --package name '${PACKAGE_NAME}': must match ${PACKAGE_NAME_RE}"
fi

resolve_adb() {
  if command -v adb >/dev/null 2>&1; then
    command -v adb
    return 0
  fi

  local candidates=()
  if [[ -n "${ANDROID_HOME:-}" ]]; then
    candidates+=("${ANDROID_HOME}/platform-tools/adb")
  fi
  if [[ -n "${ANDROID_SDK_ROOT:-}" ]]; then
    candidates+=("${ANDROID_SDK_ROOT}/platform-tools/adb")
  fi
  candidates+=("${HOME}/Library/Android/sdk/platform-tools/adb")

  local candidate
  for candidate in "${candidates[@]}"; do
    if [[ -x "${candidate}" ]]; then
      printf '%s\n' "${candidate}"
      return 0
    fi
  done

  return 1
}

ADB_BIN="$(resolve_adb || true)"
[[ -n "${ADB_BIN}" ]] || die "Could not find adb in PATH, \$ANDROID_HOME/platform-tools/adb, \$ANDROID_SDK_ROOT/platform-tools/adb, or \$HOME/Library/Android/sdk/platform-tools/adb."

printf 'Using adb: %s\n' "${ADB_BIN}"

CONNECTED_SERIALS=()
while IFS= read -r serial; do
  [[ -n "${serial}" ]] && CONNECTED_SERIALS+=("${serial}")
done < <("${ADB_BIN}" devices | awk 'NR > 1 && $2 == "device" { print $1 }')

if [[ ${#CONNECTED_SERIALS[@]} -eq 0 ]]; then
  printf '\n[ERROR] No authorized Android device in "device" state found.\n' >&2
  "${ADB_BIN}" devices -l >&2 || true
  exit 1
fi

if [[ ${#CONNECTED_SERIALS[@]} -gt 1 ]]; then
  die "Multiple Android devices connected (${CONNECTED_SERIALS[*]}). Disconnect extra devices or specify ANDROID_SERIAL."
fi

DEVICE_SERIAL="${CONNECTED_SERIALS[0]}"
adb_dev() {
  "${ADB_BIN}" -s "${DEVICE_SERIAL}" "$@"
}

if [[ -n "${APK_PATH}" ]]; then
  [[ -f "${APK_PATH}" ]] || die "APK file not found: ${APK_PATH}"
  printf '\nInstalling APK: %s\n' "${APK_PATH}"
  adb_dev install -r "${APK_PATH}"
fi

MODEL="$(adb_dev shell getprop ro.product.model | tr -d '\r')"
MANUFACTURER="$(adb_dev shell getprop ro.product.manufacturer | tr -d '\r')"
ANDROID_VERSION="$(adb_dev shell getprop ro.build.version.release | tr -d '\r')"
API_LEVEL="$(adb_dev shell getprop ro.build.version.sdk | tr -d '\r')"
MEM_TOTAL_KB="$(adb_dev shell grep -m1 '^MemTotal:' /proc/meminfo | awk '{print $2}' | tr -d '\r')"

if [[ -n "${MEM_TOTAL_KB}" && "${MEM_TOTAL_KB}" =~ ^[0-9]+$ ]]; then
  MEM_TOTAL_MIB=$(( MEM_TOTAL_KB / 1024 ))
  MEM_TOTAL_GIB="$(awk -v kb="${MEM_TOTAL_KB}" 'BEGIN { printf "%.2f", kb / 1048576 }')"
  RAM_DISPLAY="${MEM_TOTAL_MIB} MiB (${MEM_TOTAL_GIB} GiB, ${MEM_TOTAL_KB} kB)"
else
  RAM_DISPLAY="unknown"
fi

printf '\n=== Connected Android Device ===\n'
printf 'Serial          : %s\n' "${DEVICE_SERIAL}"
printf 'Device Model    : %s %s\n' "${MANUFACTURER}" "${MODEL}"
printf 'Android Version : %s (API %s)\n' "${ANDROID_VERSION}" "${API_LEVEL}"
printf 'Total RAM       : %s\n' "${RAM_DISPLAY}"
printf 'Target Package  : %s\n' "${PACKAGE_NAME}"

printf '\n=== Security & Manifest Verification ===\n'
PKG_PATH="$(adb_dev shell pm path "${PACKAGE_NAME}" | tr -d '\r' || true)"

if [[ -z "${PKG_PATH}" ]]; then
  printf '[INFO] Package "%s" is not currently installed on this device.\n' "${PACKAGE_NAME}"
  printf '       Re-run with --apk <path-to-signed-apk> to install and verify security flags.\n'
else
  DUMPSYS_OUTPUT="$(adb_dev shell dumpsys package "${PACKAGE_NAME}" | tr -d '\r')"
  VERSION_NAME="$(printf '%s\n' "${DUMPSYS_OUTPUT}" | awk -F= '/versionName=/{print $2; exit}')"
  VERSION_CODE="$(printf '%s\n' "${DUMPSYS_OUTPUT}" | awk '/versionCode=/{for (i=1;i<=NF;i++) if ($i ~ /^versionCode=/) {sub(/^versionCode=/,"",$i); print $i; exit}}')"

  printf 'Installed Path  : %s\n' "${PKG_PATH}"
  printf 'Installed Ver   : %s (versionCode=%s)\n' "${VERSION_NAME:-unknown}" "${VERSION_CODE:-unknown}"

  SECURITY_FAILED=0

  if printf '%s\n' "${DUMPSYS_OUTPUT}" | grep -Eq '\b(FLAG_)?ALLOW_BACKUP\b'; then
    printf '[FAIL] ALLOW_BACKUP is enabled in package flags (android:allowBackup must be false).\n' >&2
    SECURITY_FAILED=1
  else
    printf '[PASS] ALLOW_BACKUP is NOT enabled.\n'
  fi

  if printf '%s\n' "${DUMPSYS_OUTPUT}" | grep -Fq 'android.permission.REQUEST_INSTALL_PACKAGES'; then
    printf '[FAIL] android.permission.REQUEST_INSTALL_PACKAGES is requested or granted.\n' >&2
    SECURITY_FAILED=1
  else
    printf '[PASS] android.permission.REQUEST_INSTALL_PACKAGES is NOT requested/granted.\n'
  fi

  if [[ "${SECURITY_FAILED}" -ne 0 ]]; then
    die "One or more Android security manifest checks failed for ${PACKAGE_NAME}."
  fi
fi

printf '\n=== Logcat Command for 5-Photo OOM Stress Test (Scenario 6) ===\n'
printf 'Run in a separate terminal before starting Scenario 6:\n'
printf '  %s -s %s logcat -c && %s -s %s logcat -v time ReactNative:V ReactNativeJS:V AndroidRuntime:E libc:F DEBUG:F "*:S" | grep -iE "OutOfMemoryError|FATAL|ReactNative|receipt|ImagePicker|ImageManipulator"\n' \
  "${ADB_BIN}" "${DEVICE_SERIAL}" "${ADB_BIN}" "${DEVICE_SERIAL}"
