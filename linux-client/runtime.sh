#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Shared runtime selection for install.sh and run.sh.
velvet_runtime_root() {
  printf '%s/velvet-open-ptp/linux-client/node24\n' "${XDG_DATA_HOME:-$HOME/.local/share}"
}
velvet_supported_version() {
  local major
  [[ "$1" =~ ^v?([0-9]+)\.[0-9]+\.[0-9]+$ ]] || return 1
  major="${BASH_REMATCH[1]}"
  # Prefer supported even-numbered Node releases (22 or later).
  (( 10#$major >= 22 && 10#$major % 2 == 0 ))
}
velvet_find_node() {
  local node version
  for node in "$(velvet_runtime_root)/bin/node" "$(command -v node || true)"; do
    [[ -n "$node" && -x "$node" ]] || continue
    version="$("$node" --version 2>/dev/null)" || continue
    if velvet_supported_version "$version"; then printf '%s\n' "$node"; return 0; fi
  done
  return 1
}
# Extract exactly one matching, strictly validated checksum/archive pair.
velvet_select_archive() {
  local arch="$1" manifest="$2"
  [[ "$arch" == x64 || "$arch" == arm64 ]] || return 1
  LC_ALL=C awk -v arch="$arch" '
    $2 ~ ("^node-v24\\.[0-9]+\\.[0-9]+-linux-" arch "\\.tar\\.xz$") &&
    length($1)==64 && $1 ~ /^[0-9a-f]+$/ && NF==2 { line=$1 " " $2; matches++ }
    END {if(matches==1) print line; else exit 1}' "$manifest"
}
