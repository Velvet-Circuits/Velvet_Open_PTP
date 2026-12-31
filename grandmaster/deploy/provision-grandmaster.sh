#!/usr/bin/env bash
set -euo pipefail
usage(){ cat <<'EOF'
Usage: sudo bash deploy/provision-grandmaster.sh --confirm-fresh-host \
  --interface NIC --domain NUMBER --ntp-server HOST --utc-offset SECONDS \
  [--transport UDPv4|UDPv6|L2] [--delay E2E|P2P] [--activate] [--enable-management]

Fresh Ubuntu 26.04 only. Installs LinuxPTP, Chrony, ethtool, Node.js and the UI.
Default: prepare the clock engine but do not start PTP transmission.
--activate explicitly starts PTP after NTP/PHC readiness and enables it at boot.
This changes time synchronization packages on a fresh machine; never run it on
an existing Grandmaster or an active production clock. Verify TAI minus UTC.
EOF
}
fail(){ echo "ERROR: $*" >&2; exit 1; }
iface= domain= ntp= utc= transport=UDPv4 delay=E2E confirm=0 activate=0 management=0
while (($#)); do
  case "$1" in
    --help|-h) usage; exit 0;;
    --confirm-fresh-host) confirm=1; shift;;
    --activate) activate=1; shift;;
    --enable-management) management=1; shift;;
    --interface|--domain|--ntp-server|--utc-offset|--transport|--delay)
      [[ $# -ge 2 ]] || fail "Missing value for $1"
      case "$1" in --interface) iface=$2;; --domain) domain=$2;; --ntp-server) ntp=$2;; --utc-offset) utc=$2;; --transport) transport=$2;; --delay) delay=$2;; esac; shift 2;;
    *) fail "Unknown argument: $1";;
  esac
done
[[ "$EUID" -eq 0 ]] || fail 'Run via sudo.'
[[ "$confirm" -eq 1 ]] || { usage; fail 'Explicit fresh-host confirmation required.'; }
[[ "$iface" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,14}$ && "$iface" != lo && -d "/sys/class/net/$iface" ]] || fail 'Choose an existing network interface.'
[[ "$domain" =~ ^[0-9]{1,3}$ && "$utc" =~ ^[0-9]{1,2}$ ]] || fail 'Supply numeric domain and UTC offset.'
((10#$domain <= 255 && 10#$utc <= 99)) || fail 'Domain or UTC offset outside range.'
[[ "$ntp" =~ ^[a-zA-Z0-9:][a-zA-Z0-9.:-]{0,252}$ ]] || fail 'Supply one NTP hostname or IP address.'
[[ "$transport" == UDPv4 || "$transport" == UDPv6 || "$transport" == L2 ]] || fail 'Invalid transport.'
[[ "$delay" == E2E || "$delay" == P2P ]] || fail 'Invalid delay mechanism.'
[[ -r /etc/os-release ]] || fail 'Cannot identify operating system.'
source /etc/os-release
[[ "$ID" == ubuntu && "$VERSION_ID" == 26.04 ]] || fail 'This preview provisions Ubuntu 26.04 only.'
[[ "$(cat "/sys/class/net/$iface/operstate")" == up ]] || fail 'Selected interface must be up.'
command -v systemctl >/dev/null || fail 'systemd is required.'
command -v pgrep >/dev/null || fail 'procps (pgrep) is required.'
if pgrep -x ptp4l >/dev/null || pgrep -x phc2sys >/dev/null; then fail 'Existing PTP or PHC process detected. No installation performed.'; fi
if dpkg-query -W -f='${db:Status-Status}' linuxptp 2>/dev/null | grep -qx installed; then fail 'LinuxPTP is already installed. Use the existing-host installer; migration requires review.'; fi
for unit in ptp4l.service phc2sys.service ptp-grandmaster.service velvet-ptp-grandmaster.service; do
  if systemctl cat "$unit" >/dev/null 2>&1 || [[ -e "/etc/systemd/system/$unit" || -L "/etc/systemd/system/$unit" ]]; then fail "Existing clock unit: $unit"; fi
done
for path in /etc/linuxptp/grandmaster.conf /etc/linuxptp/velvet-grandmaster.conf /etc/velvet-open-ptp/dashboard.env /etc/chrony/sources.d/velvet-open-ptp.sources; do
  [[ ! -e "$path" && ! -L "$path" ]] || fail "Existing configuration: $path"
done
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
echo 'Fresh-host preparation: installing LinuxPTP and Chrony. Distribution PTP units will be masked to prevent automatic clock startup.'
# On a new machine these package units do not exist yet. Mask before apt so
# package post-install scripts cannot start an uncontrolled default PTP clock.
systemctl mask ptp4l.service phc2sys.service
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y linuxptp chrony ethtool nodejs git
if pgrep -x ptp4l >/dev/null || pgrep -x phc2sys >/dev/null; then fail 'Unexpected clock process after package installation; inspect before continuing.'; fi
/usr/bin/node -e 'process.exit(Number(process.versions.node.split(".")[0])>=20?0:1)' || fail 'Node.js 20+ required.'
caps=$(LC_ALL=C ethtool -T "$iface")
for cap in hardware-transmit hardware-receive hardware-raw-clock; do
  grep -qw "$cap" <<< "$caps" || fail "Missing timestamp capability: $cap"
done
grep -Eq '(PTP Hardware Clock|Hardware timestamp provider index):[[:space:]]*[0-9]+' <<< "$caps" || fail 'No PTP hardware clock detected.'
[[ -d /etc/chrony/sources.d && -f /etc/chrony/chrony.conf ]] || fail 'Chrony sources.d is not available.'
grep -Eq '^[[:space:]]*sourcedir[[:space:]]+/etc/chrony/sources\.d([[:space:]]|$)' /etc/chrony/chrony.conf || fail 'Chrony does not load /etc/chrony/sources.d.'
stage=$(mktemp -d)
trap 'rm -f -- "$stage/velvet-grandmaster.conf" "$stage/velvet-open-ptp.sources" "$stage/dashboard.env"; rmdir -- "$stage"' EXIT
/usr/bin/node "$root/deploy/generate-profile.mjs" "$stage" "$iface" "$domain" "$utc" "$ntp" "$transport" "$delay"
for path in /etc/linuxptp/velvet-grandmaster.conf /etc/chrony/sources.d/velvet-open-ptp.sources /etc/velvet-open-ptp/dashboard.env; do
  [[ ! -e "$path" && ! -L "$path" ]] || fail "Configuration appeared during package installation: $path"
done
install -d -m 0755 /etc/linuxptp /etc/velvet-open-ptp
install -m 0644 "$stage/velvet-grandmaster.conf" /etc/linuxptp/velvet-grandmaster.conf
install -m 0644 "$stage/velvet-open-ptp.sources" /etc/chrony/sources.d/velvet-open-ptp.sources
sed -e 's|^VELVET_PTP_CONFIG=.*|VELVET_PTP_CONFIG=/etc/linuxptp/velvet-grandmaster.conf|' -e 's|^VELVET_PTP_SERVICE=.*|VELVET_PTP_SERVICE=velvet-ptp-grandmaster.service|' "$root/deploy/dashboard.env" > "$stage/dashboard.env"
install -m 0644 "$stage/dashboard.env" /etc/velvet-open-ptp/dashboard.env
install -m 0644 "$root/deploy/velvet-ptp-grandmaster.service" /etc/systemd/system/velvet-ptp-grandmaster.service
systemctl daemon-reload
systemctl enable --now chrony.service
LC_ALL=C chronyc reload sources | grep -q '^200 OK' || fail 'Chrony source reload failed. Check Chrony before activating the clock.'
bash "$root/deploy/install.sh"
bash "$root/deploy/enable-status-monitoring.sh"
bash "$root/deploy/enable-phc-monitoring.sh"
if [[ "$management" -eq 1 ]]; then bash "$root/deploy/enable-management.sh"; fi
if [[ "$activate" -eq 1 ]]; then
  echo 'Starting managed Grandmaster on the selected interface. This can take up to three minutes.'
  systemctl start velvet-ptp-grandmaster.service
  systemctl enable velvet-ptp-grandmaster.service
  echo 'Managed Grandmaster started and enabled at boot; verify client measurements independently.'
else
  echo 'Prepared. PTP transmission is STOPPED and not enabled at boot.'
  echo 'When the interface is connected to an isolated test network, start with: sudo systemctl start velvet-ptp-grandmaster.service'
  echo 'After a successful validation, enable at boot: sudo systemctl enable velvet-ptp-grandmaster.service'
fi
echo 'Monitoring: http://127.0.0.1:8788 (use SSH port forwarding for remote access).'
