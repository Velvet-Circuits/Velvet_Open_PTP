#!/usr/bin/env bash
set -euo pipefail
if [[ "$EUID" -ne 0 ]]; then echo "Run via sudo bash $0" >&2; exit 1; fi
if [[ $# -ne 0 ]]; then echo "Usage: sudo bash $0" >&2; exit 1; fi
if [[ ! -f /opt/velvet-open-ptp/grandmaster/admin-broker.mjs || ! -f /opt/velvet-open-ptp/grandmaster/admin-auth.mjs ]]; then echo "Install/update Velvet Open PTP first." >&2; exit 1; fi
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
getent group velvet-ptp-admin >/dev/null || groupadd --system velvet-ptp-admin
install -m 0644 "$root"/velvet-open-ptp-admin.{socket,service} /etc/systemd/system/
install -d -m 0755 /etc/systemd/system/velvet-open-ptp.service.d
cat > /etc/systemd/system/velvet-open-ptp.service.d/management.conf <<'EOF'
[Service]
SupplementaryGroups=velvet-ptp-admin
Environment=VELVET_ADMIN_ENABLED=1
EOF
systemctl daemon-reload
systemctl stop velvet-open-ptp-admin.socket velvet-open-ptp-admin.service
systemctl enable --now velvet-open-ptp-admin.socket
systemctl restart velvet-open-ptp.service
echo 'Management enabled on the loopback-only administration listener (default port 8789).'
rm -f -- /etc/velvet-open-ptp/admin-token
echo 'Open the local Web UI Configuration section to set or enter the administrator password.'
echo 'Use SSH port forwarding from a remote computer; never paste the password into chat.'
echo 'No clock service has been restarted or reconfigured.'
