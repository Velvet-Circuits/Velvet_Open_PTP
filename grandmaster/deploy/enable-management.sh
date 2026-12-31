#!/usr/bin/env bash
set -euo pipefail
if [[ "$EUID" -ne 0 ]]; then echo "Run via sudo bash $0" >&2; exit 1; fi
if [[ $# -ne 0 ]]; then echo "Usage: sudo bash $0" >&2; exit 1; fi
if [[ ! -f /opt/velvet-open-ptp/grandmaster/admin-broker.mjs ]]; then echo "Install/update Velvet Open PTP first." >&2; exit 1; fi
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
getent group velvet-ptp-admin >/dev/null || groupadd --system velvet-ptp-admin
token=/etc/velvet-open-ptp/admin-token
if [[ ! -e "$token" ]]; then
  (umask 077; /usr/bin/node -e 'const fs=require("node:fs");fs.writeFileSync(process.argv[1],require("node:crypto").randomBytes(32).toString("hex")+"\n",{flag:"wx",mode:0o600})' "$token")
fi
if [[ -L "$token" || "$(stat -c '%u:%g:%a' "$token")" != '0:0:600' ]] || ! grep -Eq '^[0-9a-f]{64}$' "$token"; then echo "Unexpected admin token file ownership, mode or format." >&2; exit 1; fi
install -m 0644 "$root"/velvet-open-ptp-admin.{socket,service} /etc/systemd/system/
install -d -m 0755 /etc/systemd/system/velvet-open-ptp.service.d
cat > /etc/systemd/system/velvet-open-ptp.service.d/management.conf <<'EOF'
[Service]
SupplementaryGroups=velvet-ptp-admin
Environment=VELVET_ADMIN_ENABLED=1
EOF
systemctl daemon-reload
if systemctl is-active --quiet velvet-open-ptp-admin.service; then systemctl stop velvet-open-ptp-admin.service; fi
systemctl enable --now velvet-open-ptp-admin.socket
systemctl restart velvet-open-ptp.service
echo 'Management enabled on the loopback-only administration listener (default port 8789).'
echo 'Retrieve the token locally: sudo cat /etc/velvet-open-ptp/admin-token'
echo 'Use SSH port forwarding from a remote computer; never paste the token into chat.'
echo 'No clock service has been restarted or reconfigured.'
