#!/usr/bin/env bash
set -euo pipefail
if [[ "$EUID" -ne 0 ]]; then echo "Run via sudo bash $0" >&2; exit 1; fi
if [[ $# -ne 0 ]]; then echo "Usage: sudo bash $0" >&2; exit 1; fi
if [[ ! -f /opt/velvet-open-ptp/grandmaster/phc-collector.mjs ]]; then echo "Install/update Velvet Open PTP first." >&2; exit 1; fi
if ! getent group systemd-journal >/dev/null; then echo "The systemd-journal group is not available." >&2; exit 1; fi
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
install -m 0644 "$root"/velvet-open-ptp-phc.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now velvet-open-ptp-phc.timer
systemctl start velvet-open-ptp-phc.service
echo "Isolated PHC monitoring enabled. Only its collector has journal access; the web UI reads filtered measurement data."
echo "PTP and Chrony have not been restarted or reconfigured."
