#!/usr/bin/env bash
set -euo pipefail
if [[ "$EUID" -ne 0 ]]; then echo "Run via sudo bash $0" >&2; exit 1; fi
if [[ $# -ne 0 ]]; then echo "Usage: sudo bash $0" >&2; exit 1; fi
if [[ ! -f /opt/velvet-open-ptp/grandmaster/status-collector.mjs ]]; then echo "Install/update Velvet Open PTP first." >&2; exit 1; fi
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# Only these monitoring units are installed or started. Do not restart clocks.
install -m 0644 "$root"/velvet-open-ptp-status.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now velvet-open-ptp-status.timer
systemctl start velvet-open-ptp-status.service
if ! runuser -u nobody -- test -r /run/velvet-open-ptp-status/latest.json; then
  echo "Status snapshot is not readable. Inspect velvet-open-ptp-status.service." >&2; exit 1
fi
echo "Status collector enabled; web dashboard remains unprivileged."
echo "PTP and Chrony have not been restarted or reconfigured."
