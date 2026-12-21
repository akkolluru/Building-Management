#!/usr/bin/env bash
set -euo pipefail

# MOB-14: Interactive permanent Android release keystore generator.
# Generates an RSA 4096 PKCS12 keystore outside the git repository,
# never logs passwords, and prints Release SHA-1 and SHA-256 fingerprints.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(git -C "${SCRIPT_DIR}" rev-parse --show-toplevel 2>/dev/null || (cd "${SCRIPT_DIR}/../../.." && pwd -P))"

DEFAULT_KEYSTORE_PATH="${HOME}/.android/keystores/apartment-ledger-release.jks"
DEFAULT_ALIAS="apartment-ledger-release"
DEFAULT_DNAME="CN=Apartment Ledger, OU=Mobile Engineering, O=Apartment Maintenance Ledger, L=Bengaluru, ST=KA, C=IN"

if ! command -v keytool >/dev/null 2>&1; then
  echo "ERROR: 'keytool' not found on PATH. Install JDK 17+ and retry." >&2
  exit 1
fi

cleanup_secrets() {
  unset KEYSTORE_PASS KEYSTORE_PASS_CONFIRM KEY_PASS KEY_PASS_CONFIRM
}
trap cleanup_secrets EXIT

resolve_abs_path() {
  local raw_path="$1"
  local expanded="${raw_path/#\~/${HOME}}"
  local dir_part base_part
  dir_part="$(dirname "${expanded}")"
  base_part="$(basename "${expanded}")"
  if [[ -d "${dir_part}" ]]; then
    echo "$(cd "${dir_part}" && pwd -P)/${base_part}"
  else
    # Walk up until an existing parent directory is found
    local prefix="${dir_part}"
    local suffix="${base_part}"
    while [[ ! -d "${prefix}" && "${prefix}" != "/" && "${prefix}" != "." ]]; do
      suffix="$(basename "${prefix}")/${suffix}"
      prefix="$(dirname "${prefix}")"
    done
    if [[ -d "${prefix}" ]]; then
      echo "$(cd "${prefix}" && pwd -P)/${suffix}"
    else
      echo "${expanded}"
    fi
  fi
}

echo "=== Apartment Ledger Permanent Android Release Keystore Setup ==="
echo "This keystore signs all v1.0.0+ releases. Store it OUTSIDE the git repo"
echo "and back it up offline immediately after generation."
echo ""

read -r -p "Keystore output path [${DEFAULT_KEYSTORE_PATH}]: " INPUT_PATH
KEYSTORE_PATH="${INPUT_PATH:-${DEFAULT_KEYSTORE_PATH}}"
EXPANDED_KEYSTORE_PATH="${KEYSTORE_PATH/#\~/${HOME}}"
ABS_KEYSTORE_PATH="$(resolve_abs_path "${KEYSTORE_PATH}")"
ABS_REPO_ROOT="$(cd "${REPO_ROOT}" && pwd -P)"

case "${ABS_KEYSTORE_PATH}" in
  "${ABS_REPO_ROOT}"|"${ABS_REPO_ROOT}/"*)
    echo "ERROR: Refusing to create keystore inside the git repository (${ABS_REPO_ROOT})." >&2
    echo "Choose an external path such as ${DEFAULT_KEYSTORE_PATH}." >&2
    exit 1
    ;;
esac

if [[ -L "${EXPANDED_KEYSTORE_PATH}" || -L "${ABS_KEYSTORE_PATH}" ]]; then
  echo "ERROR: Refusing to write keystore to a symlink path (${ABS_KEYSTORE_PATH})." >&2
  exit 1
fi

if [[ -e "${ABS_KEYSTORE_PATH}" ]]; then
  echo "ERROR: File already exists at ${ABS_KEYSTORE_PATH}." >&2
  echo "Refusing to overwrite an existing keystore. Move or specify a new path." >&2
  exit 1
fi

read -r -p "Key alias [${DEFAULT_ALIAS}]: " INPUT_ALIAS
KEY_ALIAS="${INPUT_ALIAS:-${DEFAULT_ALIAS}}"

read -r -p "Distinguished Name [${DEFAULT_DNAME}]: " INPUT_DNAME
DNAME="${INPUT_DNAME:-${DEFAULT_DNAME}}"

echo ""
echo "Summary:"
echo "  Keystore Path : ${ABS_KEYSTORE_PATH}"
echo "  Key Alias     : ${KEY_ALIAS}"
echo "  Algorithm     : RSA 4096-bit (PKCS12)"
echo "  Validity      : 10000 days (~27 years)"
echo ""
read -r -p "Proceed with keystore generation? [y/N]: " CONFIRM
if [[ ! "${CONFIRM}" =~ ^[Yy]$ ]]; then
  echo "Aborted."
  exit 1
fi

echo ""
read -r -s -p "Enter keystore password (min 12 chars recommended): " KEYSTORE_PASS
echo ""
read -r -s -p "Confirm keystore password: " KEYSTORE_PASS_CONFIRM
echo ""

if [[ -z "${KEYSTORE_PASS}" ]]; then
  echo "ERROR: Keystore password cannot be empty." >&2
  exit 1
fi

if [[ "${KEYSTORE_PASS}" != "${KEYSTORE_PASS_CONFIRM}" ]]; then
  echo "ERROR: Keystore passwords do not match." >&2
  exit 1
fi

read -r -s -p "Enter key password (press Enter to reuse keystore password): " KEY_PASS
echo ""
if [[ -z "${KEY_PASS}" ]]; then
  KEY_PASS="${KEYSTORE_PASS}"
else
  read -r -s -p "Confirm key password: " KEY_PASS_CONFIRM
  echo ""
  if [[ "${KEY_PASS}" != "${KEY_PASS_CONFIRM}" ]]; then
    echo "ERROR: Key passwords do not match." >&2
    exit 1
  fi
fi

KEYSTORE_DIR="$(dirname "${ABS_KEYSTORE_PATH}")"
if [[ ! -d "${KEYSTORE_DIR}" ]]; then
  mkdir -p "${KEYSTORE_DIR}"
  chmod 700 "${KEYSTORE_DIR}"
fi

export KEYSTORE_PASS KEY_PASS

keytool -genkeypair \
  -v \
  -storetype PKCS12 \
  -keystore "${ABS_KEYSTORE_PATH}" \
  -alias "${KEY_ALIAS}" \
  -keyalg RSA \
  -keysize 4096 \
  -validity 10000 \
  -dname "${DNAME}" \
  -storepass:env KEYSTORE_PASS \
  -keypass:env KEY_PASS \
  >/dev/null

chmod 600 "${ABS_KEYSTORE_PATH}"

echo ""
echo "Keystore generated successfully at: ${ABS_KEYSTORE_PATH}"
echo "Permissions set to 600 (owner read/write only)."
echo ""
echo "=== Release Certificate Fingerprints (for Google Cloud OAuth & Play App Signing) ==="
keytool -list -v \
  -keystore "${ABS_KEYSTORE_PATH}" \
  -alias "${KEY_ALIAS}" \
  -storepass:env KEYSTORE_PASS \
  | grep -E '^\s*(SHA1|SHA256):'

echo ""
echo "Next steps:"
echo "  1. Record the SHA-1 and SHA-256 fingerprints in Google Cloud Console (Android OAuth client)."
echo "  2. Back up ${ABS_KEYSTORE_PATH} using the encrypted offline backup procedure in"
echo "     docs/release/MOB-14-keystore-and-apk-runbook.md."
