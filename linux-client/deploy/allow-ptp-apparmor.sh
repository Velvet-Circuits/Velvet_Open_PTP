#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# The policy planner is Python so its exact logic can be fixture-tested.
set -euo pipefail
if [[ $EUID -ne 0 || $# -ne 0 ]]; then
  echo 'Run via sudo bash deploy/allow-ptp-apparmor.sh.' >&2
  exit 1
fi
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
exec /usr/bin/python3 -I "$root/apparmor_policy.py"
