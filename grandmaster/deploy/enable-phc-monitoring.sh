#!/usr/bin/env bash
set -euo pipefail
if [[ "$EUID" -ne 0 ]]; then echo "Run via sudo bash $0" >&2; exit 1; fi
if [[ $# -ne 0 ]]; then echo "Usage: sudo bash $0" >&2; exit 1; fi
if [[ ! -f /opt/velvet-open-ptp/grandmaster/phc-collector.mjs ]]; then echo "Install/update Velvet Open PTP first." >&2; exit 1; fi
if ! getent group systemd-journal >/dev/null; then echo "The systemd-journal group is not available." >&2; exit 1; fi
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# A dedicated static account avoids systemd 258+ moving preserved runtime directories
# into /run/private, where the dashboard cannot read the sanitized snapshot.
account=velvet-ptp-phc
if ! getent passwd "$account" >/dev/null; then
  useradd --system --user-group --no-create-home --shell /usr/sbin/nologin --comment "Velvet Open PTP PHC collector" "$account"
fi
if [[ "$(id -u "$account")" -eq 0 ]] || [[ "$(id -gn "$account")" != "$account" ]] || [[ "$(getent passwd "$account" | cut -d: -f7)" != /usr/sbin/nologin ]]; then
  echo "Existing collector account has unexpected properties; inspect it before proceeding." >&2; exit 1
fi
# Pause only our optional collector; leave LinuxPTP and Chrony untouched.
if systemctl cat velvet-open-ptp-phc.timer >/dev/null 2>&1; then systemctl stop velvet-open-ptp-phc.timer; fi
if systemctl cat velvet-open-ptp-phc.service >/dev/null 2>&1; then
  systemctl stop velvet-open-ptp-phc.service
  # Migrate the private runtime directory created by the 0.1.2 dynamic user.
  if [[ -L /run/velvet-open-ptp-phc ]]; then
    target="$(readlink /run/velvet-open-ptp-phc)"
    if [[ "$target" != /run/private/velvet-open-ptp-phc && "$target" != private/velvet-open-ptp-phc ]]; then
      echo "Unexpected runtime directory link: $target. No migration performed." >&2; exit 1
    fi
    systemctl clean --what=runtime velvet-open-ptp-phc.service
    if [[ -L /run/velvet-open-ptp-phc ]]; then unlink /run/velvet-open-ptp-phc; fi
  fi
fi
install -m 0644 "$root"/velvet-open-ptp-phc.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now velvet-open-ptp-phc.timer
systemctl start velvet-open-ptp-phc.service
if ! runuser -u nobody -- test -r /run/velvet-open-ptp-phc/latest.json; then
  echo "Snapshot is not readable by an unprivileged user. Inspect: namei -l /run/velvet-open-ptp-phc/latest.json" >&2; exit 1
fi
echo "Isolated PHC monitoring enabled. Only its collector has journal access; the web UI reads filtered measurement data."
echo "PTP and Chrony have not been restarted or reconfigured."
