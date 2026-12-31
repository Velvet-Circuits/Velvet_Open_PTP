#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
source ./runtime.sh
if (( EUID == 0 )); then echo 'Run the dashboard as a normal user, not root.' >&2; exit 1; fi
export PATH="$PATH:/usr/sbin:/sbin"
node="$(velvet_find_node)" || { echo 'No supported Node.js runtime. Run bash install.sh first.' >&2; exit 1; }
case "${1:-}" in
  --test) [[ $# == 1 ]] || exit 2; exec "$node" --test ;;
  '') [[ $# == 0 ]] || exit 2; exec "$node" server.mjs ;;
  *) echo 'Usage: bash run.sh [--test]' >&2; exit 2 ;;
esac
