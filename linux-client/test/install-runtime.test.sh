#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
source ./runtime.sh
for version in v22.1.0 v24.24.0 26.0.0; do velvet_supported_version "$version"; done
for version in v18.19.1 v20.20.0 v23.1.0 v24-invalid ''; do
  if velvet_supported_version "$version"; then echo "Unexpected acceptance: $version" >&2; exit 1; fi
done
manifest="$(mktemp)"
trap 'rm -f -- "$manifest"' EXIT
digest="$(printf 'a%.0s' {1..64})"
printf '%s  node-v24.24.0-linux-x64.tar.xz\n%s  node-v24.24.0-linux-arm64.tar.xz\n' "$digest" "$digest" > "$manifest"
[[ "$(velvet_select_archive x64 "$manifest")" == "$digest node-v24.24.0-linux-x64.tar.xz" ]]
[[ "$(velvet_select_archive arm64 "$manifest")" == "$digest node-v24.24.0-linux-arm64.tar.xz" ]]
if velvet_select_archive riscv64 "$manifest"; then exit 1; fi
printf '%s  node-v24.24.0-linux-x64.tar.xz\n' "$digest" >> "$manifest"
if velvet_select_archive x64 "$manifest"; then exit 1; fi
echo 'Installer runtime selection tests passed.'
