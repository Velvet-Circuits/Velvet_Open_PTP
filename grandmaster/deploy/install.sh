#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then echo "Run via sudo bash $0" >&2; exit 1; fi
if [[ "${1:-}" == "--help" ]]; then echo "Usage: sudo bash $0 [--listen MANAGEMENT_IP]"; exit 0; fi
host=127.0.0.1
if [[ "${1:-}" == "--listen" ]]; then
  if [[ $# -ne 2 || ! "$2" =~ ^[0-9A-Fa-f:.]+$ ]]; then echo "Supply an IPv4/IPv6 listen address." >&2; exit 1; fi
  host="$2"
elif [[ $# -ne 0 ]]; then echo "Unknown arguments. Use --help." >&2; exit 1; fi
if [[ ! -x /usr/bin/node ]]; then echo "Install Node.js 20+ (sudo apt install nodejs) first." >&2; exit 1; fi
if ! /usr/bin/node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)'; then echo "Node.js 20+ required." >&2; exit 1; fi
for tool in pmc chronyc ethtool systemctl; do command -v "$tool" >/dev/null || echo "WARNING: $tool not found; corresponding measurements may be unavailable." >&2; done
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
target=/opt/velvet-open-ptp/grandmaster
install -d -m 0755 "$target" "$target/public" /etc/velvet-open-ptp
install -m 0644 "$root"/{server.mjs,monitor.mjs,phc-collector.mjs,status-collector.mjs,admin-model.mjs,admin-manager.mjs,admin-broker.mjs,admin-auth.mjs,managed-model.mjs,managed-engine.mjs,package.json} "$target/"
install -m 0644 "$root/public"/{index.html,style.css,app.js,chart-model.js,service-model.js,admin.js} "$target/public/"
if [[ ! -e /etc/velvet-open-ptp/dashboard.env ]]; then
  install -m 0644 "$root/deploy/dashboard.env" /etc/velvet-open-ptp/dashboard.env
  sed -i "s/^VELVET_LISTEN_HOST=.*/VELVET_LISTEN_HOST=$host/" /etc/velvet-open-ptp/dashboard.env
else
  echo "Preserving existing dashboard configuration (edit dashboard.env to change the listen address)."
fi
install -m 0644 "$root/deploy/velvet-open-ptp.service" /etc/systemd/system/velvet-open-ptp.service
systemctl daemon-reload
systemctl enable velvet-open-ptp.service
systemctl restart velvet-open-ptp.service
systemctl --no-pager status velvet-open-ptp.service || true
echo "Dashboard config: /etc/velvet-open-ptp/dashboard.env"
echo "Monitoring port: 8788 by default. Read-only monitoring has no authentication; use a trusted management network or SSH tunnel."
echo "Existing PTP and NTP configurations and services have not been modified."
echo "Enable live PTP and systemd status: sudo bash deploy/enable-status-monitoring.sh"
echo "Optional local administration: sudo bash deploy/enable-management.sh"
