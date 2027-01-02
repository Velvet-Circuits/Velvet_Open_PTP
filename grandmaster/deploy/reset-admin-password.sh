#!/usr/bin/env bash
set -euo pipefail
if [[ "$EUID" -ne 0 || $# -ne 0 ]]; then echo "Usage: sudo bash $0" >&2; exit 1; fi
if [[ ! -f /opt/velvet-open-ptp/grandmaster/admin-auth.mjs ]] || ! systemctl is-enabled --quiet velvet-open-ptp-admin.socket; then
  echo 'Install the password-enabled release and enable management first.' >&2; exit 1
fi
echo 'Resetting administration only. Do not run during a configuration transaction.'
systemctl stop velvet-open-ptp-admin.socket velvet-open-ptp-admin.service
rm -f -- /var/lib/velvet-open-ptp-admin/admin-password.json /etc/velvet-open-ptp/admin-token
systemctl start velvet-open-ptp-admin.socket
echo 'Password and all administrator sessions reset. Reload the local Web UI to set a new password.'
echo 'PTP and Chrony services have not been restarted or reconfigured.'
